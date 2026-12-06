/**
 * Pluggable Media Generation Provider Adapters
 * - Image: NVIDIA NIM Cloud GenAI endpoints (FLUX 2, FLUX 3, FLUX 1, Qwen Image, SD 3.5)
 */

export const MEDIA_MODELS = {
  image: [
    { id: 'black-forest-labs/flux-3-image-klein', label: 'FLUX 3 Image Klein', provider: 'Black Forest Labs', tag: 'Recommended' },
    { id: 'black-forest-labs/flux.2-klein-4b', label: 'FLUX.2 Klein 4B', provider: 'Black Forest Labs', tag: 'Fast (4 steps)' },
    { id: 'black-forest-labs/flux.1-schnell', label: 'FLUX.1 Schnell', provider: 'Black Forest Labs', tag: 'Fast' },
    { id: 'black-forest-labs/flux.1-dev', label: 'FLUX.1 Dev', provider: 'Black Forest Labs', tag: 'Quality' },
  ],
};

export function buildImagePayload(modelId, prompt, opts = {}) {
  const width = opts.width || 1024;
  const height = opts.height || 1024;
  const safePrompt = String(prompt || '').trim().slice(0, 1000);

  if (modelId === 'black-forest-labs/flux.2-klein-4b') {
    const payload = {
      prompt: safePrompt,
      width,
      height,
      steps: Math.min(4, Math.max(1, Number(opts.steps || 4))),
      samples: 1,
    };
    if (opts.image) {
      payload.image = Array.isArray(opts.image) ? opts.image[0] : opts.image;
    }
    return payload;
  }

  if (modelId === 'black-forest-labs/flux-3-image-klein') {
    const payload = {
      prompt: safePrompt,
      width,
      height,
      steps: opts.steps || 28,
    };
    if (opts.image) {
      payload.image = Array.isArray(opts.image) ? opts.image : [opts.image];
    }
    return payload;
  }

  if (modelId === 'black-forest-labs/flux.1-dev') {
    return {
      prompt: safePrompt,
      mode: 'base',
      cfg_scale: opts.cfg_scale ?? 3.5,
      width,
      height,
      seed: opts.seed ?? 0,
      steps: opts.steps || 30,
    };
  }

  if (modelId === 'black-forest-labs/flux.1-schnell') {
    return {
      prompt: safePrompt,
      width,
      height,
      steps: opts.steps || 4,
    };
  }

  if (modelId.startsWith('stabilityai/')) {
    return {
      prompt: safePrompt,
      cfg_scale: opts.cfg_scale ?? 5,
      steps: opts.steps || 30,
      seed: opts.seed ?? 0,
    };
  }

  // Qwen Image / Kontext / other NIM GenAI models
  return {
    prompt: safePrompt,
    width,
    height,
    steps: opts.steps || 25,
  };
}

function detectMimeFromBuffer(buf) {
  if (!buf || buf.length < 4) return { contentType: 'image/png', ext: 'png' };
  // JPEG magic: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { contentType: 'image/jpeg', ext: 'jpg' };
  }
  // PNG magic: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { contentType: 'image/png', ext: 'png' };
  }
  // WEBP magic: RIFF....WEBP
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { contentType: 'image/webp', ext: 'webp' };
  }
  return { contentType: 'image/png', ext: 'png' };
}

function findBase64OrUrl(data) {
  if (!data || typeof data !== 'object') return null;

  // Check for explicit safety / content filter reason
  const firstArtifact = Array.isArray(data.artifacts) ? data.artifacts[0] : null;
  if (firstArtifact?.finishReason === 'CONTENT_FILTERED' && !firstArtifact?.base64) {
    const err = new Error('Prompt was filtered by the model safety policy. Try rephrasing.');
    err.contentFiltered = true;
    throw err;
  }

  const candidates = [
    firstArtifact?.base64,
    firstArtifact?.b64_json,
    firstArtifact?.url,
    data.artifact,
    data.image?.base64,
    data.image?.url,
    typeof data.image === 'string' ? data.image : null,
    Array.isArray(data.images) ? (data.images[0]?.base64 || data.images[0]?.url || data.images[0]) : null,
    Array.isArray(data.data) ? (data.data[0]?.b64_json || data.data[0]?.base64 || data.data[0]?.url) : null,
    Array.isArray(data.output) ? data.output[0] : data.output,
    data.result,
  ];

  for (const val of candidates) {
    if (typeof val === 'string' && val.trim().length > 16) {
      return val.trim();
    }
  }
  return null;
}

