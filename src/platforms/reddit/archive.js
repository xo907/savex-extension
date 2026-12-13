// Reddit hidden profile archiver: merges visible profile listings, live Reddit author: search,
// Arctic Shift and PullPush archives to uncover posts and comments hidden from a user's profile
// (or deleted after indexing). Produces standard SaveX post objects for media downloading and
// optional self-contained HTML + JSON archives of all posts and comments.

const ARCTIC_SHIFT = 'https://arctic-shift.photon-reddit.com';
const PULLPUSH = 'https://api.pullpush.io';
const REDDIT = 'https://www.reddit.com';
const REDGIFS_API = 'https://api.redgifs.com/v2';
const IMGUR_API = 'https://api.imgur.com/post/v1';
const IMGUR_CLIENT_ID = '546c25a59c58ad7';

const MAX_PAGES = 50;          // safety ceiling per source (~5,000 items)
const REDDIT_SEARCH_PAGES = 5; // Reddit search caps around ~250-500 items
const PAGE_DELAY_MS = 450;     // polite pacing between archive pages

const decode = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

const REDDIT_MEDIA_RX = /^https:\/\/(?:i|preview|external-preview|media)\.redd\.it\//i;

function originalReddIt(url, mime) {
  const u = decode(url);
  const m = u.match(/^https:\/\/(?:preview|i)\.redd\.it\/(?:[^/?]*-)?([a-z0-9_-]+)\.(\w+)/i);
  if (!m) return u;
  // Preserve the URL's own extension first: Reddit comment images use .jpeg and 404 on .jpg.
  const ext = m[2] || (mime || '').split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
  return `https://i.redd.it/${m[1]}.${ext}`;
}

