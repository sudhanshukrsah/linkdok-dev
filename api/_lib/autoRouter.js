/**
 * Server-side Auto Router + Hedged Request Engine for NVIDIA NIM
 * - Detects input profile (text, image, scanned-pdf, longContext, audio, video, intent)
 * - Ranks active, healthy models from KV/Redis registry
 * - Hedges slow first-token responses: if primary model doesn't emit a token
 *   within 3.5s (or fails early), starts secondary model in parallel; first to
 *   stream wins and aborts the other.
 */
import { waitUntil } from '@vercel/functions';
import { getModelRegistry } from './modelRegistry.js';
import { recordModelOutcome, runStaleBackgroundRefresh } from './healthProbe.js';

const NVIDIA_CHAT_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const HEDGE_DELAY_MS = 3500;
const MODEL_ATTEMPT_TIMEOUT_MS = 14_000;
const MAX_TOTAL_ROUTER_MS = 22_000; // hard wall-clock cap across all fallbacks + retry

/**
 * Inspect messages & metadata to determine routing requirements.
 */
export function detectInputProfile(messages = [], { intent = 'general', attachmentsMeta = {} } = {}) {
  let hasImage = Boolean(attachmentsMeta.hasImage);
  let hasAudio = Boolean(attachmentsMeta.hasAudio);
  let hasVideo = Boolean(attachmentsMeta.hasVideo);
  let totalChars = 0;

  for (const m of messages) {
    if (typeof m.content === 'string') {
      totalChars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part?.type === 'text' && typeof part.text === 'string') {
          totalChars += part.text.length;
        } else if (part?.type === 'image_url') {
          hasImage = true;
        } else if (part?.type === 'input_audio' || part?.type === 'audio_url') {
          hasAudio = true;
        } else if (part?.type === 'video_url') {
          hasVideo = true;
        }
      }
    }
  }

  const isScannedPdf = Boolean(attachmentsMeta.isScannedPdf);
  const requiresVision = hasImage || isScannedPdf || (hasVideo && Boolean(attachmentsMeta.hasVideoFrames));
  const isLongContext = totalChars > 24_000 || (attachmentsMeta.resourceCount || 0) > 4;

  let tier = intent || 'general';
  if (requiresVision) tier = 'vision';
  else if (isLongContext) tier = 'longContext';

  return {
    hasImage,
    hasAudio,
    hasVideo,
    isScannedPdf,
    requiresVision,
    isLongContext,
    totalChars,
    tier,
  };
}

/**
 * Rank candidate models for the detected input profile.
 */
export function rankCandidates(models = [], profile, selectedModel = 'auto') {
  const now = Date.now();
  const active = models.filter((m) => m.status === 'active');

  // Filter by required capability (e.g. vision)
  let eligible = profile.requiresVision
    ? active.filter((m) => Array.isArray(m.capabilities) && m.capabilities.includes('vision'))
    : active;

  // Fallback if no vision-tagged model was found in registry
  if (!eligible.length) eligible = active;

  // Prefer models not in circuit-breaker cooldown
  const nonCooldown = eligible.filter(
    (m) => !m.health?.cooldownUntil || m.health.cooldownUntil <= now
  );
  const pool = nonCooldown.length ? nonCooldown : eligible;

  const scored = pool.map((m) => {
    const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
    let rankScore = m.health?.score ?? 50;

    if (m.health?.status === 'healthy') rankScore += 20;
    else if (m.health?.status === 'unknown') rankScore -= 5;
    else if (m.health?.status === 'degraded') rankScore -= 15;
    else if (m.health?.status === 'down') rankScore -= 45;

    if (profile.isLongContext && caps.includes('longContext')) rankScore += 14;
    if (profile.tier === 'coding' && caps.includes('coding')) rankScore += 12;
    if ((profile.tier === 'reasoning' || profile.tier === 'analysis') && caps.includes('reasoning')) {
      rankScore += 12;
    }
    if ((profile.tier === 'factual' || profile.tier === 'general') && caps.includes('fast')) {
      rankScore += 8;
    }

    return { model: m, rankScore };
  });

  scored.sort((a, b) => b.rankScore - a.rankScore);
  const ranked = scored.map((s) => s.model);

  if (selectedModel && selectedModel !== 'auto') {
    const chosen = active.find((m) => m.id === selectedModel);
    if (chosen) {
      return [chosen, ...ranked.filter((m) => m.id !== selectedModel)];
    }
  }

  return ranked;
}

/**
 * Open an SSE stream to a single NVIDIA NIM model and wait for the first non-empty SSE chunk.
 */
