/**
 * Vercel Serverless Function - Media Generation Start
 * POST /api/media/start
 * - Image: sync generation -> Blob upload -> returns completed job + URL
 * - Video / Audio: async job stored in Redis + background execution via waitUntil()
 */
import crypto from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { setCorsHeaders, isOriginAllowed, getIP } from '../_rateLimit.js';
import { kvSet } from '../_lib/kv.js';
import { uploadMediaBuffer } from '../_lib/blobStorage.js';
import { getMediaAdapter } from '../_lib/mediaProviders.js';
import { checkAndConsumeMediaQuota, getMediaQuotaStatus } from '../_lib/mediaQuota.js';

const JOB_TTL_SECONDS = 24 * 60 * 60;
const ALLOWED_TYPES = new Set(['image']);

export function mediaJobKey(jobId) {
  return `linkdok:media:job:${jobId}`;
}

async function runMediaJob({ jobId, type, prompt, options }) {
  const adapter = getMediaAdapter(type);
  const result = await adapter.generate(prompt, options);
  const uploaded = await uploadMediaBuffer({
    pathname: `linkdok-media/${type}/${jobId}.${result.ext}`,
    buffer: result.buffer,
    contentType: result.contentType,
  });

  const completed = {
    jobId,
    type,
    status: 'completed',
    url: uploaded.url,
    storage: uploaded.storage,
    provider: result.provider,
    model: result.model,
    completedAt: Date.now(),
  };

  await kvSet(mediaJobKey(jobId), completed, JOB_TTL_SECONDS);
  return completed;
}

export default async function handler(req, res) {
  const origin = req.headers['origin'];
  setCorsHeaders(res, origin);

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (origin && !isOriginAllowed(origin)) return res.status(403).json({ error: 'Forbidden' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { type = 'image', prompt, model, options = {} } = req.body || {};
  const mergedOptions = model ? { ...options, model } : options;
  if (!ALLOWED_TYPES.has(type)) {
    return res.status(400).json({ error: 'Invalid media type (expected image)' });
  }
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    return res.status(400).json({ error: 'Prompt is required' });
  }
  if (prompt.length > 2000) {
    return res.status(400).json({ error: 'Prompt too long (max 2000 chars)' });
  }

  const ip = getIP(req);
  const preQuota = await getMediaQuotaStatus(ip, type);
  if (preQuota.remaining <= 0) {
    return res.status(429).json({
      success: false,
      rateLimited: true,
      error: `Daily ${type} quota reached (${preQuota.limit}/day). Try again tomorrow.`,
      quota: { allowed: false, ...preQuota },
    });
  }

  const jobId = crypto.randomUUID();
  const cleanPrompt = prompt.trim();

  // Image generation runs synchronously for fast preview
  if (type === 'image') {
    try {
      const completed = await runMediaJob({ jobId, type, prompt: cleanPrompt, options: mergedOptions });
      const quota = await checkAndConsumeMediaQuota(ip, type);
      return res.status(200).json({
        success: true,
        ...completed,
        quota,
      });
    } catch (err) {
      console.error('[/api/media/start] Image error:', err.message);
      const msg = String(err?.message || '').toLowerCase();
      const safeError = msg.includes('filtered')
        ? 'That prompt could not be processed by the image safety filter. Try rephrasing.'
        : msg.includes('example_id')
          ? 'Image editing is not supported on this preview tier.'
          : 'Could not generate image right now. Please try again.';
      return res.status(502).json({
        success: false,
        jobId,
        type,
        status: 'failed',
        error: safeError,
        retryable: true,
        quota: { allowed: true, ...preQuota },
      });
    }
  }

  // Video & Audio run as async jobs with polling via /api/media/status
  const initialJob = {
    jobId,
    type,
    status: 'processing',
    prompt: cleanPrompt,
    createdAt: Date.now(),
  };
  await kvSet(mediaJobKey(jobId), initialJob, JOB_TTL_SECONDS);

  waitUntil(
    runMediaJob({ jobId, type, prompt: cleanPrompt, options: mergedOptions })
      .then(() => checkAndConsumeMediaQuota(ip, type))
      .catch(async (err) => {
      await kvSet(
        mediaJobKey(jobId),
        {
          jobId,
          type,
          status: 'failed',
          error: err.message,
          code: err.code || 'MEDIA_FAILED',
          failedAt: Date.now(),
        },
        JOB_TTL_SECONDS
      );
    })
  );

  return res.status(202).json({
    success: true,
    ...initialJob,
    quota: { allowed: true, ...preQuota },
  });
}
