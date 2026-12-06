/**
 * NVIDIA NIM Model Health Prober & Scorer
 * - Probes active models with tiny max_tokens=8 requests (6.5s timeout, concurrency 5)
 * - Vision models are probed with a tiny 1x1 PNG image payload
 * - Tracks recent success rate, median latency, TTFT, and consecutive failures
 * - Circuit breaker: 3 consecutive failures -> 10 min cooldown
 * - Exports recordModelOutcome() for passive health updates from real chat requests
 */
import { kvGet, kvSet, kvDel } from './kv.js';
import { getModelRegistry, saveModelRegistry, syncModelRegistry } from './modelRegistry.js';

const NVIDIA_CHAT_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const PROBE_TIMEOUT_MS = 6500;
const PROBE_CONCURRENCY = 5;
const COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
const MAX_RECENT_RESULTS = 10;
const REFRESH_LOCK_KEY = 'linkdok:models:refresh_lock';
const HEALTH_STALE_MS = 15 * 60 * 1000; // 15 minutes

// Valid 1x1 transparent PNG for vision capability probe
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Compute updated health object from a single probe or real request outcome.
 */
export function applyOutcomeToHealth(prevHealth, { ok, latencyMs, ttftMs = null, now = Date.now() }) {
  const prev = prevHealth || {
    status: 'unknown',
    score: 50,
    successRate: null,
    medianLatencyMs: null,
    ttftMs: null,
    consecutiveFailures: 0,
    cooldownUntil: null,
    lastCheckedAt: null,
    recentResults: [],
  };

  const recentResults = [
    ...(Array.isArray(prev.recentResults) ? prev.recentResults : []),
    { ok: Boolean(ok), latencyMs: Math.round(latencyMs || 0), ttftMs: ttftMs ? Math.round(ttftMs) : null, ts: now },
  ].slice(-MAX_RECENT_RESULTS);

  const okCount = recentResults.filter((r) => r.ok).length;
  const successRate = recentResults.length ? Number((okCount / recentResults.length).toFixed(2)) : null;

  const okLatencies = recentResults.filter((r) => r.ok && r.latencyMs > 0).map((r) => r.latencyMs);
  const medianLatencyMs = median(okLatencies);

  const okTtfts = recentResults.filter((r) => r.ok && r.ttftMs > 0).map((r) => r.ttftMs);
  const medianTtftMs = median(okTtfts) ?? (ok && ttftMs ? Math.round(ttftMs) : prev.ttftMs);

  const consecutiveFailures = ok ? 0 : (prev.consecutiveFailures || 0) + 1;
  const cooldownUntil =
    consecutiveFailures >= 3
      ? now + COOLDOWN_MS
      : ok
        ? null
        : prev.cooldownUntil;

  // Score calculation (0 - 100)
  const rateScore = (successRate ?? 0.5) * 65;
  let latencyScore = 15;
  if (medianLatencyMs !== null) {
    // <= 800ms -> 35 pts, >= 6000ms -> 0 pts
    const clamped = Math.max(800, Math.min(6000, medianLatencyMs));
    latencyScore = Math.round(((6000 - clamped) / (6000 - 800)) * 35);
  }
  const failPenalty = consecutiveFailures * 12;
  const score = Math.max(0, Math.min(100, Math.round(rateScore + latencyScore - failPenalty)));

  let status = 'healthy';
  if (consecutiveFailures >= 3 || (cooldownUntil && cooldownUntil > now) || score < 25) {
    status = 'down';
  } else if (consecutiveFailures > 0 || score < 60) {
    status = 'degraded';
  }

  return {
    status,
    score,
    successRate,
    medianLatencyMs,
    ttftMs: medianTtftMs,
    consecutiveFailures,
    cooldownUntil,
    lastCheckedAt: now,
    recentResults,
  };
}

/**
 * Send a tiny probe to one NIM model and measure TTFT & total latency.
 */