async function startModelStream(modelRecord, { messages, params, apiKey, parentSignal }) {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });

  const timeoutTimer = setTimeout(() => controller.abort(new Error('Model timeout')), MODEL_ATTEMPT_TIMEOUT_MS);
  const start = Date.now();

  const defaults = modelRecord.defaultParams || {};
  const payload = {
    model: modelRecord.id,
    messages,
    temperature: params.temperature ?? defaults.temperature ?? 0.4,
    max_tokens: params.maxTokens ?? defaults.maxTokens ?? 4096,
    stream: true,
  };

  if (params.topP !== undefined || defaults.topP !== undefined) {
    payload.top_p = params.topP ?? defaults.topP;
  }

  if (params.topK !== undefined) payload.top_k = params.topK;
  if (params.reasoningEffort || defaults.reasoningEffort) {
    payload.reasoning_effort = params.reasoningEffort || defaults.reasoningEffort;
  }
  if (params.reasoningBudget !== undefined) payload.reasoning_budget = params.reasoningBudget;
  if (params.chatTemplateKwargs) payload.chat_template_kwargs = params.chatTemplateKwargs;

  try {
    const res = await fetch(NVIDIA_CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`NVIDIA ${res.status}: ${errText.slice(0, 200)}`);
    }

    const reader = res.body?.getReader();
    if (!reader) throw new Error('Empty response body');

    // Read until we get the first non-empty byte chunk (proves model is alive & streaming)
    let firstChunk = null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        firstChunk = value;
        break;
      }
    }

    if (!firstChunk) {
      reader.releaseLock();
      throw new Error('Model closed stream without output');
    }

    // First token received — clear TTFT timeout so long streaming responses aren't cut off mid-answer
    clearTimeout(timeoutTimer);

    const ttftMs = Date.now() - start;
    return {
      model: modelRecord,
      reader,
      firstChunk,
      ttftMs,
      start,
      cleanup: () => {
        clearTimeout(timeoutTimer);
        parentSignal?.removeEventListener('abort', onParentAbort);
      },
      abort: () => {
        clearTimeout(timeoutTimer);
        parentSignal?.removeEventListener('abort', onParentAbort);
        reader.cancel().catch(() => {});
        controller.abort();
      },
    };
  } catch (err) {
    clearTimeout(timeoutTimer);
    parentSignal?.removeEventListener('abort', onParentAbort);
    const latencyMs = Date.now() - start;
    if (err.name !== 'AbortError' || err.message === 'Model timeout') {
      waitUntil(recordModelOutcome(modelRecord.id, { ok: false, latencyMs }));
    }
    throw err;
  }
}

/**
 * Race/hedge up to 3 candidates:
 * - Start candidate 0 immediately.
 * - If no first token arrives in 3.5s (or candidate 0 fails), start candidate 1 in parallel.
 * - First to deliver a valid stream chunk wins; loser is aborted.
 */
export async function executeHedgedChat({
  messages,
  selectedModel = 'auto',
  intent = 'general',
  attachmentsMeta = {},
  params = {},
  apiKey,
  parentSignal,
}) {
  const registry = await getModelRegistry({ syncIfEmpty: true, includeDeprecated: false });
  waitUntil(runStaleBackgroundRefresh());

  const profile = detectInputProfile(messages, { intent, attachmentsMeta });
  const candidates = rankCandidates(registry.models, profile, selectedModel).slice(0, 4);

  if (!candidates.length) {
    throw new Error('No active models available in registry.');
  }

  const routerStart = Date.now();
  let settled = false;
  let hedgeStarted = false;
  let nextIdxToLaunch = 0;
  const transientCandidates = [];

  const isTransientError = (msg = '') => {
    const lower = msg.toLowerCase();
    return !lower.includes('404') && !lower.includes('400') && !lower.includes('422');
  };

  try {
    const winner = await new Promise((resolve, reject) => {
      const errors = [];
      let pendingCount = 0;

      const launch = (idx, isHedge = false) => {
        if (settled || idx >= candidates.length) return;
        if (Date.now() - routerStart >= MAX_TOTAL_ROUTER_MS) {
          if (pendingCount === 0) reject(new Error(`Router time budget exceeded (${errors.join(' | ')})`));
          return;
        }
        nextIdxToLaunch = Math.max(nextIdxToLaunch, idx + 1);
        pendingCount++;
        const candidate = candidates[idx];

        startModelStream(candidate, { messages, params, apiKey, parentSignal })
          .then((streamHandle) => {
            if (settled) {
              streamHandle.abort();
              return;
            }
            settled = true;
            clearTimeout(hedgeTimer);
            resolve({ ...streamHandle, hedged: isHedge, profile });
          })
          .catch((err) => {
            pendingCount--;
            if (settled) return;
            errors.push(`${candidate.id}: ${err.message}`);
            if (isTransientError(err.message)) {
              transientCandidates.push(candidate);
            }

            // Launch next unlaunched candidate immediately (bounded by MAX_TOTAL_ROUTER_MS)
            if (nextIdxToLaunch < candidates.length && Date.now() - routerStart < MAX_TOTAL_ROUTER_MS) {
              if (!hedgeStarted) {
                hedgeStarted = true;
                clearTimeout(hedgeTimer);
              }
              launch(nextIdxToLaunch, true);
              return;
            }

            if (pendingCount === 0) {
              reject(new Error(`All candidate models failed (${errors.join(' | ')})`));
            }
          });
      };

      launch(0, false);

      const hedgeTimer = setTimeout(() => {
        if (!settled && !hedgeStarted && nextIdxToLaunch < candidates.length) {
          hedgeStarted = true;
          launch(nextIdxToLaunch, true);
        }
      }, HEDGE_DELAY_MS);
    });

    return winner;
  } catch (primaryErr) {
    // Bounded single retry on the top transient candidate if within time budget
    const elapsed = Date.now() - routerStart;
    const retryTarget = transientCandidates[0];
    if (retryTarget && elapsed < MAX_TOTAL_ROUTER_MS - 6000 && !parentSignal?.aborted) {
      await new Promise((r) => setTimeout(r, 400));
      const streamHandle = await startModelStream(retryTarget, { messages, params, apiKey, parentSignal });
      return { ...streamHandle, hedged: true, retried: true, profile };
    }
    throw primaryErr;
  }
}
