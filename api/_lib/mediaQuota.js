/**
 * Per-user / per-IP daily media generation quota stored in KV/Redis.
 */
import { kvGet, kvSet } from './kv.js';

const DEFAULT_LIMITS = {
  image: Number(process.env.MEDIA_QUOTA_IMAGE || (process.env.VERCEL ? 25 : 100)),
};

function todayKey() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

/**
 * Check and consume 1 unit of daily media quota.
 * @param {string} userKey - IP or user identifier
 * @param {'image' | 'video' | 'audio'} type
 */
export async function checkAndConsumeMediaQuota(userKey, type) {
  const limit = DEFAULT_LIMITS[type] ?? 10;
  const date = todayKey();
  const kvKey = `linkdok:quota:media:${type}:${userKey || 'anon'}:${date}`;

  const current = (await kvGet(kvKey)) || { count: 0 };
  if (current.count >= limit) {
    return {
      allowed: false,
      used: current.count,
      limit,
      remaining: 0,
      date,
    };
  }

  const nextCount = current.count + 1;
  await kvSet(kvKey, { count: nextCount, updatedAt: Date.now() }, 24 * 60 * 60);

  return {
    allowed: true,
    used: nextCount,
    limit,
    remaining: Math.max(0, limit - nextCount),
    date,
  };
}

export async function getMediaQuotaStatus(userKey, type) {
  const limit = DEFAULT_LIMITS[type] ?? 10;
  const date = todayKey();
  const kvKey = `linkdok:quota:media:${type}:${userKey || 'anon'}:${date}`;
  const current = (await kvGet(kvKey)) || { count: 0 };
  return {
    used: current.count,
    limit,
    remaining: Math.max(0, limit - current.count),
    date,
  };
}
