/**
 * Frontend client for GET /api/models
 * Caches live NIM chat models + media models (image/video/audio) for 5 minutes
 * and falls back to static lists if offline.
 */
import { AVAILABLE_MODELS } from './aiTutor';

const CACHE_TTL_MS = 5 * 60 * 1000;

export const AUTO_MODEL_OPTION = {
  id: 'auto',
  label: 'Auto',
  description: 'Smart routing — healthiest & fastest model',
  abbr: '*',
  color: '#57cdb8',
  supportsThinking: true,
  capabilities: ['chat', 'vision', 'reasoning'],
  health: { status: 'healthy', score: 100 },
};

export const FALLBACK_MEDIA_MODELS = {
  image: [
    { id: 'black-forest-labs/flux-3-image-klein', label: 'FLUX 3 Image Klein', provider: 'Black Forest Labs', tag: 'Recommended' },
    { id: 'black-forest-labs/flux.2-klein-4b', label: 'FLUX.2 Klein 4B', provider: 'Black Forest Labs', tag: 'Fast (4 steps)' },
    { id: 'black-forest-labs/flux.1-schnell', label: 'FLUX.1 Schnell', provider: 'Black Forest Labs', tag: 'Fast' },
    { id: 'black-forest-labs/flux.1-dev', label: 'FLUX.1 Dev', provider: 'Black Forest Labs', tag: 'Quality' },
  ],
};

let _cachedModels = null;
let _cachedMediaModels = null;
let _cachedAt = 0;

function getFallbackModels() {
  const withoutAuto = AVAILABLE_MODELS.filter((m) => m.id !== 'auto').map((m) => ({
    ...m,
    capabilities: m.id === 'kimi-k3' ? ['chat', 'vision', 'reasoning'] : ['chat'],
    health: { status: 'unknown', score: 50 },
  }));
  return [AUTO_MODEL_OPTION, ...withoutAuto];
}

/**
 * Fetch live chat models from /api/models with 5-min memory cache.
 * @param {{ force?: boolean }} opts
 */
export async function fetchLiveModels({ force = false } = {}) {
  const now = Date.now();
  if (!force && _cachedModels && now - _cachedAt < CACHE_TTL_MS) {
    return _cachedModels;
  }

  try {
    const res = await fetch('/api/models', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    const list = Array.isArray(data?.models) ? data.models : [];
    if (!list.length) throw new Error('Empty model list');

    _cachedModels = [AUTO_MODEL_OPTION, ...list];
    if (data?.mediaModels) {
      _cachedMediaModels = data.mediaModels;
    }
    _cachedAt = now;
    return _cachedModels;
  } catch {
    if (_cachedModels) return _cachedModels;
    return getFallbackModels();
  }
}

/**
 * Return cached or live Image/Video/Audio model lists.
 */
export async function fetchMediaModels({ force = false } = {}) {
  if (!force && _cachedMediaModels) return _cachedMediaModels;
  await fetchLiveModels({ force });
  return _cachedMediaModels || FALLBACK_MEDIA_MODELS;
}

export function getHealthTone(health) {
  const status = health?.status;
  if (status === 'healthy') return 'healthy';
  if (status === 'degraded') return 'degraded';
  if (status === 'down') return 'down';
  return 'unknown';
}

export function formatLatencyBadge(health) {
  const ms = health?.ttftMs ?? health?.medianLatencyMs;
  if (!ms || ms <= 0) return null;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}
