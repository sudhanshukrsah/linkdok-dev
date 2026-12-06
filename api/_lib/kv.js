/**
 * Lightweight KV/Redis storage wrapper for Vercel serverless functions.
 * Supports:
 * 1. Upstash Redis via TCP/TLS URL (VITE_UPSTASH_REDIS_URL / UPSTASH_REDIS_URL / REDIS_URL)
 * 2. Upstash Redis REST API (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
 * 3. In-memory fallback (for local dev or if Redis is temporarily unreachable)
 */
import Redis from 'ioredis';

const _memoryStore = new Map(); // key -> { value: string, expiresAt: number | null }
let _redisClient = null;
let _redisFailed = false;

function getRedisUrl() {
  return (
    process.env.VITE_UPSTASH_REDIS_URL ||
    process.env.UPSTASH_REDIS_URL ||
    process.env.REDIS_URL ||
    ''
  ).trim();
}

function getRestConfig() {
  const url = (process.env.UPSTASH_REDIS_REST_URL || '').trim();
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  return url && token ? { url, token } : null;
}

function getRedisClient() {
  if (_redisFailed) return null;
  if (_redisClient) return _redisClient;

  const url = getRedisUrl();
  if (!url || (!url.startsWith('redis://') && !url.startsWith('rediss://'))) {
    return null;
  }

  try {
    _redisClient = new Redis(url, {
      maxRetriesPerRequest: 2,
      connectTimeout: 4000,
      enableReadyCheck: false,
      lazyConnect: true,
      tls: url.startsWith('rediss://') ? { rejectUnauthorized: false } : undefined,
    });

    _redisClient.on('error', (err) => {
      console.warn('[KV] Redis error (falling back to memory):', err.message);
    });

    return _redisClient;
  } catch (err) {
    console.warn('[KV] Failed to init Redis client:', err.message);
    _redisFailed = true;
    return null;
  }
}

function memGet(key) {
  const entry = _memoryStore.get(key);
  if (!entry) return null;
  if (entry.expiresAt && Date.now() > entry.expiresAt) {
    _memoryStore.delete(key);
    return null;
  }
  return entry.value;
}

function memSet(key, rawValue, ttlSeconds) {
  const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : null;
  _memoryStore.set(key, { value: rawValue, expiresAt });
}

async function restFetch(path, body) {
  const rest = getRestConfig();
  if (!rest) return null;
  const res = await fetch(`${rest.url}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${rest.token}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Upstash REST ${res.status}`);
  return res.json();
}

/**
 * Get a JSON-parsed value from KV/Redis.
 * @param {string} key
 * @returns {Promise<any>}
 */
export async function kvGet(key) {
  const client = getRedisClient();
  if (client) {
    try {
      const raw = await client.get(key);
      if (raw === null) return null;
      return JSON.parse(raw);
    } catch (err) {
      console.warn('[KV] Redis GET failed, using memory:', err.message);
    }
  }

  const rest = getRestConfig();
  if (rest) {
    try {
      const data = await restFetch(`/get/${encodeURIComponent(key)}`);
      if (data?.result == null) return null;
      return JSON.parse(data.result);
    } catch (err) {
      console.warn('[KV] REST GET failed, using memory:', err.message);
    }
  }

  const raw = memGet(key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Store a JSON-serializable value in KV/Redis.
 * @param {string} key
 * @param {any} value
 * @param {number} [ttlSeconds]
 */
export async function kvSet(key, value, ttlSeconds) {
  const raw = JSON.stringify(value);
  memSet(key, raw, ttlSeconds);

  const client = getRedisClient();
  if (client) {
    try {
      if (ttlSeconds) {
        await client.set(key, raw, 'EX', ttlSeconds);
      } else {
        await client.set(key, raw);
      }
      return true;
    } catch (err) {
      console.warn('[KV] Redis SET failed, kept in memory:', err.message);
    }
  }

  const rest = getRestConfig();
  if (rest) {
    try {
      const path = ttlSeconds
        ? `/set/${encodeURIComponent(key)}?EX=${Math.floor(ttlSeconds)}`
        : `/set/${encodeURIComponent(key)}`;
      await restFetch(path, value);
      return true;
    } catch (err) {
      console.warn('[KV] REST SET failed, kept in memory:', err.message);
    }
  }

  return false;
}

/**
 * Delete a key from KV/Redis.
 * @param {string} key
 */
export async function kvDel(key) {
  _memoryStore.delete(key);
  const client = getRedisClient();
  if (client) {
    try {
      await client.del(key);
    } catch {
      // ignore
    }
  }
}

export function getStorageBackend() {
  if (getRedisUrl()) return 'upstash-redis';
  if (getRestConfig()) return 'upstash-rest';
  return 'memory';
}
