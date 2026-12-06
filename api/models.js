/**
 * Vercel Serverless Function - Dynamic Model Registry Endpoint
 * GET /api/models -> returns cached NVIDIA NIM chat models with capabilities & health
 */
import { setCorsHeaders, isOriginAllowed, rateLimit, getIP } from './_rateLimit.js';
import { getModelRegistry } from './_lib/modelRegistry.js';
import { getStorageBackend } from './_lib/kv.js';
import { waitUntil } from '@vercel/functions';
import { runStaleBackgroundRefresh } from './_lib/healthProbe.js';
import { MEDIA_MODELS } from './_lib/mediaProviders.js';

export default async function handler(req, res) {
  const origin = req.headers['origin'];
  setCorsHeaders(res, origin);

  if (req.method === 'OPTIONS') return res.status(204).end();

  if (origin && !isOriginAllowed(origin)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const ip = getIP(req);
  const rl = rateLimit(ip, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    return res.status(429).json({ error: 'Too many requests', retryAfter: rl.retryAfter });
  }

  try {
    const includeDeprecated = req.query?.includeDeprecated === 'true';
    const forceSync = req.query?.sync === 'true';

    const registry = await getModelRegistry({
      syncIfEmpty: true,
      includeDeprecated,
      forceSync,
    });

    // Non-blocking background health probe if registry health is stale (>15 min)
    waitUntil(runStaleBackgroundRefresh());

    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=300');
    return res.status(200).json({
      success: true,
      updatedAt: registry.updatedAt,
      source: registry.source,
      storage: getStorageBackend(),
      count: registry.models.length,
      models: registry.models,
      mediaModels: MEDIA_MODELS,
    });
  } catch (err) {
    console.error('[GET /api/models] Error:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to load model registry',
    });
  }
}
