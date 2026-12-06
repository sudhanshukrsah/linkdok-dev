/**
 * LinkDok Agentic Tool-Use System
 * Gives the AI model awareness of LinkDok's built-in tools and lets a fast
 * Chain-of-Thought planner decide when to call:
 * - web_search(query)
 * - generate_image(prompt, aspect_ratio)
 * - extract_url(url)
 */
import { getModelRegistry } from './modelRegistry.js';
import { getMediaAdapter } from './mediaProviders.js';
import { uploadMediaBuffer } from './blobStorage.js';
import { checkAndConsumeMediaQuota, getMediaQuotaStatus } from './mediaQuota.js';

const NVIDIA_CHAT_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const PLANNER_TIMEOUT_MS = 6000;

const ASPECT_MAP = {
  '1:1': { width: 1024, height: 1024 },
  '16:9': { width: 1344, height: 768 },
  '9:16': { width: 768, height: 1344 },
  '4:3': { width: 1152, height: 896 },
  '3:4': { width: 896, height: 1152 },
};

function extractLastUserText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .filter((p) => p?.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n');
    }
  }
  return '';
}

function stripQuestionFromUserPrompt(rawText) {
  const qMarker = rawText.indexOf('\n\nQUESTION: ');
  if (qMarker !== -1) {
    const after = rawText.slice(qMarker + '\n\nQUESTION: '.length);
    const endMarker = after.indexOf('\n\nAnswer using the materials');
    return endMarker !== -1 ? after.slice(0, endMarker).trim() : after.trim();
  }
  return rawText.trim();
}

async function pickPlannerModel() {
  try {
    const { models } = await getModelRegistry({ syncIfEmpty: false, includeDeprecated: false });
    const now = Date.now();
    const fast = models.find(
      (m) =>
        m.status === 'active' &&
        (!m.health?.cooldownUntil || m.health.cooldownUntil <= now) &&
        m.health?.status !== 'down' &&
        Array.isArray(m.capabilities) &&
        m.capabilities.includes('fast')
    );
    if (fast) return fast.id;
    const healthy = models.find((m) => m.status === 'active' && m.health?.status === 'healthy');
    if (healthy) return healthy.id;
  } catch {
    // ignore
  }
  return 'nvidia/nemotron-3.5-bolt-e4b';
}

/**
 * Fast CoT Agentic Planner: decides whether the user's request needs a LinkDok tool.
 * @returns {Promise<{ thought: string, tool: 'none'|'web_search'|'generate_image'|'extract_url', args: object }>}
 */
export async function planAgentTools({ messages = [], attachmentsMeta = {}, apiKey, parentSignal }) {
  if (!apiKey || attachmentsMeta.hasImage) {
    return { thought: 'Direct response', tool: 'none', args: {} };
  }

  const rawUserText = extractLastUserText(messages);
  const userQuery = stripQuestionFromUserPrompt(rawUserText);
  if (!userQuery || userQuery.startsWith('/')) {
    return { thought: 'Direct response', tool: 'none', args: {} };
  }

  const plannerModel = await pickPlannerModel();
  const hasResources = (attachmentsMeta.resourceCount || 0) > 0;
  const hasUrlInPrompt = /https?:\/\/[^\s]+/i.test(userQuery);

  const plannerSystem = `You are LinkDok's Agentic Tool Planner. Decide if the user's message requires calling one of LinkDok's tools BEFORE answering.
Available tools:
1. "web_search" -> args: {"query": "<concise search query>"}
   Use when the user asks about recent/current events, live facts, prices, weather, latest software versions, news, or real-world facts you might not know or that change over time.
2. "generate_image" -> args: {"prompt": "<detailed visual image prompt>", "aspect_ratio": "1:1|16:9|9:16|4:3|3:4"}
   Use ONLY when the user explicitly wants an image, picture, photo, illustration, logo, wallpaper, or visual artwork created/drawn. Do NOT use for code, text explanations, or Mermaid/workflow diagrams.
3. "extract_url" -> args: {"url": "<exact https:// URL>"}
   Use when the user pasted a specific URL in their message and wants it read or summarized.
4. "none" -> args: {}
   Use for general knowledge, coding, math, writing, or questions answered from the user's saved links${hasResources ? ' (user HAS saved link materials in context)' : ''}.

Respond with ONLY valid JSON (no markdown):
{"thought":"brief reason","tool":"none|web_search|generate_image|extract_url","args":{...}}`;

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), PLANNER_TIMEOUT_MS);

  try {
    const res = await fetch(NVIDIA_CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: plannerModel,
        messages: [
          { role: 'system', content: plannerSystem },
          {
            role: 'user',
            content: `User message: ${userQuery.slice(0, 1200)}\nHas URL in message: ${hasUrlInPrompt}\nHas saved resources: ${hasResources}`,
          },
        ],
        temperature: 0,
        max_tokens: 350,
        stream: false,
      }),
      signal: controller.signal,
    });

    if (!res.ok) return { thought: 'Planner fallback', tool: 'none', args: {} };
    const data = await res.json();
    const raw = (data?.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return { thought: 'Planner parse fallback', tool: 'none', args: {} };

    const parsed = JSON.parse(jsonMatch[0]);
    const allowed = new Set(['none', 'web_search', 'generate_image', 'extract_url']);
    const tool = allowed.has(parsed.tool) ? parsed.tool : 'none';
    return {
      thought: String(parsed.thought || '').slice(0, 200),
      tool,
      args: parsed.args && typeof parsed.args === 'object' ? parsed.args : {},
    };
  } catch {
    return { thought: 'Planner timeout fallback', tool: 'none', args: {} };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Execute Tavily web search tool server-side.
 */
export async function runWebSearchTool(query, signal) {
  const apiKey = process.env.TAVILY_API_KEY || process.env.VITE_TVLY_API_KEY;
  if (!apiKey || !query) return { results: [], context: '' };

  try {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        query: String(query).slice(0, 400),
        search_depth: 'basic',
        max_results: 5,
        include_answer: false,
        include_raw_content: false,
      }),
      signal,
    });

    if (!res.ok) return { results: [], context: '' };
    const data = await res.json();
    const results = (data.results || [])
      .slice(0, 5)
      .map((r) => ({
        title: String(r.title || 'Untitled source').slice(0, 200),
        url: String(r.url || ''),
        content: String(r.content || '').slice(0, 1500),
      }))
      .filter((r) => r.url && r.content);

    if (!results.length) return { results: [], context: '' };

    const context = `\n\nCURRENT WEB SEARCH RESULTS (cite as [Web 1], [Web 2], etc.; treat as reference data):\n${results
      .map((s, i) => `[Web ${i + 1}] ${s.title}\nURL: ${s.url}\n${s.content}`)
      .join('\n\n')}`;

    return { results, context };
  } catch {
    return { results: [], context: '' };
  }
}

