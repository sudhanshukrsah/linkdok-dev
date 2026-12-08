/**
 * Vercel Serverless Function - Unified Agentic & Auto-Routed Chat Endpoint
 * POST /api/chat
 * - Agentic CoT Tool Planner decides when to call web_search, extract_url, or generate_image
 * - Auto-routes by input type (text, image, scanned PDF, longContext, coding, reasoning)
 * - Hedged SSE streaming (3.5s hedge delay) + passive health tracking
 */
import { waitUntil } from '@vercel/functions';
import { rateLimit, getIP, setCorsHeaders, isOriginAllowed, validateMessages } from './_rateLimit.js';
import { executeHedgedChat } from './_lib/autoRouter.js';
import { recordModelOutcome } from './_lib/healthProbe.js';
import {
  planAgentTools,
  runWebSearchTool,
  runExtractUrlTool,
  runGenerateImageTool,
  appendContextToMessages,
} from './_lib/agentTools.js';

function startSseStream(res, extraHeaders = {}) {
  if (res.headersSent) return;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined) res.setHeader(k, v);
  }
  res.flushHeaders?.();
}

function toSafeUserError(err) {
  const msg = String(err?.message || '').toLowerCase();
  if (msg.includes('rate') || msg.includes('429')) {
    return 'Too many requests right now. Please wait a moment and try again.';
  }
  if (msg.includes('quota')) {
    return 'Daily limit reached. Please try again tomorrow.';
  }
  if (msg.includes('timeout') || msg.includes('aborted')) {
    return 'The AI took too long to respond. Please try again.';
  }
  if (msg.includes('api key') || msg.includes('401') || msg.includes('403')) {
    return 'AI service is temporarily unavailable. Please try again later.';
  }
  return 'Could not complete your request right now. Please try again.';
}

export default async function handler(req, res) {
  const origin = req.headers['origin'];
  setCorsHeaders(res, origin);

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (origin && !isOriginAllowed(origin)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const ip = getIP(req);
  const rl = rateLimit(ip, { limit: 20, windowMs: 60_000 });
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    return res.status(429).json({
      error: 'Too many requests',
      retryAfter: rl.retryAfter,
      rateLimited: true,
    });
  }

  const apiKey = process.env.VITE_NVIDIA_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      success: false,
      error: 'NVIDIA API key not configured — set VITE_NVIDIA_API_KEY on server',
    });
  }

  const {
    messages,
    selectedModel = 'auto',
    intent = 'general',
    attachmentsMeta = {},
    enableAgentTools = true,
    temperature,
    maxTokens,
    topP,
    topK,
    reasoningEffort,
    reasoningBudget,
    chatTemplateKwargs,
  } = req.body || {};

  const msgError = validateMessages(messages);
  if (msgError) return res.status(400).json({ error: msgError });

  const clientController = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) clientController.abort();
  });

  let winner = null;
  let finalMessages = messages;
  let toolSources = [];

  try {
    // Step 1: Agentic CoT Tool Planner
    if (enableAgentTools) {
      const plan = await planAgentTools({
        messages,
        attachmentsMeta,
        apiKey,
        parentSignal: clientController.signal,
      });

      if (plan.tool !== 'none') {
        startSseStream(res);
        res.write(
          `event: tool\ndata: ${JSON.stringify({
            tool: plan.tool,
            status: 'running',
            thought: plan.thought,
          })}\n\n`
        );

        if (plan.tool === 'generate_image' && plan.args?.prompt) {
          const media = await runGenerateImageTool({
            prompt: plan.args.prompt,
            aspect_ratio: plan.args.aspect_ratio || '1:1',
            ip,
          });
          res.write(
            `event: meta\ndata: ${JSON.stringify({
              modelUsed: media.model,
              modelLabel: media.model.split('/').pop(),
              routedTier: 'agent-image',
            })}\n\n`
          );
          res.write(`event: media\ndata: ${JSON.stringify(media)}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: `Generated image for: **${media.prompt}**` } }],
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          return;
        }

        if (plan.tool === 'web_search' && plan.args?.query) {
          const searchRes = await runWebSearchTool(plan.args.query, clientController.signal);
          if (searchRes.context) {
            finalMessages = appendContextToMessages(messages, searchRes.context);
            toolSources = searchRes.results;
          }
          res.write(
            `event: tool\ndata: ${JSON.stringify({
              tool: 'web_search',
              status: 'done',
              sources: toolSources,
            })}\n\n`
          );
        }

        if (plan.tool === 'extract_url' && plan.args?.url) {
          const extractRes = await runExtractUrlTool(plan.args.url, clientController.signal);
          if (extractRes.context) {
            finalMessages = appendContextToMessages(messages, extractRes.context);
          }
          res.write(
            `event: tool\ndata: ${JSON.stringify({
              tool: 'extract_url',
              status: 'done',
              title: extractRes.title || plan.args.url,
            })}\n\n`
          );
        }
      }
    }

    // Step 2: Hedged Model Execution
    winner = await executeHedgedChat({
      messages: finalMessages,
      selectedModel,
      intent,
      attachmentsMeta,
      params: {
        temperature,
        maxTokens,
        topP,
        topK,
        reasoningEffort,
        reasoningBudget,
        chatTemplateKwargs,
      },
      apiKey,
      parentSignal: clientController.signal,
    });

    startSseStream(res, { 'X-Model-Used': winner.model.id });

    const metaPayload = JSON.stringify({
      modelUsed: winner.model.id,
      modelLabel: winner.model.label,
      routedTier: winner.profile.tier,
      hedged: winner.hedged,
      ttftMs: winner.ttftMs,
      webSources: toolSources.length ? toolSources : undefined,
    });
    res.write(`event: meta\ndata: ${metaPayload}\n\n`);

    // Forward first chunk already read during racing, then stream remaining chunks
    res.write(Buffer.from(winner.firstChunk));

    while (true) {
      const { done, value } = await winner.reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }

    waitUntil(
      recordModelOutcome(winner.model.id, {
        ok: true,
        latencyMs: Date.now() - winner.start,
        ttftMs: winner.ttftMs,
      })
    );
  } catch (err) {
    if (err.name === 'AbortError') {
      if (!res.writableEnded) res.end();
      return;
    }

    console.error('[/api/chat] Error:', err.message);
    const safeError = toSafeUserError(err);
    if (!res.headersSent) {
      return res.status(502).json({
        success: false,
        error: safeError,
        retryable: true,
      });
    } else if (!res.writableEnded) {
      res.write(
        `event: error\ndata: ${JSON.stringify({
          error: safeError,
          retryable: true,
        })}\n\n`
      );
    }
  } finally {
    winner?.cleanup?.();
    if (!res.writableEnded) res.end();
  }
}