function reddItAssetId(url) {
  const u = decode(url).split(/[?#]/)[0];
  const mv = u.match(/^https:\/\/media\.redd\.it\/v\d+\/(?:[^/]*_)?([A-Za-z0-9-]+)(?:\.\w+)?$/i);
  if (mv) return mv[1];
  const vv = u.match(/^https:\/\/v\.redd\.it\/([a-z0-9]+)/i);
  if (vv) return vv[1];
  const m = u.match(/redd\.it\/(?:[^/?]*-)?([a-z0-9_-]+)(?:\.\w+)?$/i);
  return m ? m[1] : null;
}

function isDeletedText(t) {
  const s = String(t || '').trim();
  return s === '[deleted]' || s === '[removed]';
}

function isDeletedSubmission(d) {
  return !d || d.author === '[deleted]' || !!d.removed_by_category || isDeletedText(d.selftext);
}

function isDeletedComment(c) {
  return !c || c.author === '[deleted]' || isDeletedText(c.body);
}

// ---------------------------------------------------------------- media extraction

function mediaFromMetadata(meta, order) {
  if (!meta || typeof meta !== 'object') return [];
  const keys = order?.length ? order : Object.keys(meta);
  const out = [];
  const seen = new Set();
  for (const mid of keys) {
    const m = meta[mid];
    if (!m || m.status !== 'valid') continue;
    if (m.e === 'RedditVideo' && (m.hlsUrl || m.dashUrl)) {
      const url = decode(m.hlsUrl || m.dashUrl);
      if (!/^https:\/\/[a-z0-9.-]*redd\.it\//i.test(url) || seen.has(mid)) continue;
      seen.add(mid);
      out.push({
        kind: m.isGif ? 'gif' : 'video',
        url,
        stream: m.hlsUrl ? 'hls' : 'dash',
        assetId: (url.match(/redd\.it\/([a-z0-9_-]+)/i) || [])[1] || mid,
        w: m.x || 0,
        h: m.y || 0,
        thumb: null,
        poster: null,
      });
      continue;
    }
    if (!m.s) continue;
    const w = m.s.x || 0, h = m.s.y || 0;
    if (m.e === 'AnimatedImage' && (m.s.mp4 || m.s.gif)) {
      const url = decode(m.s.mp4 || m.s.gif);
      if (!/^https:\/\/[a-z0-9.-]*redd\.it\//i.test(url) || seen.has(mid)) continue;
      seen.add(mid);
      out.push({ kind: 'gif', url, assetId: mid, w, h, thumb: decode(m.p?.slice(-1)[0]?.u || '') || null });
      continue;
    }
    const raw = decode(m.s.u || `https://i.redd.it/${mid}.jpg`);
    if (!REDDIT_MEDIA_RX.test(raw)) continue;
    const url = originalReddIt(raw, m.m);
    const assetId = reddItAssetId(url) || mid;
    if (seen.has(assetId)) continue;
    seen.add(assetId);
    const thumb = decode(m.p?.slice(-1)[0]?.u || raw) || url;
    out.push({
      kind: /\.gif$/i.test(url) ? 'gif' : 'image',
      url,
      fallbackUrl: raw !== url ? raw : undefined,
      assetId,
      w,
      h,
      thumb,
    });
  }
  return out;
}

function imgurMedia(rawUrl) {
  const m = decode(rawUrl).match(/^https?:\/\/i\.imgur\.com\/([a-z0-9]+)\.(jpeg|jpg|png|webp|gifv|gif|mp4)(?:[?#].*)?$/i);
  if (!m) return null;
  const id = m[1], ext = m[2].toLowerCase();
  const isGifv = ext === 'gifv';
  const url = `https://i.imgur.com/${id}.${isGifv ? 'mp4' : ext}`;
  const kind = isGifv || ext === 'mp4' ? 'video' : ext === 'gif' ? 'gif' : 'image';
  return { kind, url, assetId: `imgur_${id}`, w: 0, h: 0, thumb: kind === 'video' ? `https://i.imgur.com/${id}h.jpg` : url };
}

export function extractExternalLinks(...texts) {
  const out = [];
  const seen = new Set();
  const add = (u) => { if (u && !seen.has(u)) { seen.add(u); out.push(u); } };
  for (const rawText of texts) {
    const text = decode(rawText || '');
    if (!text) continue;
    for (const m of text.matchAll(/https?:\/\/(?:(?:www|v3)\.)?redgifs\.com\/(?:watch|ifr)\/([a-z0-9]+)/gi)) {
      add(`https://www.redgifs.com/watch/${m[1].toLowerCase()}`);
    }
    for (const m of text.matchAll(/https?:\/\/(?:(?:www|m)\.)?imgur\.com\/(a|gallery)\/([a-z0-9][a-z0-9-]{4,80})/gi)) {
      const seg = m[2].includes('-') ? m[2].split('-').pop() : m[2];
      if (/^[a-z0-9]{5,12}$/i.test(seg)) add(`https://imgur.com/${m[1].toLowerCase()}/${seg}`);
    }
    for (const m of text.matchAll(/https?:\/\/(?:(?:www|m)\.)?imgur\.com\/([a-z0-9]{5,10})(?=$|[/?#\s)"'<>\]])/gi)) {
      if (!/^(?:a|gallery|t|r|user|search|upload|signin|register|about|privacy|tos|jobs|blog|apps|account)$/i.test(m[1])) {
        add(`https://imgur.com/${m[1]}`);
      }
    }
  }
  return out;
}

let redgifsAuth = { token: null, at: 0 };
const externalCache = new Map(); // normalized external url -> { items, at }

async function getRedgifsToken(signal, force = false) {
  if (!force && redgifsAuth.token && Date.now() - redgifsAuth.at < 15 * 60e3) return redgifsAuth.token;
  const res = await fetchJson(`${REDGIFS_API}/auth/temporary`, { signal, credentials: 'omit', timeoutMs: 10000, retries: 1 });
  if (res.ok && res.data?.token) {
    redgifsAuth = { token: res.data.token, at: Date.now() };
    return redgifsAuth.token;
  }
  return null;
}

async function resolveRedgifs(id, signal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getRedgifsToken(signal, attempt > 0);
    if (!token) return [];
    const res = await fetchJson(`${REDGIFS_API}/gifs/${encodeURIComponent(id)}`, {
      signal,
      credentials: 'omit',
      timeoutMs: 12000,
      retries: 0,
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401 && attempt === 0) continue;
    const gif = res.ok ? res.data?.gif : null;
    if (!gif?.urls) return [];
    const url = gif.urls.hd || gif.urls.sd || gif.urls.silent;
    if (!url || !/^https:\/\/[a-z0-9.-]*redgifs\.com\//i.test(url)) return [];
    const fallback = gif.urls.sd && gif.urls.sd !== url ? gif.urls.sd : undefined;
    const thumb = gif.urls.poster || gif.urls.thumbnail || null;
    return [{
      kind: 'video',
      url,
      fallbackUrl: fallback,
      assetId: `redgifs_${String(gif.id || id).toLowerCase()}`,
      w: Number(gif.width) || 0,
      h: Number(gif.height) || 0,
      thumb,
      poster: thumb,
    }];
  }
  return [];
}

function parseImgurMediaList(list, fallbackId) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const m of list) {
    if (!m) continue;
    let url = decode(m.url || '');
    if (!url && m.id && m.ext) url = `https://i.imgur.com/${m.id}.${String(m.ext).replace(/^\./, '')}`;
    if (!/^https?:\/\/i\.imgur\.com\//i.test(url)) continue;
    url = url.replace(/^http:\/\//i, 'https://').replace(/\.gifv(?=$|\?)/i, '.mp4');
    const id = m.id || (url.match(/i\.imgur\.com\/([a-z0-9]+)/i) || [])[1] || fallbackId;
    const assetId = `imgur_${id}`;
    if (seen.has(assetId)) continue;
    seen.add(assetId);
    const isVid = m.type === 'video' || /\.(?:mp4|webm)(?:$|\?)/i.test(url);
    const isGif = !isVid && (/\.gif(?:$|\?)/i.test(url) || /gif/i.test(m.mime_type || ''));
    const thumb = isVid ? `https://i.imgur.com/${id}h.jpg` : url;
    out.push({
      kind: isVid ? 'video' : isGif ? 'gif' : 'image',
      url,
      assetId,
      w: Number(m.width) || 0,
      h: Number(m.height) || 0,
      thumb,
      poster: isVid ? thumb : undefined,
    });
  }
  return out;
}

async function resolveImgur(kind, id, signal) {
  if (kind === 'album') {
    const res = await fetchJson(`${IMGUR_API}/albums/${encodeURIComponent(id)}?client_id=${IMGUR_CLIENT_ID}&include=media`, {
      signal, credentials: 'omit', timeoutMs: 12000, retries: 1,
    });
    const items = res.ok ? parseImgurMediaList(res.data?.media, id) : [];
    if (items.length) return items;
  }
  const single = await fetchJson(`${IMGUR_API}/media/${encodeURIComponent(id)}?client_id=${IMGUR_CLIENT_ID}`, {
    signal, credentials: 'omit', timeoutMs: 12000, retries: 1,
  });
  if (single.ok && single.data) {
    const list = Array.isArray(single.data.media) ? single.data.media : [single.data];
    return parseImgurMediaList(list, id);
  }
  return [];
}

export async function resolveExternalUrl(url, signal) {
  const cached = externalCache.get(url);
  if (cached && Date.now() - cached.at < 30 * 60e3) return cached.items;
  let items = [];
  const rg = url.match(/^https?:\/\/(?:(?:www|v3)\.)?redgifs\.com\/(?:watch|ifr)\/([a-z0-9]+)/i);
  const ia = !rg && url.match(/^https?:\/\/(?:(?:www|m)\.)?imgur\.com\/(?:a|gallery)\/([a-z0-9]{5,12})/i);
  const is = !rg && !ia && url.match(/^https?:\/\/(?:(?:www|m)\.)?imgur\.com\/([a-z0-9]{5,10})(?:$|[/?#])/i);
  if (rg) items = await resolveRedgifs(rg[1].toLowerCase(), signal);
  else if (ia) items = await resolveImgur('album', ia[1], signal);
  else if (is) items = await resolveImgur('single', is[1], signal);
  if (!signal?.aborted) {
    if (externalCache.size >= 500) externalCache.delete(externalCache.keys().next().value);
    externalCache.set(url, { items, at: Date.now() });
  }
  return items;
}

export async function resolveExternalRedditMedia(items, { signal, limit = 60 } = {}) {
  const targets = (items || []).filter(p => p && !p.media?.length && p.externalLinks?.length);
  if (!targets.length) return [];
  const urls = [...new Set(targets.flatMap(p => p.externalLinks))].slice(0, limit);
  const byUrl = new Map();
  let cursor = 0;
  const worker = async () => {
    while (cursor < urls.length && !signal?.aborted) {
      const url = urls[cursor++];
      const resolved = await resolveExternalUrl(url, signal).catch(() => []);
      byUrl.set(url, resolved);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, urls.length) }, worker));
  const updated = [];
  for (const p of targets) {
    const seen = new Set();
    const media = [];
    for (const u of p.externalLinks) {
      for (const m of byUrl.get(u) || []) {
        if (!m?.assetId || seen.has(m.assetId)) continue;
        seen.add(m.assetId);
        media.push({ ...m });
      }
    }
    if (media.length) {
      p.media = media;
      updated.push(p);
    }
  }
  return updated;
}

function inlineMediaLinks(text) {
  if (!text) return [];
  const out = [];
  const seen = new Set();
  const decoded = decode(text);
  for (const m of decoded.matchAll(/https:\/\/(?:i|preview|external-preview|media)\.redd\.it\/[^\s)"'<>\]\\]+/gi)) {
    const raw = m[0].replace(/[.,;!?]+$/, '');
    const url = originalReddIt(raw);
    const assetId = reddItAssetId(url) || reddItAssetId(raw);
    if (!assetId || seen.has(assetId)) continue;
    seen.add(assetId);
    const isVid = /\.(?:mp4|webm|m3u8)(?:$|\?)/i.test(url);
    out.push({
      kind: isVid ? 'video' : /\.gif(?:$|\?)/i.test(url) ? 'gif' : 'image',
      url,
      stream: /\.m3u8(?:$|\?)/i.test(url) ? 'hls' : undefined,
      fallbackUrl: raw !== url ? raw : undefined,
      assetId,
      w: 0,
      h: 0,
      thumb: isVid ? null : raw,
    });
  }
  for (const m of decoded.matchAll(/https?:\/\/i\.imgur\.com\/[a-z0-9]+\.(?:jpeg|jpg|png|webp|gifv|gif|mp4)(?:\?[^\s)"'<>\]\\]*)?/gi)) {
    const item = imgurMedia(m[0].replace(/[.,;!?]+$/, ''));
    if (!item || seen.has(item.assetId)) continue;
    seen.add(item.assetId);
    out.push(item);
  }
  return out;
}

export function postMediaOf(d) {
  const src = d.crosspost_parent_list?.[0] || d;
  const thumb = decode(src.preview?.images?.[0]?.resolutions?.slice(-1)[0]?.url || (/^https?:\/\//.test(src.thumbnail || '') ? src.thumbnail : '') || '') || null;
  const v = src.secure_media?.reddit_video || src.media?.reddit_video || src.preview?.reddit_video_preview;
  if (v?.fallback_url || v?.hls_url || v?.dash_url) {
    if (v.fallback_url) {
      const url = decode(v.fallback_url);
      const base = url.split('?')[0].replace(/\/[^/]+$/, '');
      const audioFile = /\/CMAF_/i.test(url) ? 'CMAF_AUDIO_128.mp4' : 'DASH_AUDIO_128.mp4';
      return [{
        kind: v.is_gif ? 'gif' : 'video',
        url,
        assetId: (base.match(/redd\.it\/(\w+)/) || [])[1] || src.id,
        w: v.width || 0,
        h: v.height || 0,
        thumb,
        poster: thumb,
        audioUrl: v.has_audio !== false && !v.is_gif ? `${base}/${audioFile}` : undefined,
      }];
    }
    const streamUrl = decode(v.hls_url || v.dash_url);
    return [{
      kind: v.is_gif ? 'gif' : 'video',
      url: streamUrl,
      stream: v.hls_url ? 'hls' : 'dash',
      assetId: (streamUrl.match(/redd\.it\/(\w+)/) || [])[1] || src.id,
      w: v.width || 0,
      h: v.height || 0,
      thumb,
      poster: thumb,
    }];
  }
  if (src.is_gallery && src.media_metadata) {
    const order = src.gallery_data?.items?.map(i => i.media_id) || Object.keys(src.media_metadata);
    const items = mediaFromMetadata(src.media_metadata, order);
    if (items.length) return items;
  }
  const link = decode(src.url_overridden_by_dest || src.url || '');
  const vRedd = link.match(/^https:\/\/v\.redd\.it\/([a-z0-9]+)/i);
  if (vRedd) {
    return [{ kind: 'video', url: `https://v.redd.it/${vRedd[1]}/HLSPlaylist.m3u8`, stream: 'hls', assetId: vRedd[1], w: 0, h: 0, thumb, poster: thumb }];
  }
  if (REDDIT_MEDIA_RX.test(link)) {
    const url = originalReddIt(link);
    const s = src.preview?.images?.[0]?.source;
    const gif = /\.gif(?:$|\?)/i.test(url) && src.preview?.images?.[0]?.variants?.mp4?.source?.url;
    const assetId = reddItAssetId(url) || reddItAssetId(link) || src.id;
    if (gif) return [{ kind: 'gif', url: decode(gif), assetId, w: s?.width || 0, h: s?.height || 0, thumb }];
    const isVid = /\.(?:mp4|webm|m3u8)(?:$|\?)/i.test(url);
    return [{
      kind: isVid ? 'video' : /\.gif(?:$|\?)/i.test(url) ? 'gif' : 'image',
      url,
      stream: /\.m3u8(?:$|\?)/i.test(url) ? 'hls' : undefined,
      fallbackUrl: link !== url ? link : undefined,
      assetId,
      w: s?.width || 0,
      h: s?.height || 0,
      thumb: thumb || (isVid ? null : link),
    }];
  }
  const imgur = imgurMedia(link);
  if (imgur) return [imgur];
  // Text posts with inline Reddit images (media_metadata without is_gallery) or direct media links.
  if (src.media_metadata) {
    const items = mediaFromMetadata(src.media_metadata);
    if (items.length) return items;
  }
  const inline = inlineMediaLinks(src.selftext);
  if (inline.length) return inline;
  if (src.preview?.images?.length && (src.is_self || src.post_hint === 'image' || src.preview.enabled !== false)) {
    const out = [];
    const seen = new Set();
    for (const img of src.preview.images) {
      const mp4 = img.variants?.mp4?.source;
      if (mp4?.url && /^https:\/\/[a-z0-9.-]*redd\.it\//i.test(decode(mp4.url))) {
        const u = decode(mp4.url), aid = (u.match(/redd\.it\/(?:[^/?]*-)?([a-z0-9_-]+)/i) || [])[1] || img.id || src.id;
        if (!seen.has(aid)) { seen.add(aid); out.push({ kind: 'gif', url: u, assetId: aid, w: mp4.width || 0, h: mp4.height || 0, thumb }); }
        continue;
      }
      const raw = decode(img.source?.url || '');
      if (!REDDIT_MEDIA_RX.test(raw)) continue;
      const url = originalReddIt(raw);
      const aid = reddItAssetId(url) || reddItAssetId(raw) || img.id || src.id;
      if (seen.has(aid)) continue;
      seen.add(aid);
      const t = decode(img.resolutions?.slice(-1)[0]?.url || raw) || raw;
      out.push({ kind: /\.gif(?:$|\?)/i.test(url) ? 'gif' : 'image', url, fallbackUrl: raw !== url ? raw : undefined, assetId: aid, w: img.source?.width || 0, h: img.source?.height || 0, thumb: t });
    }
    if (out.length) return out;
  }
  return [];
}

export function commentMediaOf(c) {
  const out = [];
  const seen = new Set();
  const add = (m) => { if (m?.assetId && !seen.has(m.assetId)) { seen.add(m.assetId); out.push(m); } };
  if (c.media_metadata) for (const m of mediaFromMetadata(c.media_metadata)) add(m);
  for (const m of inlineMediaLinks(c.body)) add(m);
  return out;
}

export function normalizeRedditPost(d, username, meta = {}) {
  const author = d.author && d.author !== '[deleted]' ? d.author : username;
  const selftext = isDeletedText(d.selftext) ? '' : (d.selftext || '');
  const permalink = d.permalink || `/comments/${d.id}/`;
  const src = d.crosspost_parent_list?.[0] || d;
  const externalLinks = extractExternalLinks(src.url_overridden_by_dest, src.url, selftext);
  return {
    id: `reddit:${d.id}`,
    nativeId: String(d.id),
    platform: 'reddit',
    code: String(d.id),
    url: `${REDDIT}${permalink.startsWith('/') ? permalink : '/' + permalink}`,
    user: { username: author, pk: d.author_fullname || '', fullName: '', verified: false, pic: '' },
    caption: [d.title, selftext].filter(Boolean).join('\n\n'),
    takenAt: (Number(d.created_utc) || 0) * 1000,
    likeCount: d.score ?? null,
    replyCount: d.num_comments ?? null,
    repostCount: d.num_crossposts ?? null,
    isReply: false,
    isQuote: !!d.crosspost_parent_list?.length,
    sensitive: !!d.over_18,
    spoiler: !!d.spoiler,
    overlayTitle: d.over_18 ? 'NSFW' : '',
    altText: '',
    community: d.subreddit_name_prefixed || (d.subreddit ? `r/${d.subreddit}` : ''),
    media: postMediaOf(d),
    externalLinks: externalLinks.length ? externalLinks : undefined,
    hiddenMeta: meta,
  };
}

export function normalizeRedditComment(c, username, meta = {}) {
  const author = c.author && c.author !== '[deleted]' ? c.author : username;
  const linkId = String(c.link_id || '').replace(/^t3_/, '');
  const code = linkId ? `c_${linkId}_${c.id}` : `c_${c.id}`;
  const permalink = c.permalink || (linkId ? `/comments/${linkId}/_/${c.id}/` : `/api/info?id=t1_${c.id}`);
  const body = isDeletedText(c.body) ? '' : (c.body || '');
  const externalLinks = extractExternalLinks(body);
  return {
    id: `reddit:${code}`,
    nativeId: code,
    platform: 'reddit',
    code,
    url: `${REDDIT}${permalink.startsWith('/') ? permalink : '/' + permalink}`,
    user: { username: author, pk: c.author_fullname || '', fullName: '', verified: false, pic: '' },
    caption: body,
    takenAt: (Number(c.created_utc) || 0) * 1000,
    likeCount: c.score ?? null,
    replyCount: null,
    repostCount: null,
    isReply: true,
    isQuote: false,
    sensitive: !!c.over_18,
    spoiler: false,
    overlayTitle: c.over_18 ? 'NSFW' : '',
    altText: '',
    community: c.subreddit_name_prefixed || (c.subreddit ? `r/${c.subreddit}` : ''),
    media: commentMediaOf(c),
    externalLinks: externalLinks.length ? externalLinks : undefined,
    hiddenMeta: meta,
  };
}

// ---------------------------------------------------------------- HTTP helper

async function fetchJson(url, { signal, credentials = 'omit', timeoutMs = 20000, retries = 1, headers = {} } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) return { ok: false, aborted: true, error: 'aborted' };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const onAbort = () => ac.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetch(url, {
        credentials,
        cache: 'no-store',
        signal: ac.signal,
        headers: { Accept: 'application/json', ...headers },
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { /* HTML error page or rate-limit page */ }
      const rateOrTimeout = res.status === 429 || res.status >= 500 || (data?.data === null && /timeout|slow down|rate/i.test(String(data?.error || '')));
      if (rateOrTimeout && attempt < retries && !signal?.aborted) {
        await sleep(1600 * (attempt + 1), signal);
        continue;
      }
      if (!res.ok || !data || data.data === null) {
        return { ok: false, status: res.status, error: data?.error || `HTTP ${res.status}` };
      }
      return { ok: true, status: res.status, data };
    } catch (e) {
      if (signal?.aborted) return { ok: false, aborted: true, error: 'aborted' };
      if (attempt < retries) { await sleep(1200, signal); continue; }
      return { ok: false, error: e?.message || 'network error' };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
  return { ok: false, error: 'failed' };
}

// ---------------------------------------------------------------- merge helpers

function mergeSubmission(existing, incoming, source, username) {
  const sources = new Set(existing?._sources || []);
  sources.add(source);
  if (!existing) {
    return {
      ...incoming,
      author: incoming.author && incoming.author !== '[deleted]' ? incoming.author : username,
      _sources: [...sources],
      _seenProfile: source === 'reddit-profile',
      _seenLive: source === 'reddit-profile' || source === 'reddit-search' || source === 'reddit-live',
      _deleted: isDeletedSubmission(incoming),
    };
  }
  const incDel = isDeletedSubmission(incoming);
  const curDel = existing._deleted;
  const liveIncoming = source === 'reddit-profile' || source === 'reddit-search' || source === 'reddit-live';
  // Prefer richer non-deleted copy; when both are live/non-deleted, prefer live Reddit data for fresh media links.
  const pickMediaFromIncoming = (!incDel && (liveIncoming || !postMediaOf(existing).length)) && postMediaOf(incoming).length > 0;
  const base = (liveIncoming && !incDel) ? { ...existing, ...incoming } : (!incDel && curDel) ? { ...existing, ...incoming } : { ...incoming, ...existing };
  // Never overwrite real archived text/media with deleted placeholders.
  if (isDeletedText(base.selftext) && !isDeletedText(existing.selftext)) base.selftext = existing.selftext;
  if (isDeletedText(base.selftext) && !isDeletedText(incoming.selftext)) base.selftext = incoming.selftext;
  if (!base.title && (existing.title || incoming.title)) base.title = existing.title || incoming.title;
  if (pickMediaFromIncoming) {
    for (const k of ['media', 'secure_media', 'media_metadata', 'gallery_data', 'preview', 'url_overridden_by_dest', 'url', 'crosspost_parent_list']) {
      if (incoming[k] !== undefined) base[k] = incoming[k];
    }
  } else if (!postMediaOf(base).length && postMediaOf(existing).length) {
    for (const k of ['media', 'secure_media', 'media_metadata', 'gallery_data', 'preview', 'url_overridden_by_dest', 'url', 'crosspost_parent_list']) {
      if (existing[k] !== undefined) base[k] = existing[k];
    }
  }
  base.author = (base.author && base.author !== '[deleted]') ? base.author : username;
  base._sources = [...sources];
  base._seenProfile = !!(existing._seenProfile || source === 'reddit-profile');
  base._seenLive = !!(existing._seenLive || (liveIncoming && !incDel));
  base._deleted = !!(existing._deleted || incDel);
  return base;
}

function mergeComment(existing, incoming, source, username) {
  const sources = new Set(existing?._sources || []);
  sources.add(source);
  if (!existing) {
    return {
      ...incoming,
      author: incoming.author && incoming.author !== '[deleted]' ? incoming.author : username,
      _sources: [...sources],
      _seenProfile: source === 'reddit-profile',
      _seenLive: source === 'reddit-profile' || source === 'reddit-search',
      _deleted: isDeletedComment(incoming),
    };
  }
  const incDel = isDeletedComment(incoming);
  const liveIncoming = source === 'reddit-profile' || source === 'reddit-search';
  const base = (liveIncoming && !incDel) ? { ...existing, ...incoming } : (!incDel && existing._deleted) ? { ...existing, ...incoming } : { ...incoming, ...existing };
  if (isDeletedText(base.body) && !isDeletedText(existing.body)) base.body = existing.body;
  if (isDeletedText(base.body) && !isDeletedText(incoming.body)) base.body = incoming.body;
  if (!base.media_metadata && (existing.media_metadata || incoming.media_metadata)) base.media_metadata = existing.media_metadata || incoming.media_metadata;
  base.author = (base.author && base.author !== '[deleted]') ? base.author : username;
  base._sources = [...sources];
  base._seenProfile = !!(existing._seenProfile || source === 'reddit-profile');
  base._seenLive = !!(existing._seenLive || (liveIncoming && !incDel));
  base._deleted = !!(existing._deleted || incDel);
  return base;
}

// ---------------------------------------------------------------- source fetchers

async function fetchRedditListing(baseUrl, { username, expectedKind, maxPages, maxItems, incremental, knownIds, keyFn, signal, onItems }) {
  const target = username.toLowerCase();
  let after = null;
  let total = 0;
  let knownStreak = 0;
  for (let page = 0; page < maxPages; page++) {
    if (signal?.aborted) break;
    const sep = baseUrl.includes('?') ? '&' : '?';
    const url = `${baseUrl}${sep}limit=100&raw_json=1${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const res = await fetchJson(url, { signal, credentials: 'include', timeoutMs: 15000, retries: 1 });
    if (!res.ok) return { total, error: res.error };
    const children = res.data?.data?.children;
    if (!Array.isArray(children) || !children.length) break;
    const matched = [];
    for (const ch of children) {
      if (expectedKind && ch.kind !== expectedKind) continue;
      const d = ch.data;
      if (!d?.id) continue;
      if (d.author && d.author.toLowerCase() !== target) continue;
      matched.push(d);
      if (incremental && knownIds?.has(keyFn(d))) knownStreak++; else knownStreak = 0;
    }
    if (matched.length) {
      total += matched.length;
      await onItems(matched);
    }
    after = res.data?.data?.after || null;
    if (!after) break;
    if (maxItems && total >= maxItems) break;
    if (incremental && knownStreak >= 8) break;
    await sleep(PAGE_DELAY_MS, signal);
  }
  return { total, error: null };
}

async function fetchArchiveSource({ name, buildUrl, inclusiveBefore, maxPages, maxItems, incremental, knownIds, keyFn, signal, onItems }) {
  let before = null;
  let total = 0;
  let knownStreak = 0;
  let pageSize = maxItems ? Math.min(100, Math.max(25, maxItems)) : 100;
  const seenLocal = new Set();
  for (let page = 0; page < maxPages; page++) {
    if (signal?.aborted) break;
    const reqSize = maxItems ? Math.min(pageSize, Math.max(10, maxItems - total)) : pageSize;
    let res = await fetchJson(buildUrl(before, reqSize), { signal, credentials: 'omit', timeoutMs: 15000, retries: 1 });
    // Arctic Shift can time out on limit=100 for very prolific accounts; fall back to smaller pages.
    if (!res.ok && !res.aborted && pageSize > 25 && /timeout|504|abort/i.test(String(res.error || ''))) {
      pageSize = 25;
      res = await fetchJson(buildUrl(before, Math.min(pageSize, reqSize)), { signal, credentials: 'omit', timeoutMs: 15000, retries: 0 });
    }
    if (!res.ok) return { total, error: res.error, source: name };
    const rows = Array.isArray(res.data?.data) ? res.data.data : [];
    if (!rows.length) break;
    let oldest = Infinity;
    const fresh = [];
    for (const d of rows) {
      if (!d?.id) continue;
      const ts = Math.floor(Number(d.created_utc) || 0);
      if (ts > 0 && ts < oldest) oldest = ts;
      if (seenLocal.has(d.id)) continue;
      seenLocal.add(d.id);
      fresh.push(d);
      if (incremental && knownIds?.has(keyFn(d))) knownStreak++; else knownStreak = 0;
    }
    if (fresh.length) {
      total += fresh.length;
      await onItems(fresh);
    }
    if (!fresh.length || rows.length < reqSize || !Number.isFinite(oldest)) break;
    let nextBefore = inclusiveBefore ? oldest - 1 : oldest;
    if (before != null && nextBefore >= before) nextBefore = before - 1;
    if (nextBefore <= 0) break;
    before = nextBefore;
    if (maxItems && total >= maxItems) break;
    if (incremental && knownStreak >= 8) break;
    await sleep(PAGE_DELAY_MS, signal);
  }
  return { total, error: null, source: name };
}

// Refresh archive-only posts against Reddit's live /by_id/ endpoint so hidden-but-live posts get
// fresh media URLs (galleries, videos, high-res previews) and deleted posts are flagged accurately.
async function enrichPostsLive(postsMap, username, signal) {
  const ids = [...postsMap.values()]
    .filter(p => !p._seenLive)
    .sort((a, b) => (Number(b.created_utc) || 0) - (Number(a.created_utc) || 0))
    .slice(0, 500)
    .map(p => p.id);
  for (let i = 0; i < ids.length; i += 100) {
    if (signal?.aborted) break;
    const batch = ids.slice(i, i + 100);
    const url = `${REDDIT}/by_id/${batch.map(id => `t3_${id}`).join(',')}.json?raw_json=1`;
    const res = await fetchJson(url, { signal, credentials: 'include', timeoutMs: 15000, retries: 1 });
    if (!res.ok) break; // rate-limited or blocked: keep archived data as-is
    const children = res.data?.data?.children || [];
    for (const ch of children) {
      const d = ch?.data;
      if (!d?.id || !postsMap.has(d.id)) continue;
      postsMap.set(d.id, mergeSubmission(postsMap.get(d.id), d, 'reddit-live', username));
    }
    if (i + 100 < ids.length) await sleep(350, signal);
  }
}

// Refresh archive-only comments that carry or reference media so signed preview URLs & media_metadata stay fresh.
async function enrichCommentsLive(commentsMap, username, signal) {
  const hasMediaHint = (c) => !!c.media_metadata || /(?:i|preview|media)\.redd\.it|!\[img\]/i.test(c.body || '');
  const ids = [...commentsMap.values()]
    .filter(c => !c._seenLive && hasMediaHint(c))
    .sort((a, b) => (Number(b.created_utc) || 0) - (Number(a.created_utc) || 0))
    .slice(0, 300)
    .map(c => c.id);
  for (let i = 0; i < ids.length; i += 100) {
    if (signal?.aborted) break;
    const batch = ids.slice(i, i + 100);
    const url = `${REDDIT}/by_id/${batch.map(id => `t1_${id}`).join(',')}.json?raw_json=1`;
    const res = await fetchJson(url, { signal, credentials: 'include', timeoutMs: 15000, retries: 1 });
    if (!res.ok) break;
    const children = res.data?.data?.children || [];
    for (const ch of children) {
      const d = ch?.data;
      if (!d?.id || !commentsMap.has(d.id)) continue;
      commentsMap.set(d.id, mergeComment(commentsMap.get(d.id), d, 'reddit-live', username));
    }
    if (i + 100 < ids.length) await sleep(350, signal);
  }
}

// ---------------------------------------------------------------- main orchestrator

/**
 * Fetches visible, hidden, and archived posts & comments for a Reddit user across:
 *   1. Reddit profile JSON (/user/<u>/submitted.json & /comments.json)
 *   2. Reddit live search (/search.json?q=author:<u>)
 *   3. Arctic Shift (/api/posts/search & /api/comments/search)
 *   4. PullPush (/reddit/search/submission/ & /reddit/search/comment/)
 *
 * Returns merged posts, comments, normalized SaveX records, and per-source counts.
 */
export async function fetchHiddenRedditProfile(username, {
  maxPosts = 0,
  incremental = false,
  knownIds = new Set(),
  signal,
  onProgress,
} = {}) {
  const u = encodeURIComponent(username);
  const postsMap = new Map();    // base36 id -> merged raw submission
  const commentsMap = new Map(); // base36 id -> merged raw comment
  const sourceStats = {
    redditProfile: { posts: 0, comments: 0, error: null },
    redditSearch: { posts: 0, comments: 0, error: null },
    arcticShift: { posts: 0, comments: 0, error: null },
    pullPush: { posts: 0, comments: 0, error: null },
  };

  const report = (phase) => onProgress?.({
    phase,
    posts: postsMap.size,
    comments: commentsMap.size,
    sourceStats,
  });

  const addPosts = (source) => (list) => {
    for (const d of list) postsMap.set(d.id, mergeSubmission(postsMap.get(d.id), d, source, username));
    report('posts');
  };
  const addComments = (source) => (list) => {
    for (const c of list) commentsMap.set(c.id, mergeComment(commentsMap.get(c.id), c, source, username));
    report('comments');
  };

  const postKey = (d) => `reddit:${d.id}`;
  const commentKey = (c) => {
    const linkId = String(c.link_id || '').replace(/^t3_/, '');
    return linkId ? `reddit:c_${linkId}_${c.id}` : `reddit:c_${c.id}`;
  };
  const maxComments = maxPosts ? maxPosts * 3 : 0;

  // Phase 1: Visible profile + live Reddit author: search (catches brand-new posts not yet in archives).
  report('reddit');
  const [profPosts, searchPosts] = await Promise.all([
    fetchRedditListing(`${REDDIT}/user/${u}/submitted.json?sort=new`, {
      username, expectedKind: 't3', maxPages: 10, maxItems: maxPosts, incremental, knownIds, keyFn: postKey, signal,
      onItems: addPosts('reddit-profile'),
    }),
    fetchRedditListing(`${REDDIT}/search.json?q=${encodeURIComponent(`author:${username}`)}&sort=new&t=all&include_over_18=on`, {
      username, expectedKind: 't3', maxPages: REDDIT_SEARCH_PAGES, maxItems: maxPosts, incremental, knownIds, keyFn: postKey, signal,
      onItems: addPosts('reddit-search'),
    }),
  ]);
  sourceStats.redditProfile.posts = profPosts.total;
  sourceStats.redditProfile.error = profPosts.error;
  sourceStats.redditSearch.posts = searchPosts.total;
  sourceStats.redditSearch.error = searchPosts.error;

  if (!signal?.aborted) {
    const [profComments, searchComments] = await Promise.all([
      fetchRedditListing(`${REDDIT}/user/${u}/comments.json?sort=new`, {
        username, expectedKind: 't1', maxPages: 10, maxItems: maxComments, incremental, knownIds, keyFn: commentKey, signal,
        onItems: addComments('reddit-profile'),
      }),
      fetchRedditListing(`${REDDIT}/search.json?q=${encodeURIComponent(`author:${username}`)}&type=comment&sort=new&t=all&include_over_18=on`, {
        username, expectedKind: 't1', maxPages: REDDIT_SEARCH_PAGES, maxItems: maxComments, incremental, knownIds, keyFn: commentKey, signal,
        onItems: addComments('reddit-search'),
      }),
    ]);
    sourceStats.redditProfile.comments = profComments.total;
    sourceStats.redditSearch.comments = searchComments.total;
  }

  // Phase 2: Arctic Shift + PullPush posts (run in parallel; separate hosts).
  if (!signal?.aborted) {
    report('archives');
    const [asPosts, ppPosts] = await Promise.all([
      fetchArchiveSource({
        name: 'arctic-shift',
        buildUrl: (before, size) => `${ARCTIC_SHIFT}/api/posts/search?author=${u}&sort=desc&limit=${size}${before ? `&before=${before}` : ''}`,
        inclusiveBefore: false,
        maxPages: MAX_PAGES,
        maxItems: maxPosts,
        incremental,
        knownIds,
        keyFn: postKey,
        signal,
        onItems: addPosts('arctic-shift'),
      }),
      fetchArchiveSource({
        name: 'pullpush',
        buildUrl: (before, size) => `${PULLPUSH}/reddit/search/submission/?author=${u}&sort=desc&sort_type=created_utc&size=${size}${before ? `&before=${before}` : ''}`,
        inclusiveBefore: true,
        maxPages: MAX_PAGES,
        maxItems: maxPosts,
        incremental,
        knownIds,
        keyFn: postKey,
        signal,
        onItems: addPosts('pullpush'),
      }),
    ]);
    sourceStats.arcticShift.posts = asPosts.total;
    sourceStats.arcticShift.error = asPosts.error;
    sourceStats.pullPush.posts = ppPosts.total;
    sourceStats.pullPush.error = ppPosts.error;
  }

  // Phase 3: Arctic Shift + PullPush comments (run in parallel; separate hosts).
  if (!signal?.aborted) {
    report('comments');
    const [asCom, ppCom] = await Promise.all([
      fetchArchiveSource({
        name: 'arctic-shift',
        buildUrl: (before, size) => `${ARCTIC_SHIFT}/api/comments/search?author=${u}&sort=desc&limit=${size}${before ? `&before=${before}` : ''}`,
        inclusiveBefore: false,
        maxPages: MAX_PAGES,
        maxItems: maxComments,
        incremental,
        knownIds,
        keyFn: commentKey,
        signal,
        onItems: addComments('arctic-shift'),
      }),
      fetchArchiveSource({
        name: 'pullpush',
        buildUrl: (before, size) => `${PULLPUSH}/reddit/search/comment/?author=${u}&sort=desc&sort_type=created_utc&size=${size}${before ? `&before=${before}` : ''}`,
        inclusiveBefore: true,
        maxPages: MAX_PAGES,
        maxItems: maxComments,
        incremental,
        knownIds,
        keyFn: commentKey,
        signal,
        onItems: addComments('pullpush'),
      }),
    ]);
    sourceStats.arcticShift.comments = asCom.total;
    if (asCom.error && !sourceStats.arcticShift.error) sourceStats.arcticShift.error = asCom.error;
    sourceStats.pullPush.comments = ppCom.total;
    if (ppCom.error && !sourceStats.pullPush.error) sourceStats.pullPush.error = ppCom.error;
  }

  // Phase 4: Enrich archive-only posts & media comments via Reddit /by_id/ for fresh URLs & deleted status.
  if (!signal?.aborted && (postsMap.size || commentsMap.size)) {
    report('refresh');
    if (postsMap.size) await enrichPostsLive(postsMap, username, signal);
    if (!signal?.aborted && commentsMap.size) await enrichCommentsLive(commentsMap, username, signal);
  }

  const profileQueried = !sourceStats.redditProfile.error;
  const rawPosts = [...postsMap.values()].sort((a, b) => (Number(b.created_utc) || 0) - (Number(a.created_utc) || 0));
  const rawComments = [...commentsMap.values()].sort((a, b) => (Number(b.created_utc) || 0) - (Number(a.created_utc) || 0));

  const limitedPosts = maxPosts ? rawPosts.slice(0, maxPosts) : rawPosts;
  const limitedComments = maxComments ? rawComments.slice(0, maxComments) : rawComments;

  const normalizedPosts = limitedPosts.map(d => normalizeRedditPost(d, username, {
    sources: d._sources || [],
    hidden: profileQueried && !d._seenProfile,
    deleted: !!d._deleted,
  }));
  const normalizedComments = limitedComments.map(c => normalizeRedditComment(c, username, {
    sources: c._sources || [],
    hidden: profileQueried && !c._seenProfile,
    deleted: !!c._deleted,
  }));

  // Phase 5: Resolve linked RedGIFs & Imgur albums/pages for items that had no direct Reddit media.
  if (!signal?.aborted && [...normalizedPosts, ...normalizedComments].some(x => !x.media?.length && x.externalLinks?.length)) {
    report('external');
    await resolveExternalRedditMedia([...normalizedPosts, ...normalizedComments], { signal, limit: 80 });
  }

  return {
    posts: limitedPosts,
    comments: limitedComments,
    normalizedPosts,
    normalizedComments,
    sourceStats,
    profileQueried,
    aborted: !!signal?.aborted,
  };
}

// ---------------------------------------------------------------- source status summary

function shortSourceErr(err) {
  const s = String(err || '');
  const code = s.match(/HTTP\s+(\d{3})/i);
  if (code) return code[1];
  if (/timeout|abort/i.test(s)) return 'timeout';
  return 'err';
}

export function formatSourceSummary(sourceStats) {
  if (!sourceStats) return '';
  const fmt = (label, st) => {
    if (!st) return '';
    const p = Number(st.posts) || 0, c = Number(st.comments) || 0;
    if (p || c) return `${label} ${p}p/${c}c`;
    if (st.error) return `${label} ${shortSourceErr(st.error)}`;
    return `${label} 0`;
  };
  const parts = [];
  if (sourceStats.redditProfile) parts.push(fmt('Reddit', sourceStats.redditProfile));
  if (sourceStats.redditSearch && (sourceStats.redditSearch.posts || sourceStats.redditSearch.comments || sourceStats.redditSearch.error !== sourceStats.redditProfile?.error)) {
    parts.push(fmt('Search', sourceStats.redditSearch));
  }
  if (sourceStats.arcticShift) parts.push(fmt('Arctic Shift', sourceStats.arcticShift));
  if (sourceStats.pullPush) parts.push(fmt('PullPush', sourceStats.pullPush));
  return parts.filter(Boolean).join(' · ');
}

// ---------------------------------------------------------------- HTML + JSON transcript export

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const SOURCE_LABEL = {
  'reddit-profile': 'Profile',
  'reddit-search': 'Reddit Search',
  'reddit-live': 'Reddit Live',
  'arctic-shift': 'Arctic Shift',
  pullpush: 'PullPush',
};

function linkify(text) {
  const raw = String(text || '');
  const parts = [];
  let last = 0;
  for (const m of raw.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
    parts.push(esc(raw.slice(last, m.index)));
    const url = m[0].replace(/[.,;!?]+$/, '');
    parts.push(`<a href="${esc(url)}" target="_blank" rel="noreferrer noopener">${esc(url)}</a>`);
    last = m.index + url.length;
  }
  parts.push(esc(raw.slice(last)));
  return parts.join('');
}

export function buildRedditTranscriptJson(username, normalizedPosts, normalizedComments, sourceStats) {
  return JSON.stringify({
    username,
    platform: 'Reddit',
    exportedAt: new Date().toISOString(),
    savedBy: 'SaveX',
    counts: {
      posts: normalizedPosts.length,
      comments: normalizedComments.length,
      hiddenPosts: normalizedPosts.filter(p => p.hiddenMeta?.hidden).length,
      hiddenComments: normalizedComments.filter(c => c.hiddenMeta?.hidden).length,
      deletedPosts: normalizedPosts.filter(p => p.hiddenMeta?.deleted).length,
      deletedComments: normalizedComments.filter(c => c.hiddenMeta?.deleted).length,
      withMedia: normalizedPosts.filter(p => p.media?.length).length + normalizedComments.filter(c => c.media?.length).length,
    },
    sources: sourceStats,
    posts: normalizedPosts.map(p => ({
      id: p.code,
      url: p.url,
      subreddit: p.community,
      createdAt: p.takenAt ? new Date(p.takenAt).toISOString() : null,
      score: p.likeCount,
      numComments: p.replyCount,
      nsfw: p.sensitive,
      spoiler: p.spoiler,
      hiddenFromProfile: !!p.hiddenMeta?.hidden,
      deleted: !!p.hiddenMeta?.deleted,
      sources: p.hiddenMeta?.sources || [],
      text: p.caption,
      media: (p.media || []).map(m => ({ kind: m.kind, url: m.url, width: m.w, height: m.h })),
    })),
    comments: normalizedComments.map(c => ({
      id: c.code,
      url: c.url,
      subreddit: c.community,
      createdAt: c.takenAt ? new Date(c.takenAt).toISOString() : null,
      score: c.likeCount,
      nsfw: c.sensitive,
      hiddenFromProfile: !!c.hiddenMeta?.hidden,
      deleted: !!c.hiddenMeta?.deleted,
      sources: c.hiddenMeta?.sources || [],
      body: c.caption,
      media: (c.media || []).map(m => ({ kind: m.kind, url: m.url, width: m.w, height: m.h })),
    })),
  }, null, 2);
}

export function buildRedditTranscriptHtml(username, normalizedPosts, normalizedComments, sourceStats, localPaths = null) {
  const all = [
    ...normalizedPosts.map(p => ({ ...p, _kind: 'post' })),
    ...normalizedComments.map(c => ({ ...c, _kind: 'comment' })),
  ].sort((a, b) => (b.takenAt || 0) - (a.takenAt || 0));

  const subs = [...new Set(all.map(x => x.community).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const hiddenCount = all.filter(x => x.hiddenMeta?.hidden).length;
  const deletedCount = all.filter(x => x.hiddenMeta?.deleted).length;
  const mediaCount = all.filter(x => x.media?.length).length;

  const localFor = (postId, idx) => {
    if (!localPaths) return null;
    const arr = localPaths instanceof Map ? localPaths.get(postId) : localPaths[postId];
    return arr?.[idx] || null;
  };

  const cards = all.map(x => {
    const isPost = x._kind === 'post';
    const [title, ...bodyLines] = isPost ? String(x.caption || '').split('\n\n') : ['', String(x.caption || '')];
    const body = bodyLines.join('\n\n');
    const date = x.takenAt ? new Date(x.takenAt).toLocaleString() : '';
    const badges = [
      `<span class="b ${isPost ? 'post' : 'com'}">${isPost ? 'Post' : 'Comment'}</span>`,
      x.community ? `<span class="b sub">${esc(x.community)}</span>` : '',
      x.hiddenMeta?.hidden ? '<span class="b hid">Hidden</span>' : '',
      x.hiddenMeta?.deleted ? '<span class="b del">Deleted</span>' : '',
      x.sensitive ? '<span class="b nsfw">NSFW</span>' : '',
      ...(x.hiddenMeta?.sources || []).map(s => `<span class="b src">${esc(SOURCE_LABEL[s] || s)}</span>`),
    ].filter(Boolean).join('');
    const mediaHtml = (x.media || []).length
      ? `<div class="media">${x.media.map((m, i) => {
          const rel = localFor(x.id, i);
          if (m.kind === 'video') {
            if (rel) {
              return `<div class="mitem"><video class="mvid" controls preload="metadata" src="${esc(rel)}"${m.thumb || m.poster ? ` poster="${esc(m.thumb || m.poster)}"` : ''} data-remote="${esc(m.url)}"></video><div class="mlinks"><a href="${esc(rel)}" target="_blank" rel="noreferrer noopener">Local</a> · <a href="${esc(m.url)}" target="_blank" rel="noreferrer noopener">Remote ↗</a></div></div>`;
            }
            return `<a class="mchip" href="${esc(m.url)}" target="_blank" rel="noreferrer noopener">▶ Video${m.w ? ` (${m.w}×${m.h})` : ''}</a>`;
          }
          if (rel) {
            return `<div class="mitem"><a class="mthumb" href="${esc(rel)}" target="_blank" rel="noreferrer noopener"><img src="${esc(rel)}" data-remote="${esc(m.thumb || m.url)}" onerror="if(!this.dataset.fb){this.dataset.fb=1;this.src=this.dataset.remote}" loading="lazy" referrerpolicy="no-referrer" alt=""></a><div class="mlinks"><a href="${esc(rel)}" target="_blank" rel="noreferrer noopener">Local</a> · <a href="${esc(m.url)}" target="_blank" rel="noreferrer noopener">Remote ↗</a></div></div>`;
          }
          return `<a class="mthumb" href="${esc(m.url)}" target="_blank" rel="noreferrer noopener"><img src="${esc(m.thumb || m.url)}" loading="lazy" referrerpolicy="no-referrer" alt=""></a>`;
        }).join('')}</div>`
      : '';
    return `<article class="card" data-kind="${x._kind}" data-sub="${esc(x.community)}" data-hid="${x.hiddenMeta?.hidden ? 1 : 0}" data-del="${x.hiddenMeta?.deleted ? 1 : 0}" data-media="${x.media?.length ? 1 : 0}" data-ts="${x.takenAt || 0}" data-score="${x.likeCount ?? 0}">
      <div class="meta">${badges}<span class="sp"></span><span class="dt">${esc(date)}</span>${x.likeCount != null ? `<span class="sc">▲ ${x.likeCount}</span>` : ''}<a class="open" href="${esc(x.url)}" target="_blank" rel="noreferrer noopener">Reddit ↗</a></div>
      ${isPost && title ? `<h3>${esc(title)}</h3>` : ''}
      ${body ? `<div class="body">${linkify(body)}</div>` : (!isPost ? '<div class="body muted">(empty or deleted before archival)</div>' : '')}
      ${mediaHtml}
    </article>`;
  }).join('\n');

  const srcSummary = formatSourceSummary(sourceStats);

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>u/${esc(username)} · SaveX Reddit Archive</title>
<style>
:root{color-scheme:dark;--bg:#0a0a0a;--card:#141414;--card2:#1c1c1c;--line:#232323;--fg:#f5f5f5;--fg2:#a8a8a8;--mute:#6b6b6b;--red:#ff2d2d}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
header{position:sticky;top:0;z-index:5;padding:14px 20px;background:rgba(10,10,10,.94);backdrop-filter:blur(12px);border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:10px 14px;align-items:center}
h1{margin:0;font-size:18px;font-weight:800}header small{color:var(--fg2)}
.controls{display:flex;flex-wrap:wrap;gap:8px;width:100%;align-items:center}
input,select{background:var(--card2);border:1px solid var(--line);color:var(--fg);border-radius:9px;padding:7px 11px;font:inherit;outline:none}
input{flex:1;min-width:200px}input:focus,select:focus{border-color:var(--fg2)}
.tabs{display:flex;gap:4px;flex-wrap:wrap}
.tabs button{border:0;border-radius:8px;padding:6px 11px;background:var(--card2);color:var(--fg2);font:600 12.5px inherit;cursor:pointer}
.tabs button.on{background:var(--fg);color:#000}
main{max-width:960px;margin:0 auto;padding:16px 20px 60px;display:flex;flex-direction:column;gap:12px}
.stats{display:flex;flex-wrap:wrap;gap:8px 16px;font-size:12.5px;color:var(--fg2)}
.stats b{color:var(--fg)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;display:flex;flex-direction:column;gap:8px}
.meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:12px}
.sp{flex:1}
.b{padding:2px 8px;border-radius:6px;font-weight:700;font-size:11.5px;background:var(--card2);color:var(--fg2)}
.b.post{background:#232a3a;color:#93c5fd}.b.com{background:#242030;color:#d8b4fe}
.b.hid{background:rgba(255,45,45,.16);color:#ff7b7b}.b.del{background:rgba(245,158,11,.16);color:#fcd34d}
.b.nsfw{background:var(--red);color:#fff}.b.src{color:var(--mute)}
.dt,.sc{color:var(--mute)}.open{color:var(--red);text-decoration:none;font-weight:600}.open:hover{text-decoration:underline}
h3{margin:0;font-size:15.5px;line-height:1.35}
.body{white-space:pre-wrap;word-break:break-word;color:#d9d9df;font-size:13.5px}
.body a{color:#93c5fd;text-decoration:none}.body a:hover{text-decoration:underline}
.muted{color:var(--mute);font-style:italic}
.media{display:flex;flex-wrap:wrap;gap:10px;margin-top:2px;align-items:flex-start}
.mitem{display:flex;flex-direction:column;gap:4px;max-width:100%}
.mthumb img,.mvid{display:block;max-height:240px;max-width:100%;border-radius:10px;background:#000}
.mlinks{font-size:11.5px;color:var(--mute);display:flex;gap:6px}.mlinks a{color:var(--fg2);text-decoration:none}.mlinks a:hover{text-decoration:underline;color:var(--fg)}
.mchip{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:9px;background:var(--card2);color:var(--fg);text-decoration:none;font-weight:600;font-size:12.5px}
.empty{text-align:center;color:var(--mute);padding:48px 16px}
</style></head><body>
<header>
  <h1>u/${esc(username)}</h1>
  <small>${normalizedPosts.length} posts · ${normalizedComments.length} comments · ${hiddenCount} hidden · ${deletedCount} deleted · ${mediaCount} with media · SaveX</small>
  <div class="controls">
    <div class="tabs" id="tabs">
      <button data-f="all" class="on">All (${all.length})</button>
      <button data-f="post">Posts (${normalizedPosts.length})</button>
      <button data-f="comment">Comments (${normalizedComments.length})</button>
      <button data-f="hidden">Hidden (${hiddenCount})</button>
      <button data-f="deleted">Deleted (${deletedCount})</button>
      <button data-f="media">Media (${mediaCount})</button>
    </div>
    <select id="sub"><option value="">All subreddits (${subs.length})</option>${subs.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}</select>
    <select id="sort"><option value="new">Newest</option><option value="old">Oldest</option><option value="top">Top score</option></select>
    <input id="q" type="search" placeholder="Search titles, comments, links…">
  </div>
</header>
<main>
  <div class="stats"><span>Exported <b>${esc(new Date().toLocaleString())}</b></span>${srcSummary ? `<span>Sources: <b>${esc(srcSummary)}</b></span>` : ''}<span id="shown"></span></div>
  <div id="list">${cards || '<div class="empty">No posts or comments found for this user across the queried sources.</div>'}</div>
</main>
<script>
const list = document.getElementById('list');
const items = [...list.children].filter(el => el.classList.contains('card'));
let tab = 'all';
function apply() {
  const q = document.getElementById('q').value.trim().toLowerCase();
  const sub = document.getElementById('sub').value;
  const sort = document.getElementById('sort').value;
  const ordered = [...items].sort((a, b) => sort === 'old' ? Number(a.dataset.ts) - Number(b.dataset.ts)
    : sort === 'top' ? Number(b.dataset.score) - Number(a.dataset.score) : Number(b.dataset.ts) - Number(a.dataset.ts));
  let visible = 0;
  for (const el of ordered) {
    const okTab = tab === 'all' || (tab === 'post' && el.dataset.kind === 'post') || (tab === 'comment' && el.dataset.kind === 'comment')
      || (tab === 'hidden' && el.dataset.hid === '1') || (tab === 'deleted' && el.dataset.del === '1') || (tab === 'media' && el.dataset.media === '1');
    const okSub = !sub || el.dataset.sub === sub;
    const okQ = !q || el.textContent.toLowerCase().includes(q);
    el.style.display = (okTab && okSub && okQ) ? '' : 'none';
    if (okTab && okSub && okQ) visible++;
    list.appendChild(el);
  }
  document.getElementById('shown').textContent = 'Showing ' + visible + ' of ' + items.length;
}
document.getElementById('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  tab = b.dataset.f;
  for (const x of document.querySelectorAll('#tabs button')) x.classList.toggle('on', x === b);
  apply();
});
document.getElementById('q').addEventListener('input', apply);
document.getElementById('sub').addEventListener('change', apply);
document.getElementById('sort').addEventListener('change', apply);
for (const v of document.querySelectorAll('video[data-remote]')) {
  v.addEventListener('error', () => {
    if (v.dataset.fb) return;
    v.dataset.fb = '1';
    if (!/\.m3u8(?:$|\?)/i.test(v.dataset.remote || '')) v.src = v.dataset.remote;
  });
}
apply();
</script>
</body></html>`;
}
