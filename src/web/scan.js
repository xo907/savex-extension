// Finds the photos, videos, sound and video streams on any page. Injected into the page (every frame
// SaveX may see) when you ask SaveX to look at it (chrome.scripting.executeScript); its result is the
// value of the last expression. It reads what the page has already loaded and changes nothing.
//
// Where it looks: <img>/<picture> (the largest srcset entry), <video>/<audio> and their <source>s and
// posters, CSS background images of big elements, links to media files, the page's share tags (og:image,
// og:video, twitter:player:stream), schema.org VideoObject/ImageObject, and the list of everything the
// page has downloaded (Resource Timing), which is where a player's HLS (.m3u8) or DASH (.mpd) stream
// shows up when its <video> only has a blob: address. early.js, when SaveX may run on every site, keeps
// that list from the first moment, so nothing falls out of the browser's limited buffer.
//
// Emoji, stickers, reactions and profile pictures are left out (by their class names, and by an alt text
// that is only an emoji). Media that only this page can read (blob: addresses, and what a site's own
// service worker serves, like Telegram Web's /stream/ videos) is kept: the service worker has it read
// here, in the page, when it's saved (pull.js). Those get a small preview made here, since nothing outside
// the page can show them.
(async () => {
  const found = new Map();                        // url -> item
  const abs = (u) => {
    if (!u || typeof u !== 'string') return null;     // (an empty address would mean the page itself)
    try {
      const x = new URL(u, document.baseURI);
      return /^https?:$/.test(x.protocol) || (x.protocol === 'blob:' && /^blob:https?:/.test(x.href)) ? x.href : null;
    } catch { return null; }
  };
  // Emoji and the like: by the class names of the element and the few around it, or an alt that is only emoji.
  // A class that says a message *has* some ("with-reactions", "has-sticker-reply") doesn't count: it is on the
  // whole message, photos and all (Telegram).
  const DECOR_WORD = /^(emojis?|emoticons?|smiley|stickers?|reactions?|avatars?|userpic)$/i;
  const DECOR_SKIP = /^(with|has|is|no|show|can|allow|hide|without)$/i;
  const decorClass = (cls) => String(cls || '').split(/\s+/).some((token) => {
    if (/^(profile-photo|wp-smiley)$/i.test(token)) return true;
    const words = token.split(/[-_]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean);
    return !DECOR_SKIP.test(words[0] || '') && words.some(w => DECOR_WORD.test(w));
  });
  const ONLY_EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\ufe0f\s]+$/u;
  function decor(el) {
    if (el.alt && ONLY_EMOJI.test(el.alt)) return true;
    const src = el.currentSrc || el.src || '';
    if (/\/(emoji|emojis|stickers?|reactions?)\//i.test(src)) return true;
    for (let e = el, i = 0; e && i < 4; e = e.parentElement, i++) if (decorClass(e.getAttribute?.('class'))) return true;
    return false;
  }
  // A small picture of what only this page can show (its blob: pictures, and videos' current frames).
  let previews = 0;
  function preview(el) {
    if (previews >= 200) return null;
    try {
      const w = el.naturalWidth || el.videoWidth, h = el.naturalHeight || el.videoHeight;
      if (!w || !h) return null;
      const scale = Math.min(1, 240 / Math.max(w, h));
      const c = document.createElement('canvas');
      c.width = Math.round(w * scale); c.height = Math.round(h * scale);
      c.getContext('2d').drawImage(el, 0, 0, c.width, c.height);
      previews++;
      return c.toDataURL('image/jpeg', 0.7);
    } catch { return null; }                      // (a picture from another site can't be read here)
  }
  const EXT = {
    image: /\.(jpe?g|jfif|png|gif|webp|avif|bmp|heic|heif|tiff?|svg)(?:$|[?#])/i,
    video: /\.(mp4|m4v|mov|webm|mkv|ogv|avi|3gp|flv|ts)(?:$|[?#])/i,
    audio: /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|weba)(?:$|[?#])/i,
    hls: /\.m3u8(?:$|[?#])/i,
    dash: /\.mpd(?:$|[?#])/i,
  };
  const kindOfUrl = (u) => {
    const path = u.split(/[?#]/)[0];
    if (EXT.hls.test(path)) return 'hls';
    if (EXT.dash.test(path)) return 'dash';
    for (const k of ['image', 'video', 'audio']) if (EXT[k].test(path)) return k;
    return null;
  };
  function add(url, kind, extra = {}) {
    url = abs(url);
    if (!url) return;
    const k = kindOfUrl(url);
    if (k === 'hls' || k === 'dash') kind = k;          // a stream, whatever pointed at it
    const old = found.get(url);
    if (old) {                                        // keep the best of what is known
      for (const [key, v] of Object.entries(extra)) if (v && !old[key]) old[key] = v;
      old.w = Math.max(old.w || 0, extra.w || 0); old.h = Math.max(old.h || 0, extra.h || 0);
      return;
    }
    found.set(url, { url, kind, ...extra });
  }
  const largestSrc = (srcset) => {
    let best = null, bestW = -1;
    for (const part of String(srcset || '').split(/,\s+(?=\S)/)) {
      const [u, d] = part.trim().split(/\s+/);
      const w = d ? parseFloat(d) * (/x$/.test(d) ? 1000 : 1) : 0;
      if (u && w > bestW) { best = u; bestW = w; }
    }
    return best;
  };

  // Pictures
  for (const img of document.images) {
    if (decor(img)) continue;
    const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    const big = largestSrc(img.srcset) || img.currentSrc || img.src;
    add(big, 'image', { w, h, alt: img.alt || '', from: 'img', preview: big?.startsWith('blob:') ? preview(img) : null });
    const lazy = img.dataset.src || img.dataset.original || img.dataset.lazySrc || img.getAttribute('data-srcset');
    if (lazy) add(largestSrc(lazy) || lazy, 'image', { alt: img.alt || '', from: 'img' });
  }
  for (const s of document.querySelectorAll('picture source[srcset]')) add(largestSrc(s.srcset), 'image', { from: 'picture' });

  // Videos and sound
  let blobVideos = 0;
  for (const m of document.querySelectorAll('video, audio')) {
    if (decor(m)) continue;                         // (animated stickers are often videos)
    const kind = m.tagName === 'VIDEO' ? 'video' : 'audio';
    const poster = kind === 'video' ? abs(m.poster) : null;
    const extra = { w: m.videoWidth || 0, h: m.videoHeight || 0, poster: poster?.startsWith('blob:') ? null : poster,
                    duration: isFinite(m.duration) ? m.duration : 0, from: kind };
    const srcs = [...new Set([m.currentSrc, m.src, ...[...m.querySelectorAll('source')].map(s => s.src)].filter(Boolean))];
    for (const s of srcs) {
      if (s.startsWith('blob:')) {
        // A whole file the page made (readable), or a player's MediaSource (its pieces are elsewhere: a stream).
        const whole = await fetch(s).then(r => { r.body?.cancel(); return r.ok; }, () => false);
        if (!whole) { blobVideos++; continue; }
      }
      add(s, kind, { ...extra, preview: kind === 'video' && (s.startsWith('blob:') || !/^https?:/.test(s) || new URL(s).origin === location.origin) ? preview(m) : null });
    }
    if (poster && !poster.startsWith('blob:')) add(poster, 'image', { from: 'poster' });
  }

  // Share tags and structured data
  const meta = (sel) => [...document.querySelectorAll(sel)].map(m => m.content || m.href).filter(Boolean);
  for (const u of meta('meta[property="og:image"], meta[property="og:image:url"], meta[property="og:image:secure_url"], meta[name="twitter:image"], meta[name="twitter:image:src"], link[rel="image_src"]')) add(u, 'image', { from: 'share tag' });
  for (const u of meta('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"], meta[name="twitter:player:stream"]')) add(u, kindOfUrl(abs(u) || '') || 'video', { from: 'share tag' });
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data;
    try { data = JSON.parse(s.textContent); } catch { continue; }
    const walk = (o, depth = 0) => {
      if (!o || typeof o !== 'object' || depth > 6) return;
      if (Array.isArray(o)) return o.forEach(x => walk(x, depth + 1));
      const t = [].concat(o['@type'] || []).join(' ');
      if (/VideoObject/.test(t) && typeof o.contentUrl === 'string') add(o.contentUrl, 'video', { poster: abs([].concat(o.thumbnailUrl || [])[0]), title: o.name || '', from: 'page data' });
      if (/ImageObject/.test(t) && typeof (o.contentUrl || o.url) === 'string') add(o.contentUrl || o.url, 'image', { w: Number(o.width) || 0, h: Number(o.height) || 0, from: 'page data' });
      if (/AudioObject/.test(t) && typeof o.contentUrl === 'string') add(o.contentUrl, 'audio', { from: 'page data' });
      for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, depth + 1);
    };
    walk(data);
  }

  // Links straight to media files
  for (const a of document.querySelectorAll('a[href]')) {
    const u = abs(a.href);
    const k = u && kindOfUrl(u);
    if (k) add(u, k, { from: 'link' });
  }

  // Big elements with a background picture (galleries, hero images)
  let looked = 0;
  for (const el of document.querySelectorAll('div, section, figure, header, a, span, li')) {
    if (++looked > 4000) break;
    const r = el.getBoundingClientRect();
    if (r.width < 200 || r.height < 150) continue;
    const bg = getComputedStyle(el).backgroundImage;
    if (bg === 'none' || decor(el)) continue;
    for (const m of bg.matchAll(/url\(["']?([^"')]+)["']?\)/g)) add(m[1], 'image', { w: Math.round(r.width), h: Math.round(r.height), from: 'background' });
  }

  // Everything the page downloaded: streams' playlists, and media files a script fetched
  const loaded = [...(window.__savexSeen || []), ...performance.getEntriesByType('resource').map(e => e.name)];
  const streams = loaded.filter(u => /^(hls|dash)$/.test(kindOfUrl(u)));
  for (const u of streams) add(u, kindOfUrl(u), { from: 'player' });
  // Media files a script fetched, unless they're a stream's pieces (its start, numbered chunks, .ts).
  if (!streams.length) {
    for (const u of loaded) {
      const k = kindOfUrl(u), name = u.split(/[?#]/)[0].split('/').pop();
      if ((k === 'video' || k === 'audio') && !/\.ts$|^init|seg(ment)?[-_]?\d|chunk|frag|part[-_]?\d/i.test(name)) add(u, k, { from: 'player' });
    }
  }

  // Detect a same-origin "Next page" link for multi-page gallery crawling (scanDeep followNext).
  function findNextPage() {
    const sameOrigin = (u) => {
      const a = abs(u);
      if (!a || a.startsWith('blob:') || a === location.href) return null;
      try { return new URL(a).origin === location.origin ? a : null; } catch { return null; }
    };
    const relNext = document.querySelector('link[rel="next"][href], a[rel="next"][href]');
    if (relNext) { const u = sameOrigin(relNext.getAttribute('href')); if (u) return u; }
    for (const a of document.querySelectorAll('a[href]')) {
      const txt = (a.textContent || '').trim();
      const aria = (a.getAttribute('aria-label') || a.getAttribute('title') || '').trim();
      if (/^(?:next(?:\s+page)?|›|»|→)$/i.test(txt) || /\bnext\s+page\b/i.test(aria)) {
        const u = sameOrigin(a.getAttribute('href'));
        if (u) return u;
      }
    }
    return null;
  }

  const pub = meta('meta[property="article:published_time"], meta[name="date"], meta[itemprop="datePublished"]')[0];
  // Apps whose title doesn't say what you're looking at: the open chat's name instead (Telegram Web K and A).
  const chat = /(^|\.)telegram\.org$/.test(location.hostname)
    ? document.querySelector('.chat-info .peer-title, .ChatInfo .fullName, .chat-info .user-title, .MiddleHeader .fullName')?.textContent?.trim()
    : '';
  return {
    page: location.href, top: window === window.top, title: chat ? `${chat} · Telegram` : document.title || '',
    published: pub && !isNaN(Date.parse(pub)) ? Date.parse(pub) : 0,
    nextUrl: window === window.top ? findNextPage() : null,
    blobVideos, items: [...found.values()],
  };
})();
