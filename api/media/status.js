/**
 * Vercel Serverless Function - Media Job Status Polling
 * GET /api/media/status?jobId=<uuid>
 */
import { setCorsHeaders, isOriginAllowed } from '../_rateLimit.js';
import { kvGet } from '../_lib/kv.js';
import { mediaJobKey } from './start.js';

export default async function handler(req, res) {
  const origin = req.headers['origin'];
  setCorsHeaders(res, origin);

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (origin && !isOriginAllowed(origin)) return res.status(403).json({ error: 'Forbidden' });
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const jobId = (req.query?.jobId || '').trim();
  if (!jobId) {
    return res.status(400).json({ error: 'Missing jobId query parameter' });
  }

  const job = await kvGet(mediaJobKey(jobId));
  if (!job) {
    return res.status(404).json({ success: false, error: 'Media job not found or expired' });
  }

  return res.status(200).json({
    success: true,
    ...job,
  });
}
