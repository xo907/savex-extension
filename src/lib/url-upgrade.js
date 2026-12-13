// Original-resolution URL upgrader for "Any site" images.
// Recognizes common thumbnail / resize patterns across CDNs and CMS platforms and returns
// { url, fallbackUrl } so SaveX tries the full-resolution original first and falls back to the
// thumbnail URL automatically if the original is unavailable (404 / 403).

/**
 * Given an image URL, returns `{ url, upgraded, fallbackUrl }`.
 * When no safe upgrade pattern matches, `upgraded` is false and `url` is unchanged.
 */
export function upgradeImageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl)) {
    return { url: rawUrl, upgraded: false, fallbackUrl: null };
  }
  let u;
  try { u = new URL(rawUrl); } catch { return { url: rawUrl, upgraded: false, fallbackUrl: null }; }
  const host = u.hostname.toLowerCase();
  const href = u.href;

  // 1. Pinterest: /236x/, /474x/, /564x/, /736x/, /1200x/ -> /originals/
  if (/(^|\.)pinimg\.com$/.test(host) && /\/\d+x(?:_\w+)?\//.test(u.pathname)) {
    const next = new URL(href);
    next.pathname = next.pathname.replace(/\/\d+x(?:_\w+)?\//, '/originals/');
    return { url: next.href, upgraded: true, fallbackUrl: href };
  }

  // 2. X / Twitter pbs.twimg.com: ?name=small|medium|large|360x360|900x900 -> name=orig
  if (host === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) {
    const next = new URL(href);
    if (next.searchParams.get('name') !== 'orig') {
      next.searchParams.set('name', 'orig');
      return { url: next.href, upgraded: true, fallbackUrl: href };
    }
  }

  // 3. Reddit preview.redd.it -> i.redd.it original
  if (host === 'preview.redd.it') {
    const m = u.pathname.match(/^\/(?:[^/]*-)?([a-z0-9]+)\.(jpe?g|png|gif|webp)$/i);
    if (m) {
      return { url: `https://i.redd.it/${m[1]}.${m[2]}`, upgraded: true, fallbackUrl: href };
    }
  }

  // 4. Wikimedia Commons / Wikipedia thumbnails: /thumb/a/ab/Name.jpg/800px-Name.jpg -> /a/ab/Name.jpg
  if (/(^|\.)wikimedia\.org$/.test(host) && u.pathname.includes('/thumb/')) {
    const m = u.pathname.match(/^(\/wikipedia\/[^/]+)\/thumb(\/[^/]+\/[^/]+\/[^/]+)\/[^/]+$/);
    if (m) {
      const next = new URL(href);
      next.pathname = m[1] + m[2];
      next.search = '';
      return { url: next.href, upgraded: true, fallbackUrl: href };
    }
  }

  // 5. Tumblr media: _250, _400, _500, _540, _640 -> _1280 (or s540x810 -> s2048x3072)
  if (/(^|\.)media\.tumblr\.com$/.test(host)) {
    if (/\/s\d+x\d+\//.test(u.pathname)) {
      const next = new URL(href);
      next.pathname = next.pathname.replace(/\/s\d+x\d+\//, '/s2048x3072/');
      if (next.href !== href) return { url: next.href, upgraded: true, fallbackUrl: href };
    }
    if (/_(?:250|400|500|540|640)\.(jpe?g|png|webp|gif)$/i.test(u.pathname)) {
      const next = new URL(href);
      next.pathname = next.pathname.replace(/_(?:250|400|500|540|640)(\.(?:jpe?g|png|webp|gif))$/i, '_1280$1');
      return { url: next.href, upgraded: true, fallbackUrl: href };
    }
  }

  // 6. Imgur single-letter thumbnail suffix (s, b, t, m, l, h) on 7-char IDs: /abcdefgl.jpg -> /abcdefg.jpg
  if (host === 'i.imgur.com') {
    const m = u.pathname.match(/^\/([A-Za-z0-9]{7})[sbtmlh]\.(jpe?g|png|webp)$/i);
    if (m) {
      return { url: `https://i.imgur.com/${m[1]}.${m[2]}`, upgraded: true, fallbackUrl: href };
    }
  }

  // 7. Cloudflare Image Resizing proxy: /cdn-cgi/image/<opts>/<real-path>
  if (u.pathname.startsWith('/cdn-cgi/image/')) {
    const m = u.pathname.match(/^\/cdn-cgi\/image\/[^/]+\/(.+)$/);
    if (m) {
      const rest = m[1];
      const target = /^https?:\/\//i.test(rest) ? rest : `${u.origin}/${rest.replace(/^\/+/, '')}`;
      return { url: target, upgraded: true, fallbackUrl: href };
    }
  }

  // 8. WordPress resized thumbnails: photo-1024x768.jpg or photo-scaled.jpg -> photo.jpg
  if (/-\d{2,4}x\d{2,4}\.(jpe?g|png|webp|avif)$/i.test(u.pathname) || /-scaled\.(jpe?g|png|webp|avif)$/i.test(u.pathname)) {
    const next = new URL(href);
    next.pathname = next.pathname
      .replace(/-\d{2,4}x\d{2,4}(\.(?:jpe?g|png|webp|avif))$/i, '$1')
      .replace(/-scaled(\.(?:jpe?g|png|webp|avif))$/i, '$1');
    if (next.href !== href) return { url: next.href, upgraded: true, fallbackUrl: href };
  }

  // 9. Common CDN resize query params (Shopify, Imgix, Cloudinary, Contentful, Sanity, Fastly, WordPress Jetpack)
  // Skip signed URLs (signature/token/sig/expires/auth/X-Amz-*) so we never break signed CDN URLs.
  const signed = [...u.searchParams.keys()].some(k => /^(sig|signature|token|expires|exp|auth|hmac|hash|oh|oe|x-amz-|googleaccessid)$/i.test(k));
  if (!signed) {
    const resizeParams = ['w', 'h', 'width', 'height', 'resize', 'fit', 'crop', 'imwidth', 'impolicy', 'quality', 'q', 'dpr', 'auto'];
    const hasResize = resizeParams.some(p => u.searchParams.has(p));
    if (hasResize) {
      const next = new URL(href);
      for (const p of resizeParams) next.searchParams.delete(p);
      if (next.href !== href) return { url: next.href, upgraded: true, fallbackUrl: href };
    }
  }

  return { url: href, upgraded: false, fallbackUrl: null };
}
