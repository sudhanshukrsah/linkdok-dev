/**
 * Dynamic NVIDIA NIM Model Registry
 * Fetches live models from GET /v1/models, filters non-chat models,
 * tags capabilities via heuristics + modelOverrides.json,
 * tracks deprecated models (deleted after 24h), and caches in KV/Redis.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kvGet, kvSet } from './kv.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OVERRIDES_PATH = join(__dirname, 'modelOverrides.json');

export const REGISTRY_KV_KEY = 'linkdok:models:registry';
const NVIDIA_MODELS_URL = 'https://integrate.api.nvidia.com/v1/models';
const DEPRECATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const REGISTRY_STALE_MS = 15 * 60 * 1000; // 15 minutes

// Patterns for models that should NEVER appear in the chat selector
// (Note: cosmos-reason2-8b and riva-translate-4b-instruct-v2 ARE valid chat/instruct models)
const NON_CHAT_REGEX = /(?:embed|rerank|bge-|e5-|nv-embed|nv-rerank|guard|shield|safety|reward|nemoretriever|deplot|paligemma-?3b|kosmos|ocr|parse|\basr\b|\btts\b|\bstt\b|whisper|parakeet|fastpitch|hifigan|canary|diffusion|flux|sdxl|qwen-image|wan2\.|edify|trellis|musiq|nvclip|\bclip\b|gliner|-pii\b|detector|calibration)/i;

function loadOverrides() {
  try {
    const raw = readFileSync(OVERRIDES_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.warn('[ModelRegistry] Could not load modelOverrides.json:', err.message);
    return { forceBlock: [], forceInclude: [], overrides: {} };
  }
}

/**
 * Infer capabilities from model ID heuristics.
 * @param {string} id
 * @returns {string[]}
 */
export function inferCapabilities(id) {
  const lower = id.toLowerCase();
  const caps = new Set(['chat']);

  if (
    /(?:vision|\bvl\b|-vl-|multimodal|omni|cosmos-reason|pixtral|neva|internvl|qwen2\.?5?-vl|qwen3-vl|llama-3\.2-(?:11|90)b-vision|phi-3\.5-vision|phi-4-multimodal|kimi-k[23]|gemma-3-(?:12|27)b|gemma-4)/i.test(
      lower
    )
  ) {
    caps.add('vision');
  }

  if (
    /(?:\br1\b|reason|think|qwq|\bo1\b|\bo3\b|nemotron-(?:3-)?ultra|deepseek-r1|glm-5|kimi-k[23])/i.test(
      lower
    )
  ) {
    caps.add('reasoning');
  }

  if (
    /(?:128k|256k|512k|1m\b|long|kimi|nemotron-3-ultra|llama-3\.3|llama-4)/i.test(lower)
  ) {
    caps.add('longContext');
  }

  if (/(?:code|coder|devstral|codestral|starcoder)/i.test(lower)) {
    caps.add('coding');
  }

  if (
    /(?:flash|mini|nano|lite|instant|\b(?:7|8|9|12|14|20)b\b)/i.test(lower)
  ) {
    caps.add('fast');
  }

  return Array.from(caps);
}

/**
 * Derive clean display metadata (label, abbr, color, icon) from a model ID.
 * @param {string} id
 */
function inferDisplayMeta(id) {
  const [provider = '', slug = id] = id.includes('/') ? id.split('/', 2) : ['', id];
  const lower = id.toLowerCase();

  const label = slug
    .replace(/-instruct$|-it$/i, '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (/^\d/.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');

  const abbr = slug
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 2)
    .toUpperCase() || 'AI';

  let icon = null;
  let color = '#57cdb8';

  if (lower.includes('glm')) {
    icon = '/GLM.png';
    color = '#0284c7';
  } else if (lower.includes('kimi')) {
    icon = '/kimi.png';
    color = '#8b5cf6';
  } else if (lower.includes('nemotron')) {
    icon = '/nemotron.png';
    color = '#2563eb';
  } else if (lower.includes('gemma')) {
    icon = '/gemma.png';
    color = '#16a34a';
  } else if (lower.includes('deepseek')) {
    icon = '/deepseek.png';
    color = '#4f46e5';
  } else if (lower.includes('qwen')) {
    icon = '/qwen.png';
    color = '#7c3aed';
  } else if (lower.includes('mistral') || lower.includes('devstral')) {
    icon = '/mistral and devstral.png';
    color = '#f97316';
  } else if (lower.includes('minimax')) {
    icon = '/minimax.png';
    color = '#ec4899';
  } else if (lower.includes('sarvam')) {
    icon = '/sarvam.png';
    color = '#eab308';
  } else if (lower.includes('step')) {
    icon = '/step 3.5 flash.png';
    color = '#06b6d4';
  } else if (provider === 'meta') {
    color = '#2563eb';
  } else if (provider === 'openai') {
    color = '#10b981';
  }

  return { label: label || id, abbr, color, icon };
}

