/**
 * Frontend client for /api/media/start and /api/media/status
 * Plus slash-command parsing and natural-language media intent detection.
 */

export const SLASH_MEDIA_COMMANDS = [
  {
    command: '/image',
    type: 'image',
    label: 'Generate Image',
    description: 'Create an image with NVIDIA NIM',
  },
];

export function parseSlashMediaCommand(text = '') {
  const trimmed = text.trim();
  const match = trimmed.match(/^\/(image)(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  return {
    type: 'image',
    prompt: (match[2] || '').trim(),
  };
}

/**
 * Lightweight natural-language media intent detector.
 * Returns { type, confidence: 'high' | 'medium', prompt } or null.
 * Only 'high' confidence auto-triggers; 'medium' asks the user to confirm.
 */
export function detectMediaIntent(text = '') {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('/')) return null;

  const highImage = /^(?:please\s+)?(?:generate|create|draw|render|paint|make)\s+(?:me\s+)?(?:an?\s+)?(?:image|picture|photo|illustration|artwork|logo|wallpaper)\s+(?:of|for|with|showing)\s+(.+)/i;

  const m = trimmed.match(highImage);
  if (m) return { type: 'image', confidence: 'high', prompt: m[1].trim() };

  // Medium confidence (ambiguous phrasing — confirm with user before generating)
  if (/\b(image|picture|photo|illustration|wallpaper|draw|sketch)\b/i.test(trimmed) && /\b(make|create|generate|banao|show)\b/i.test(trimmed)) {
    return { type: 'image', confidence: 'medium', prompt: trimmed };
  }

  return null;
}

export const ASPECT_RATIOS = [
  { id: 'auto', label: 'Aspect: Auto' },
  { id: '1:1', label: '1:1 Square', width: 1024, height: 1024 },
  { id: '16:9', label: '16:9 Wide', width: 1344, height: 768 },
  { id: '9:16', label: '9:16 Portrait', width: 768, height: 1344 },
  { id: '4:3', label: '4:3 Standard', width: 1152, height: 896 },
  { id: '3:4', label: '3:4 Tall', width: 896, height: 1152 },
];

export function resolveAspectRatioDimensions(aspectRatio = 'auto', prompt = '') {
  if (aspectRatio && aspectRatio !== 'auto') {
    const found = ASPECT_RATIOS.find((a) => a.id === aspectRatio);
    if (found?.width && found?.height) {
      return { width: found.width, height: found.height, ratio: found.id };
    }
  }

  const p = String(prompt || '').toLowerCase();
  if (/\b(16:9|widescreen|landscape|desktop wallpaper|youtube thumbnail|banner|cinematic)\b/.test(p)) {
    return { width: 1344, height: 768, ratio: '16:9' };
  }
  if (/\b(9:16|portrait|vertical|mobile wallpaper|phone wallpaper|story|reel|tiktok)\b/.test(p)) {
    return { width: 768, height: 1344, ratio: '9:16' };
  }
  if (/\b(4:3)\b/.test(p)) {
    return { width: 1152, height: 896, ratio: '4:3' };
  }
  if (/\b(3:4)\b/.test(p)) {
    return { width: 896, height: 1152, ratio: '3:4' };
  }
  return { width: 1024, height: 1024, ratio: '1:1' };
}

/**
 * Start a media generation job and poll /api/media/status if async.
 */
export async function generateMedia({ type, prompt, model, options = {}, onStatus, signal }) {
  const startRes = await fetch('/api/media/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, prompt, ...(model ? { model } : {}), options }),
    signal,
  });

  const startData = await startRes.json().catch(() => ({}));
  if (!startRes.ok || !startData.success) {
    const err = new Error(startData?.error || `Media generation failed (${startRes.status})`);
    err.rateLimited = startData?.rateLimited || startRes.status === 429;
    err.retryable = startData?.retryable ?? true;
    throw err;
  }

  if (startData.status === 'completed') {
    return startData;
  }

  onStatus?.(startData.status || 'processing');
  const jobId = startData.jobId;
  const maxPolls = 24; // ~60s max (24 * 2.5s)

  for (let i = 0; i < maxPolls; i++) {
    if (signal?.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    await new Promise((r) => setTimeout(r, 2500));

    const pollRes = await fetch(`/api/media/status?jobId=${encodeURIComponent(jobId)}`, { signal });
    const pollData = await pollRes.json().catch(() => ({}));

    if (pollData.status === 'completed') {
      return pollData;
    }
    if (pollData.status === 'failed') {
      throw new Error(pollData.error || 'Media generation failed');
    }
    onStatus?.(pollData.status || 'processing');
  }

  throw new Error('Media generation timed out. Please retry.');
}
