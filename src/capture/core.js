// SaveX capture core. Runs in the page's MAIN world at document_start, on every supported
// site, before that site's adapter (src/platforms/<id>/capture.js) registers itself.
//
// It watches the data the page itself loads (fetch/XHR responses and server-rendered JSON),
// walks it, and asks each registered adapter "is this object a post?". Posts are normalized
// by the adapter and handed on:
//   - in the Chrome extension: window.postMessage -> src/content/content.js
//   - in a native app WebView: window.SaveXNative.postMessage(json) if the app provides it (Android's
//     WebMessageListener, which only exists in the site's own main page, never in its ads or embeds)
// It has no chrome.* dependencies, so the very same file runs inside the Android app.
(() => {
  if (window.SaveXCapture) return;

  const TAG = '__savex__';
  const adapters = [];
  const seen = new Set(); // namespaced post ids already emitted on this page
  const sent = new Map(); // id -> last version sent by a scanning adapter (resent only when it changes)
  const pendingDocs = []; // data that arrived before an adapter registered

  // Helpers shared by adapters (Meta's Threads/Instagram/Facebook use the same shapes).
  const util = {
    bestImage(candidates) {
      if (!Array.isArray(candidates) || !candidates.length) return null;
      let best = candidates[0];
      for (const c of candidates) if ((c.width || 0) * (c.height || 0) > (best.width || 0) * (best.height || 0)) best = c;
      return best;
    },
    // Smallest candidate that is still >= 320px wide; used for library thumbnails.
    thumbImage(candidates) {
      if (!Array.isArray(candidates) || !candidates.length) return null;
      const sorted = [...candidates].sort((a, b) => (a.width || 0) - (b.width || 0));
      return sorted.find(c => (c.width || 0) >= 320) || sorted[sorted.length - 1];
    },
    bestVideo(versions) {
      if (!Array.isArray(versions) || !versions.length) return null;
      let best = versions[0];
      for (const v of versions) if ((v.width || 0) * (v.height || 0) > (best.width || 0) * (best.height || 0)) best = v;
      return best;
    },
    // Stable CDN asset id: the file name in the URL path, without extension.
    assetId(url) {
      try {
        const last = new URL(url).pathname.split('/').pop() || '';
        return last.replace(/\.[a-z0-9]+$/i, '') || null;
      } catch { return null; }
    },
    // Inline DASH manifest XML (Instagram Reels, Facebook HD videos) -> highest-res MP4 + audio URLs.
    dashMedia(xml) {
      if (typeof xml !== 'string' || !xml.includes('<MPD') || typeof DOMParser === 'undefined') return null;
      try {
        const doc = new DOMParser().parseFromString(xml, 'application/xml');
        if (doc.getElementsByTagNameNS('*', 'ContentProtection').length) return null;
        const kids = (el, name) => [...(el?.children || [])].filter(c => c.localName === name);
        const period = kids(doc.documentElement, 'Period')[0];
        if (!period) return null;
        let bestV = null, bestA = null;
        for (const set of kids(period, 'AdaptationSet')) {
          for (const rep of kids(set, 'Representation')) {
            if (kids(rep, 'SegmentTemplate').length || kids(rep, 'SegmentList').length || kids(set, 'SegmentTemplate').length) continue;
            const base = kids(rep, 'BaseURL')[0]?.textContent?.trim();
            if (!base || !/^https:\/\//.test(base)) continue;
            const mime = rep.getAttribute('mimeType') || set.getAttribute('mimeType') || '';
            const ctype = set.getAttribute('contentType') || mime.split('/')[0];
            if (!/mp4/i.test(mime)) continue;
            const bw = Number(rep.getAttribute('bandwidth')) || 0;
            if (ctype === 'video') {
              const w = Number(rep.getAttribute('width')) || 0;
              const h = Number(rep.getAttribute('height')) || 0;
              const avc = /^avc/i.test(rep.getAttribute('codecs') || '');
              const score = (w * h) * 10 + (avc ? 1 : 0);
              const prev = bestV ? (bestV.w * bestV.h) * 10 + (bestV.avc ? 1 : 0) : -1;
              if (score > prev || (score === prev && bw > bestV.bw)) bestV = { url: base, w, h, bw, avc };
            } else if (ctype === 'audio') {
              if (!bestA || bw > bestA.bw) bestA = { url: base, bw };
            }
          }
        }
        if (!bestV) return null;
        return { url: bestV.url, audioUrl: bestA?.url || undefined, w: bestV.w, h: bestV.h };
      } catch { return null; }
    },
    // Photos/videos of one Meta media node (Threads, Instagram and Facebook share this shape).
    // Logged-out pages may omit candidate sizes, so the original dimensions are the fallback.
    metaMedia(node) {
      const img = util.bestImage(node.image_versions2?.candidates);
      const thumb = util.thumbImage(node.image_versions2?.candidates);
      const vid = util.bestVideo(node.video_versions);
      const dash = util.dashMedia(node.video_dash_manifest);
      const w0 = node.original_width || 0, h0 = node.original_height || 0;
      const vidPx = (vid?.width || 0) * (vid?.height || 0);
      const dashPx = (dash?.w || 0) * (dash?.h || 0);
      if (dash && (!vid?.url || (dashPx > vidPx && dashPx > 0))) {
        return [{
          kind: 'video', url: dash.url, fallbackUrl: vid?.url || undefined, audioUrl: dash.audioUrl,
          assetId: util.assetId(vid?.url || dash.url),
          w: dash.w || w0, h: dash.h || h0,
          thumb: thumb?.url || img?.url || node.display_uri || null, poster: img?.url || node.display_uri || null,
        }];
      }
      if (vid?.url) {
        return [{
          kind: 'video', url: vid.url, assetId: util.assetId(vid.url),
          w: vid.width || w0, h: vid.height || h0,
          thumb: thumb?.url || img?.url || node.display_uri || null, poster: img?.url || node.display_uri || null,
        }];
      }
      const url = img?.url || node.display_uri;
      if (url) return [{ kind: 'image', url, assetId: util.assetId(url), w: img?.width || w0, h: img?.height || h0, thumb: thumb?.url || url }];
      return [];
    },
    // First URL-looking string under `obj` whose path matches `rx`.
    findUrl(obj, rx, maxDepth = 6) {
      let found = null;
      (function walk(o, d) {
        if (found || !o || typeof o !== 'object' || d > maxDepth) return;
        for (const k in o) {
          const v = o[k];
          if (typeof v === 'string' && /^https?:\/\//.test(v) && rx.test(v)) { found = v; return; }
          walk(v, d + 1);
        }
      })(obj, 0);
      return found;
    },
  };

  function emit(posts, origin) {
    if (!posts.length) return;
    try {
      if (window.SaveXNative?.postMessage) { window.SaveXNative.postMessage(JSON.stringify(posts)); return; }
    } catch { /* fall back to postMessage */ }
    window.postMessage({ [TAG]: true, type: 'posts', origin, posts }, '*');
  }

  function extract(root) {
    const found = [];
    const stack = [[root, 0]];
    while (stack.length) {
      const [o, d] = stack.pop();
      if (!o || typeof o !== 'object' || d > 80) continue;
      for (const a of adapters) {
        if (!a.postId) continue;
        let nativeId;
        try { nativeId = a.postId(o); } catch { nativeId = null; }
        if (!nativeId) continue;
        const id = `${a.platform}:${nativeId}`;
        if (seen.has(id)) break;
        try {
          const post = a.normalize(o, util);
          // Only a copy with media settles the post: sites send partial copies too (no media, no
          // author), and the first one mustn't hide a complete one that arrives later.
          if (post?.media?.length) seen.add(id);
          if (post) found.push({ ...post, id, nativeId: String(nativeId), platform: a.platform });
        } catch { /* skip malformed */ }
        break;
      }
      if (Array.isArray(o)) { for (const v of o) if (v && typeof v === 'object') stack.push([v, d + 1]); }
      else for (const k in o) { const v = o[k]; if (v && typeof v === 'object') stack.push([v, d + 1]); }
    }
    return found;
  }

  // Adapters whose posts are spread over many fragments (Facebook) read whole documents with
  // scan(doc, send) and send each post again whenever a later fragment completes it.
  function sender(a, out) {
    return (nativeId, post) => {
      if (!nativeId || !post) return;
      const id = `${a.platform}:${nativeId}`;
      const full = { ...post, id, nativeId: String(nativeId), platform: a.platform };
      const sig = JSON.stringify(full);
      if (sent.get(id) === sig) return;
      sent.set(id, sig);
      out.push(full);
    };
  }

  function scanWith(a, doc, origin) {
    const out = [];
    try { a.scan(doc, sender(a, out), util); } catch { /* never break the page */ }
    emit(out, origin);
  }

  function handleDoc(doc, origin) {
    if (!adapters.length) { pendingDocs.push([doc, origin]); return; }
    for (const a of adapters) if (a.scan) scanWith(a, doc, origin);
    emit(extract(doc), origin);
  }

  // Responses may be prefixed with "for (;;);" and may contain several JSON documents.
  function parseText(text, origin) {
    if (!text) return;
    if (adapters.length && !adapters.some(a => !a.textHint || text.includes(a.textHint))) return;
    const body = text.replace(/^\s*for\s*\(;;\);/, '');
    try { handleDoc(JSON.parse(body), origin); return; } catch { /* maybe several documents */ }
    for (const line of body.split('\n')) {
      const t = line.trim();
      if (!t || (t[0] !== '{' && t[0] !== '[')) continue;
      try { handleDoc(JSON.parse(t), origin); } catch { /* ignore */ }
    }
  }

  const interesting = (url) => adapters.length === 0 || adapters.some(a => a.requestRx.test(url));

  // fetch hook (installed on register() unless the adapter sets noFetchHook, which avoids
  // attributing unrelated page fetch warnings like Reddit's preload-head to the extension).
  let fetchHooked = false;
  function hookFetch() {
    if (fetchHooked) return;
    fetchHooked = true;
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      const p = origFetch.apply(this, args);
      if (interesting(url)) {
        p.then(res => { try { res.clone().text().then(t => parseText(t, 'fetch')).catch(() => {}); } catch { /* ignore */ } }, () => {});
      }
      return p;
    };
  }

  // Response body hook for adapters with noFetchHook: observes matching fetch responses without
  // placing core.js on the stack of window.fetch() calls.
  let resHooked = false;
  function hookResponse() {
    if (resHooked || typeof Response === 'undefined') return;
    resHooked = true;
    const origText = Response.prototype.text;
    const origJson = Response.prototype.json;
    Response.prototype.text = function () {
      const url = this.url || '';
      const p = origText.call(this);
      if (url && interesting(url)) p.then(t => parseText(t, 'fetch'), () => {});
      return p;
    };
    Response.prototype.json = function () {
      const url = this.url || '';
      const p = origJson.call(this);
      if (url && interesting(url)) p.then(d => { try { handleDoc(d, 'fetch'); } catch { /* ignore */ } }, () => {});
      return p;
    };
  }

  // XHR hook
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__sxUrl = String(url || '');
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    if (interesting(this.__sxUrl || '')) {
      this.addEventListener('load', () => {
        try {
          if (this.responseType === '' || this.responseType === 'text') parseText(this.responseText, 'xhr');
          else if (this.responseType === 'json' && this.response) handleDoc(this.response, 'xhr');
        } catch { /* ignore */ }
      });
    }
    return origSend.apply(this, args);
  };

  // Server-rendered JSON blobs
  const scanned = new WeakSet();
  function scanScripts() {
    if (!adapters.length) return;
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      if (scanned.has(s)) continue;
      scanned.add(s);
      const t = s.textContent;
      if (t && adapters.some(a => !a.textHint || t.indexOf(a.textHint) !== -1)) {
        try { handleDoc(JSON.parse(t), 'ssr'); } catch { /* ignore */ }
      }
    }
  }
  const mo = new MutationObserver(() => scanScripts());
  // Observe `document`, not documentElement: an app WebView injects this before <html> exists.
  mo.observe(document, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', scanScripts);
  window.addEventListener('load', () => { scanScripts(); setTimeout(() => mo.disconnect(), 15000); });

  // The content script may ask for everything again (e.g. it loaded late).
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || !e.data[TAG] || e.data.type !== 'rescan') return;
    seen.clear();
    sent.clear();
    for (const s of document.querySelectorAll('script[type="application/json"]')) scanned.delete(s);
    scanScripts();
  });

  window.SaveXCapture = {
    version: 1,
    util,
    /**
     * adapter = {
     *   platform:  'threads',                 // id from src/platforms/registry.js
     *   requestRx: /\/(graphql|api)\//,       // which network requests carry post data
     *   textHint:  'taken_at',                // cheap substring check before parsing JSON
     *   postId(obj)    -> native id string if obj is a post, else null
     *   normalize(obj, util) -> post (see src/platforms/README.md)
     *   // or, instead of postId/normalize:
     *   scan(doc, send, util) -> walks a whole parsed document and calls send(nativeId, post)
     * }
     */
    register(adapter) {
      adapters.push(adapter);
      if (adapter.noFetchHook) hookResponse(); else hookFetch();
      const docs = pendingDocs.splice(0);
      for (const [doc, origin] of docs) handleDoc(doc, origin);
      scanScripts();
      // For posts an adapter reads from the page itself (a site that sends no data, e.g. logged-out X).
      return {
        send(nativeId, post, origin = 'dom') {
          const out = [];
          sender(adapter, out)(nativeId, post);
          emit(out, origin);
        },
        ingest(text, origin = 'fetch') {
          parseText(text, origin);
        },
      };
    },
  };
})();