function createDefaultHealth() {
  return {
    status: 'unknown', // 'healthy' | 'degraded' | 'down' | 'unknown'
    score: 50,
    successRate: null,
    medianLatencyMs: null,
    ttftMs: null,
    consecutiveFailures: 0,
    cooldownUntil: null,
    lastCheckedAt: null,
    recentResults: [],
  };
}

function shouldExcludeModel(id, overridesConfig) {
  const forceIncludeSet = new Set((overridesConfig.forceInclude || []).map((m) => (typeof m === 'string' ? m : m.id)));
  if (forceIncludeSet.has(id)) return false;

  const forceBlockSet = new Set(overridesConfig.forceBlock || []);
  if (forceBlockSet.has(id)) return true;

  return NON_CHAT_REGEX.test(id);
}

function buildModelRecord(rawModel, existingModel, overridesConfig, now) {
  const id = rawModel.id;
  const override = overridesConfig.overrides?.[id] || {};
  const inferredMeta = inferDisplayMeta(id);
  const inferredCaps = inferCapabilities(id);

  const capabilities = Array.isArray(override.capabilities)
    ? override.capabilities
    : Array.from(new Set([...inferredCaps, ...(override.extraCapabilities || [])]));

  const supportsThinking =
    typeof override.supportsThinking === 'boolean'
      ? override.supportsThinking
      : capabilities.includes('reasoning') || Boolean(override.defaultParams?.thinkingKwargs);

  return {
    id,
    ownedBy: rawModel.owned_by || (id.includes('/') ? id.split('/')[0] : 'nvidia'),
    label: override.label || existingModel?.label || inferredMeta.label,
    description: override.description || existingModel?.description || `${rawModel.owned_by || 'NVIDIA NIM'} model`,
    abbr: override.abbr || existingModel?.abbr || inferredMeta.abbr,
    color: override.color || existingModel?.color || inferredMeta.color,
    icon: override.icon !== undefined ? override.icon : (existingModel?.icon ?? inferredMeta.icon),
    capabilities,
    supportsThinking,
    defaultParams: override.defaultParams || existingModel?.defaultParams || { maxTokens: 4096, topP: 1, temperature: 0.5 },
    health: existingModel?.health || createDefaultHealth(),
    lastSeen: now,
    status: 'active',
    deprecatedAt: null,
  };
}

/**
 * Fetch live models from NVIDIA NIM GET /v1/models and reconcile with cached registry.
 * @returns {Promise<{ updatedAt: number, source: string, models: any[] }>}
 */