async function probeSingleModel(model, apiKey) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  const isVision = Array.isArray(model.capabilities) && model.capabilities.includes('vision');
  const messages = isVision
    ? [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Reply with OK.' },
            { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
          ],
        },
      ]
    : [{ role: 'user', content: 'Reply with OK.' }];

  try {
    const res = await fetch(NVIDIA_CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model: model.id,
        messages,
        max_tokens: 8,
        temperature: 0,
        stream: true,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      return { ok: false, latencyMs: Date.now() - start, ttftMs: null, error: `HTTP ${res.status}` };
    }

    const reader = res.body?.getReader();
    let ttftMs = null;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (ttftMs === null && value && value.length > 0) {
          ttftMs = Date.now() - start;
          // Once we receive the first chunk, we have verified liveness & TTFT
          break;
        }
      }
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    const latencyMs = Date.now() - start;
    return { ok: true, latencyMs, ttftMs: ttftMs ?? latencyMs };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - start, ttftMs: null, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

/**
 * Sync registry from NIM /v1/models and probe active models (respecting cooldowns).
 * @param {{ forceAll?: boolean }} opts
 */
export async function refreshRegistryAndProbes({ forceAll = false } = {}) {
  const apiKey = process.env.VITE_NVIDIA_API_KEY;
  const registry = await syncModelRegistry();
  if (!apiKey) {
    return { skipped: true, reason: 'missing_api_key', updated: 0, registry };
  }

  const now = Date.now();
  const activeModels = (registry.models || []).filter((m) => m.status === 'active');

  const candidates = activeModels.filter((m) => {
    if (forceAll) return true;
    const cooldownUntil = m.health?.cooldownUntil;
    return !cooldownUntil || cooldownUntil <= now;
  });

  const probeResults = await runWithConcurrency(candidates, PROBE_CONCURRENCY, async (model) => {
    const outcome = await probeSingleModel(model, apiKey);
    return { id: model.id, outcome };
  });

  const outcomeMap = new Map(probeResults.map((r) => [r.id, r.outcome]));
  let healthyCount = 0;
  let downCount = 0;

  registry.models = registry.models.map((m) => {
    const outcome = outcomeMap.get(m.id);
    if (!outcome) return m;
    const nextHealth = applyOutcomeToHealth(m.health, { ...outcome, now });
    if (nextHealth.status === 'healthy') healthyCount++;
    if (nextHealth.status === 'down') downCount++;
    return { ...m, health: nextHealth };
  });

  // Re-sort active models by health score desc
  registry.models.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return (b.health?.score ?? 50) - (a.health?.score ?? 50);
  });

  registry.lastProbedAt = now;
  await saveModelRegistry(registry);

  return {
    skipped: false,
    probed: candidates.length,
    healthyCount,
    downCount,
    totalModels: registry.models.length,
    lastProbedAt: now,
  };
}

/**
 * Passive health update from a real chat request.
 */
export async function recordModelOutcome(modelId, { ok, latencyMs, ttftMs = null }) {
  if (!modelId) return;
  try {
    const registry = await getModelRegistry({ syncIfEmpty: false, includeDeprecated: true });
    if (!registry?.models?.length) return;

    let changed = false;
    const now = Date.now();
    registry.models = registry.models.map((m) => {
      if (m.id !== modelId) return m;
      changed = true;
      return {
        ...m,
        health: applyOutcomeToHealth(m.health, { ok, latencyMs, ttftMs, now }),
      };
    });

    if (changed) {
      await saveModelRegistry(registry);
    }
  } catch (err) {
    console.warn('[HealthProbe] Passive outcome update failed:', err.message);
  }
}

/**
 * Check if registry health is stale (>15 min) and acquire a short Redis lock
 * so background refresh runs at most once per 90s.
 */
export async function runStaleBackgroundRefresh() {
  try {
    const registry = await getModelRegistry({ syncIfEmpty: false, includeDeprecated: true });
    const lastCheck = registry?.lastProbedAt || 0;
    if (Date.now() - lastCheck < HEALTH_STALE_MS) return;

    const locked = await kvGet(REFRESH_LOCK_KEY);
    if (locked) return;

    await kvSet(REFRESH_LOCK_KEY, { startedAt: Date.now() }, 90);
    await refreshRegistryAndProbes({ forceAll: false });
    await kvDel(REFRESH_LOCK_KEY);
  } catch (err) {
    console.warn('[HealthProbe] Background refresh error:', err.message);
  }
}
