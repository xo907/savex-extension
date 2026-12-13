// Content hashing used for de-duplication.
//  - sha256: exact byte-level identity.
//  - dHash: 64-bit perceptual "difference hash"; survives re-encoding, resizing and
//    WebP/JPG conversion, so the same photo reposted by someone else is still caught.

export async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function dHash(blob) {
  let bmp;
  try {
    bmp = await createImageBitmap(blob, { resizeWidth: 9, resizeHeight: 8, resizeQuality: 'high' });
  } catch {
    return null; // undecodable (e.g. video)
  }
  const canvas = new OffscreenCanvas(9, 8);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, 9, 8);
  bmp.close?.();
  const { data } = ctx.getImageData(0, 0, 9, 8);
  const gray = new Float32Array(72);
  for (let i = 0; i < 72; i++) gray[i] = data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114;
  let hi = 0, lo = 0;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const bit = gray[y * 9 + x] > gray[y * 9 + x + 1] ? 1 : 0;
      const n = y * 8 + x;
      if (n < 32) hi = (hi << 1) | bit; else lo = (lo << 1) | bit;
    }
  }
  // Flat images (solid colours, black frames) produce meaningless hashes.
  if (hi === 0 && lo === 0) return null;
  return (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0');
}

function popcount(n) {
  n = n - ((n >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export function splitHash(hex) {
  return [parseInt(hex.slice(0, 8), 16) | 0, parseInt(hex.slice(8, 16), 16) | 0];
}

export function hamming(a, b) {
  return popcount((a[0] ^ b[0]) >>> 0) + popcount((a[1] ^ b[1]) >>> 0);
}

// Converts any decodable image blob to JPEG.
export async function toJpeg(blob, quality = 0.95) {
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, bmp.width, bmp.height);
  ctx.drawImage(bmp, 0, 0);
  bmp.close?.();
  return canvas.convertToBlob({ type: 'image/jpeg', quality });
}