export async function syncModelRegistry() {
  const apiKey = process.env.VITE_NVIDIA_API_KEY;
  const overridesConfig = loadOverrides();
  const existingRegistry = (await kvGet(REGISTRY_KV_KEY)) || { updatedAt: 0, source: 'empty', models: [] };
  const existingMap = new Map((existingRegistry.models || []).map((m) => [m.id, m]));
  const now = Date.now();

  if (!apiKey) {
    // Without an API key, seed from overrides so local dev still has a valid structure
    if (existingRegistry.models?.length) return existingRegistry;
    const seeded = Object.keys(overridesConfig.overrides || {}).map((id) =>
      buildModelRecord({ id, owned_by: id.split('/')[0] }, null, overridesConfig, now)
    );
    const fallbackReg = { updatedAt: now, source: 'overrides-fallback', models: seeded };
    await kvSet(REGISTRY_KV_KEY, fallbackReg);
    return fallbackReg;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  let fetchedList = [];
  try {
    const res = await fetch(NVIDIA_MODELS_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`NVIDIA /v1/models returned ${res.status}`);
    }

    const payload = await res.json();
    fetchedList = Array.isArray(payload?.data) ? payload.data : [];
  } catch (err) {
    console.warn('[ModelRegistry] Sync failed:', err.message);
    if (existingRegistry.models?.length) {
      return existingRegistry;
    }
    // Seed from overrides if KV is completely empty and NVIDIA fetch failed
    const seeded = Object.keys(overridesConfig.overrides || {}).map((id) =>
      buildModelRecord({ id, owned_by: id.split('/')[0] }, null, overridesConfig, now)
    );
    return { updatedAt: now, source: 'overrides-fallback', models: seeded };
  } finally {
    clearTimeout(timer);
  }

  const seenIds = new Set();
  const nextModels = [];

  for (const raw of fetchedList) {
    if (!raw?.id) continue;
    if (shouldExcludeModel(raw.id, overridesConfig)) continue;
    seenIds.add(raw.id);
    nextModels.push(buildModelRecord(raw, existingMap.get(raw.id), overridesConfig, now));
  }

  // Ensure any forceInclude models are present even if not in /v1/models
  for (const entry of overridesConfig.forceInclude || []) {
    const id = typeof entry === 'string' ? entry : entry?.id;
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    nextModels.push(buildModelRecord({ id, owned_by: id.split('/')[0] }, existingMap.get(id), overridesConfig, now));
  }

  // Handle models that disappeared from /v1/models: mark deprecated, delete after 24h
  for (const [id, prev] of existingMap.entries()) {
    if (seenIds.has(id)) continue;
    if (shouldExcludeModel(id, overridesConfig)) continue;

    const deprecatedAt = prev.deprecatedAt || now;
    if (now - deprecatedAt < DEPRECATION_TTL_MS) {
      nextModels.push({
        ...prev,
        status: 'deprecated',
        deprecatedAt,
      });
    }
  }

  // Sort: healthy/active first, overrides/known models prioritized, then alphabetical
  nextModels.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    const scoreA = a.health?.score ?? 50;
    const scoreB = b.health?.score ?? 50;
    if (scoreA !== scoreB) return scoreB - scoreA;
    return a.id.localeCompare(b.id);
  });

  const registry = {
    updatedAt: now,
    source: 'nvidia-v1-models',
    models: nextModels,
  };

  await kvSet(REGISTRY_KV_KEY, registry);
  return registry;
}

/**
 * Read cached registry from KV/Redis; syncs automatically if empty or stale.
 * @param {{ syncIfEmpty?: boolean, includeDeprecated?: boolean, forceSync?: boolean }} opts
 */
export async function getModelRegistry({
  syncIfEmpty = true,
  includeDeprecated = false,
  forceSync = false,
} = {}) {
  let registry = forceSync ? null : await kvGet(REGISTRY_KV_KEY);
  const isStale = !registry?.updatedAt || Date.now() - registry.updatedAt > REGISTRY_STALE_MS;

  if (forceSync || (!registry?.models?.length && syncIfEmpty) || (isStale && syncIfEmpty)) {
    registry = await syncModelRegistry();
  }

  const models = (registry?.models || []).filter((m) =>
    includeDeprecated ? true : m.status !== 'deprecated'
  );

  return {
    updatedAt: registry?.updatedAt || Date.now(),
    source: registry?.source || 'empty',
    models,
  };
}

/**
 * Persist updated registry (e.g. after health probes).
 * @param {{ updatedAt: number, source: string, models: any[] }} registry
 */
export async function saveModelRegistry(registry) {
  await kvSet(REGISTRY_KV_KEY, registry);
}

/**
 * Check if a model ID is valid and active in the registry.
 * Falls back to overrides if registry is unavailable.
 * @param {string} modelId
 * @returns {Promise<boolean>}
 */
export async function isModelAllowed(modelId) {
  if (!modelId || typeof modelId !== 'string') return false;
  const { models } = await getModelRegistry({ syncIfEmpty: true, includeDeprecated: false });
  if (models.some((m) => m.id === modelId)) return true;

  // Safe fallback to overrides in case NVIDIA /v1/models was temporarily unreachable
  const overrides = loadOverrides();
  return Boolean(overrides.overrides?.[modelId]);
}