async function extractImageFromResponse(res, modelId, signal) {
  const respType = (res.headers.get('content-type') || '').toLowerCase();

  // Case 1: Binary image returned directly
  if (respType.startsWith('image/')) {
    const arr = await res.arrayBuffer();
    const buffer = Buffer.from(arr);
    if (!buffer.length) throw new Error(`${modelId} returned empty binary image`);
    const mime = detectMimeFromBuffer(buffer);
    return { buffer, ...mime };
  }

  // Case 2: JSON payload
  const rawText = await res.text();
  if (!rawText) throw new Error(`${modelId} returned empty response body`);

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`${modelId} returned non-JSON response`);
  }

  const extracted = findBase64OrUrl(data);
  if (!extracted) {
    const keys = Object.keys(data || {}).join(', ') || 'none';
    throw new Error(`${modelId} returned no image payload (keys: ${keys})`);
  }

  // Case 2a: Remote URL returned instead of base64
  if (/^https?:\/\//i.test(extracted)) {
    const imgRes = await fetch(extracted, { signal });
    if (!imgRes.ok) throw new Error(`Failed to fetch generated image URL (${imgRes.status})`);
    const buffer = Buffer.from(await imgRes.arrayBuffer());
    const mime = detectMimeFromBuffer(buffer);
    return { buffer, ...mime };
  }

  // Case 2b: Base64 (with or without data:image/... prefix)
  const cleanB64 = extracted.replace(/^data:image\/[\w+.-]+;base64,/i, '');
  const buffer = Buffer.from(cleanB64, 'base64');
  if (buffer.length < 100) {
    throw new Error(`${modelId} returned invalid/empty base64 image`);
  }
  const mime = detectMimeFromBuffer(buffer);
  return { buffer, ...mime };
}

async function generateImageWithNim(prompt, options = {}) {
  const apiKey = process.env.VITE_NVIDIA_API_KEY;
  if (!apiKey) {
    throw new Error('VITE_NVIDIA_API_KEY is not configured on the server.');
  }

  const safePrompt = String(prompt || '').trim().slice(0, 1000);
  if (!safePrompt) {
    throw new Error('Image prompt cannot be empty.');
  }

  const fallbackOrder = [
    'black-forest-labs/flux-3-image-klein',
    'black-forest-labs/flux.2-klein-4b',
    'black-forest-labs/flux.1-schnell',
    'black-forest-labs/flux.1-dev',
  ];
  const orderedIds = options.model
    ? [options.model, ...fallbackOrder.filter((id) => id !== options.model)]
    : fallbackOrder;

  let lastError = null;
  for (const modelId of orderedIds.slice(0, 3)) {
    const url = `https://ai.api.nvidia.com/v1/genai/${modelId}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 28_000);

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(buildImagePayload(modelId, safePrompt, options)),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        if (res.status === 401 || res.status === 403) {
          const authErr = new Error(`NVIDIA API authorization error (${res.status}). Check VITE_NVIDIA_API_KEY.`);
          authErr.fatal = true;
          throw authErr;
        }
        if (res.status === 422 && errText.includes('example_id')) {
          const previewErr = new Error(
            `${modelId} on NVIDIA Preview API only accepts built-in example_id (0-3) for image editing, not custom base64 uploads.`
          );
          previewErr.fatal = true;
          throw previewErr;
        }
        throw new Error(`${modelId} HTTP ${res.status}: ${errText.slice(0, 180)}`);
      }

      const imageResult = await extractImageFromResponse(res, modelId, controller.signal);
      return {
        ...imageResult,
        provider: 'nvidia-nim',
        model: modelId,
      };
    } catch (err) {
      lastError = err;
      console.warn(`[MediaProvider:Image] ${modelId} failed:`, err.message);
      if (err.fatal) throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(`Image generation failed (${lastError?.message || 'unknown error'})`);
}

const ADAPTERS = {
  image: {
    name: 'nvidia-nim-image',
    generate: generateImageWithNim,
  },
};

export function getMediaAdapter(type) {
  const adapter = ADAPTERS[type];
  if (!adapter) throw new Error(`Unsupported media type: ${type}`);
  return adapter;
}