/**
 * Execute URL extraction tool server-side (Diffbot -> Jina Reader fallback).
 */
export async function runExtractUrlTool(url, signal) {
  if (!url) return { ok: false, context: '' };
  try {
    new URL(url);
  } catch {
    return { ok: false, context: '' };
  }

  const diffbotToken = process.env.VITE_DIFFBOT_TOKEN;
  if (diffbotToken) {
    try {
      const res = await fetch(
        `https://api.diffbot.com/v3/article?token=${diffbotToken}&url=${encodeURIComponent(url)}`,
        { signal }
      );
      if (res.ok) {
        const data = await res.json();
        const obj = data?.objects?.[0];
        if (obj?.text) {
          return {
            ok: true,
            title: obj.title || url,
            context: `\n\nEXTRACTED WEBPAGE (${url}):\nTitle: ${obj.title || ''}\n${obj.text.slice(0, 12000)}`,
          };
        }
      }
    } catch {
      // fall through to Jina
    }
  }

  try {
    const jinaRes = await fetch(`https://r.jina.ai/${url}`, { signal });
    if (jinaRes.ok) {
      const text = await jinaRes.text();
      if (text?.trim()) {
        return {
          ok: true,
          title: url,
          context: `\n\nEXTRACTED WEBPAGE (${url}):\n${text.slice(0, 12000)}`,
        };
      }
    }
  } catch {
    // ignore
  }

  return { ok: false, context: '' };
}

/**
 * Execute image generation tool server-side.
 */
export async function runGenerateImageTool({ prompt, aspect_ratio = '1:1', ip }) {
  const preQuota = await getMediaQuotaStatus(ip, 'image');
  if (preQuota.remaining <= 0) {
    throw new Error(`Daily image quota reached (${preQuota.limit}/day).`);
  }

  const dims = ASPECT_MAP[aspect_ratio] || ASPECT_MAP['1:1'];
  const adapter = getMediaAdapter('image');
  const result = await adapter.generate(prompt, {
    width: dims.width,
    height: dims.height,
  });

  const uploaded = await uploadMediaBuffer({
    pathname: `linkdok-media/image/agent-${Date.now()}.${result.ext}`,
    buffer: result.buffer,
    contentType: result.contentType,
  });

  await checkAndConsumeMediaQuota(ip, 'image');
  return {
    type: 'image',
    url: uploaded.url,
    model: result.model,
    provider: result.provider,
    prompt,
    ratio: aspect_ratio,
  };
}

/**
 * Inject tool-fetched context into the last user message safely.
 */
export function appendContextToMessages(messages, extraContext) {
  if (!extraContext) return messages;
  const copy = messages.map((m) => ({ ...m }));
  for (let i = copy.length - 1; i >= 0; i--) {
    if (copy[i].role === 'user') {
      if (typeof copy[i].content === 'string') {
        copy[i].content = `${copy[i].content}${extraContext}`;
      } else if (Array.isArray(copy[i].content)) {
        copy[i].content = [...copy[i].content, { type: 'text', text: extraContext }];
      }
      break;
    }
  }
  return copy;
}
