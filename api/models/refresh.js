/**
 * Vercel Serverless Function - Protected Model Registry + Health Probe Refresh
 * GET/POST /api/models/refresh
 * Protected by x-refresh-secret or Authorization: Bearer <REFRESH_SECRET | CRON_SECRET>
 */
import { setCorsHeaders, isOriginAllowed } from '../_rateLimit.js';
import { refreshRegistryAndProbes } from '../_lib/healthProbe.js';

function isAuthorized(req) {
  const expected = (
    process.env.REFRESH_SECRET ||
    process.env.CRON_SECRET ||
    process.env.VITE_INNGEST_EVENT_KEY ||
    ''
  ).trim();

  // In local dev without any secret configured, allow testing
  if (!expected && !process.env.VERCEL) return true;
  if (!expected) return false;

  const headerSecret = (req.headers['x-refresh-secret'] || '').trim();
  const authHeader = (req.headers['authorization'] || '').trim();
  const bearerSecret = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  return headerSecret === expected || bearerSecret === expected;
}

export default async function handler(req, res) {
  const origin = req.headers['origin'];
  setCorsHeaders(res, origin);

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (origin && !isOriginAllowed(origin)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!isAuthorized(req)) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing refresh secret' });
  }

  try {
    const forceAll = req.query?.force === 'true' || req.body?.force === true;
    const summary = await refreshRegistryAndProbes({ forceAll });
    return res.status(200).json({
      success: true,
      ...summary,
    });
  } catch (err) {
    console.error('[/api/models/refresh] Error:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to refresh model health',
    });
  }
}
