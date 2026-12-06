/**
 * Blob storage adapter for generated media outputs (image / video / audio).
 * Uses @vercel/blob with VITE_UPSTASH_BLOB_TOKEN / BLOB_READ_WRITE_TOKEN,
 * and falls back to base64 data URLs for small files if blob upload is unavailable.
 */
import { put } from '@vercel/blob';

function getBlobToken() {
  return (
    process.env.VITE_UPSTASH_BLOB_TOKEN ||
    process.env.BLOB_READ_WRITE_TOKEN ||
    ''
  ).trim();
}

/**
 * Upload a Buffer to Blob storage and return a public URL.
 * @param {{ pathname: string, buffer: Buffer, contentType: string }} opts
 * @returns {Promise<{ url: string, storage: 'blob' | 'data-url' }>}
 */
export async function uploadMediaBuffer({ pathname, buffer, contentType }) {
  const token = getBlobToken();
  if (token && token.startsWith('vercel_blob_rw_')) {
    try {
      const blob = await put(pathname, buffer, {
        access: 'public',
        contentType,
        token,
        addRandomSuffix: true,
      });
      if (blob?.url) {
        return { url: blob.url, storage: 'blob' };
      }
    } catch (err) {
      console.warn('[BlobStorage] Upload failed, falling back to data-url:', err.message);
    }
  }

  // Fallback for local dev or non-Vercel Blob tokens
  const b64 = buffer.toString('base64');
  return {
    url: `data:${contentType};base64,${b64}`,
    storage: 'data-url',
  };
}
