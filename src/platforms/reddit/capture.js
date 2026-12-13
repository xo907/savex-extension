// Reddit adapter, page side (MAIN world). Runs after src/capture/core.js; also used unchanged by
// the Android app's WebView.
//
// Reddit's pages are finished HTML, so this adapter notices the posts on the page (their "t3_…"
// ids) and asks Reddit's own JSON API for them, in batches (/by_id/t3_a,t3_b.json). The core reads
// those responses like any other data the page loads.
(() => {
  const decode = (s) => String(s || '').replace(/&amp;/g, '&'); // older responses escape URLs

  const REDDIT_MEDIA_RX = /^https:\/\/(?:i|preview|external-preview|media)\.redd\.it\//i;

  // i.redd.it / preview.redd.it address -> the original file on i.redd.it.
  // media.redd.it and external-preview.redd.it URLs require their query string (?v=M, ?s=...) and stay intact.
  function original(url, mime) {
    const u = decode(url);
    const m = u.match(/^https:\/\/(?:preview|i)\.redd\.it\/(?:[^/?]*-)?([a-z0-9_-]+)\.(\w+)/i);
    if (!m) return u;
    // Preserve the URL's extension first: comment images use .jpeg and 404 on .jpg.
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

  function externalLinksIn(...texts) {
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

  function imgurItem(rawUrl) {
    const m = decode(rawUrl).match(/^https?:\/\/i\.imgur\.com\/([a-z0-9]+)\.(jpeg|jpg|png|webp|gifv|gif|mp4)(?:[?#].*)?$/i);
    if (!m) return null;
    const id = m[1], ext = m[2].toLowerCase();
    const isGifv = ext === 'gifv';
    const url = `https://i.imgur.com/${id}.${isGifv ? 'mp4' : ext}`;
    const kind = isGifv || ext === 'mp4' ? 'video' : ext === 'gif' ? 'gif' : 'image';
    return { kind, url, assetId: `imgur_${id}`, w: 0, h: 0, thumb: kind === 'video' ? `https://i.imgur.com/${id}h.jpg` : url };
  }

  function metadataMedia(meta, order) {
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
          assetId: reddItAssetId(url) || mid,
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
      const url = original(raw, m.m);
      const assetId = reddItAssetId(url) || mid;
      if (seen.has(assetId)) continue;
      seen.add(assetId);
      out.push({
        kind: /\.gif$/i.test(url) ? 'gif' : 'image',
        url,
        fallbackUrl: raw !== url ? raw : undefined,
        assetId,
        w,
        h,
        thumb: decode(m.p?.slice(-1)[0]?.u || raw) || url,
      });
    }
    return out;
  }

  function inlineMedia(text) {
    if (!text) return [];
    const out = [];
    const seen = new Set();
    const decoded = decode(text);
    for (const m of decoded.matchAll(/https:\/\/(?:i|preview|external-preview|media)\.redd\.it\/[^\s)"'<>\]\\]+/gi)) {
      const raw = m[0].replace(/[.,;!?]+$/, '');
      const url = original(raw);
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
      const item = imgurItem(m[0].replace(/[.,;!?]+$/, ''));
      if (!item || seen.has(item.assetId)) continue;
      seen.add(item.assetId);
      out.push(item);
    }
    return out;
  }

  function commentMediaOf(d) {
    const out = [];
    const seen = new Set();
    const add = (m) => { if (m?.assetId && !seen.has(m.assetId)) { seen.add(m.assetId); out.push(m); } };
    if (d.media_metadata) for (const m of metadataMedia(d.media_metadata)) add(m);
    for (const m of inlineMedia(d.body)) add(m);
    return out;
  }

  // A video with sound in one file, if the page offers one (Reddit's own player has it).
  function findInPost(postEl, sel, depth = 0) {
    if (!postEl || depth > 4) return null;
    const hit = postEl.querySelector(sel);
    if (hit) return hit;
    for (const n of postEl.querySelectorAll('*')) {
      if (n.shadowRoot) {
        const found = findInPost(n.shadowRoot, sel, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  function packagedMp4(id) {
    const postEl = document.querySelector(`shreddit-post[id="t3_${id}"]`);
    const el = document.querySelector(`shreddit-post[id="t3_${id}"] [packaged-media-json], [post-id="t3_${id}"][packaged-media-json]`)
      || (postEl && findInPost(postEl, '[packaged-media-json]'));
    if (!el) return null;
    try {
      const data = JSON.parse(el.getAttribute('packaged-media-json'));
      const perms = data?.playbackMp4s?.permutations || data?.downloadMp4s?.permutations || [];
      const best = perms.map(p => p.source).filter(s => s?.url)
        .sort((a, b) => (b.dimensions?.width || 0) * (b.dimensions?.height || 0) - (a.dimensions?.width || 0) * (a.dimensions?.height || 0))[0];
      return best ? { url: best.url, w: best.dimensions?.width || 0, h: best.dimensions?.height || 0 } : null;
    } catch { return null; }
  }

  function audioTrackFor(videoUrl) {
    const base = decode(videoUrl).split('?')[0].replace(/\/[^/]+$/, '');
    return /\/CMAF_/i.test(videoUrl) ? `${base}/CMAF_AUDIO_128.mp4` : `${base}/DASH_AUDIO_128.mp4`;
  }

  function mediaOf(d) {
    const src = d.crosspost_parent_list?.[0] || d; // a crosspost shows the original's media
    const thumb = decode(src.preview?.images?.[0]?.resolutions?.slice(-1)[0]?.url || (/^https?:\/\//.test(src.thumbnail || '') ? src.thumbnail : '') || '') || null;
    const v = src.secure_media?.reddit_video || src.media?.reddit_video || src.preview?.reddit_video_preview;
    if (v?.fallback_url || v?.hls_url || v?.dash_url) {
      const pk = packagedMp4(d.id) || (src !== d ? packagedMp4(src.id) : null);
      if (pk) {
        return [{
          kind: v.is_gif ? 'gif' : 'video', url: pk.url,
          assetId: (pk.url.match(/redd\.it\/(\w+)/) || [])[1] || src.id,
          w: pk.w || v.width || 0, h: pk.h || v.height || 0, thumb, poster: thumb,
        }];
      }
      if (v.fallback_url) {
        const url = decode(v.fallback_url);
        const base = url.split('?')[0].replace(/\/[^/]+$/, '');
        return [{
          kind: v.is_gif ? 'gif' : 'video', url, assetId: (base.match(/redd\.it\/(\w+)/) || [])[1] || src.id,
          w: v.width || 0, h: v.height || 0, thumb, poster: thumb,
          // Reddit's standard video file has no sound; SaveX adds this track to it (extension and app).
          audioUrl: v.has_audio !== false && !v.is_gif ? audioTrackFor(url) : undefined,
        }];
      }
      const streamUrl = decode(v.hls_url || v.dash_url);
      return [{
        kind: v.is_gif ? 'gif' : 'video', url: streamUrl, stream: v.hls_url ? 'hls' : 'dash',
        assetId: (streamUrl.match(/redd\.it\/(\w+)/) || [])[1] || src.id,
        w: v.width || 0, h: v.height || 0, thumb, poster: thumb,
      }];
    }
    if (src.is_gallery && src.media_metadata) {
      const order = src.gallery_data?.items?.map(i => i.media_id) || Object.keys(src.media_metadata);
      const items = metadataMedia(src.media_metadata, order);
      if (items.length) return items;
    }
    const link = decode(src.url_overridden_by_dest || src.url || '');
    const vRedd = link.match(/^https:\/\/v\.redd\.it\/([a-z0-9]+)/i);
    if (vRedd) {
      const pk = packagedMp4(d.id) || (src !== d ? packagedMp4(src.id) : null);
      if (pk) return [{ kind: 'video', url: pk.url, assetId: vRedd[1], w: pk.w, h: pk.h, thumb, poster: thumb }];
      return [{ kind: 'video', url: `https://v.redd.it/${vRedd[1]}/HLSPlaylist.m3u8`, stream: 'hls', assetId: vRedd[1], w: 0, h: 0, thumb, poster: thumb }];
    }
    if (REDDIT_MEDIA_RX.test(link)) {
      const url = original(link);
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
    const imgur = imgurItem(link);
    if (imgur) return [imgur];
    if (src.media_metadata) {
      const items = metadataMedia(src.media_metadata);
      if (items.length) return items;
    }
    const inline = inlineMedia(src.selftext);
    if (inline.length) return inline;
    // Text/link posts with an image preview cached by Reddit (e.g. external image links, Imgur pages).
    if (src.preview?.images?.length && (src.is_self || src.post_hint === 'image' || src.preview.enabled !== false)) {
      const out = [];
      const seen = new Set();
      for (const img of src.preview.images) {
        const mp4 = img.variants?.mp4?.source;
        if (mp4?.url && /^https:\/\/[a-z0-9.-]*redd\.it\//i.test(decode(mp4.url))) {
          const u = decode(mp4.url), aid = reddItAssetId(u) || img.id || src.id;
          if (!seen.has(aid)) { seen.add(aid); out.push({ kind: 'gif', url: u, assetId: aid, w: mp4.width || 0, h: mp4.height || 0, thumb }); }
          continue;
        }
        const raw = decode(img.source?.url || '');
        if (!REDDIT_MEDIA_RX.test(raw)) continue;
        const url = original(raw);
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

  const fromData = new Set(); // posts/comments Reddit's JSON has delivered
  const commentCode = (d) => {
    const linkId = String(d.link_id || '').replace(/^t3_/, '');
    return linkId ? `c_${linkId}_${d.id}` : `c_${d.id}`;
  };
  const cap = window.SaveXCapture.register({
    platform: 'reddit',
    noFetchHook: true,
    requestRx: /reddit\.com\/.*\.json|\/by_id\/|\/api\/info/,
    textHint: '"kind"',

    // A post ({ kind: "t3" }) or a media-bearing comment ({ kind: "t1" }) in Reddit's JSON.
    postId(o) {
      if (o.kind === 't3' && o.data?.id && o.data.author && o.data.author !== '[deleted]') return o.data.id;
      if (o.kind === 't1' && o.data?.id && o.data.author && o.data.author !== '[deleted]'
        && (commentMediaOf(o.data).length || externalLinksIn(o.data.body).length)) return commentCode(o.data);
      return null;
    },

    normalize(o) {
      const d = o.data;
      if (o.kind === 't1') {
        const code = commentCode(d);
        const linkId = String(d.link_id || '').replace(/^t3_/, '');
        fromData.add(code);
        fromData.add('t1_' + d.id);
        const extLinks = externalLinksIn(d.body);
        return {
          code,
          keys: ['t1_' + d.id, d.id],
          url: `https://www.reddit.com${d.permalink || (linkId ? `/comments/${linkId}/_/${d.id}/` : `/api/info?id=t1_${d.id}`)}`,
          user: { username: d.author, pk: d.author_fullname || '', fullName: '', verified: false, pic: '' },
          caption: d.body || '',
          takenAt: (d.created_utc || 0) * 1000,
          likeCount: d.score ?? null,
          replyCount: null,
          repostCount: null,
          isReply: true,
          isQuote: false,
          sensitive: !!d.over_18,
          spoiler: false,
          overlayTitle: d.over_18 ? 'NSFW' : '',
          altText: '',
          community: d.subreddit_name_prefixed || (d.subreddit ? `r/${d.subreddit}` : ''),
          media: commentMediaOf(d),
          externalLinks: extLinks.length ? extLinks : undefined,
        };
      }
      const media = mediaOf(d);
      const src = d.crosspost_parent_list?.[0] || d;
      const extLinks = externalLinksIn(src.url_overridden_by_dest, src.url, src.selftext);
      // Only lock out DOM fallback when Reddit's JSON actually delivered media (a video or embedded
      // player missing from /by_id/ still falls back to reading the player off the page).
      if (media.length) fromData.add(d.id);
      return {
        code: d.id,
        url: `https://www.reddit.com${d.permalink || `/comments/${d.id}/`}`,
        user: { username: d.author, pk: d.author_fullname || '', fullName: '', verified: false, pic: '' },
        caption: [d.title, d.selftext].filter(Boolean).join('\n\n'),
        takenAt: (d.created_utc || 0) * 1000,
        likeCount: d.score ?? null,
        replyCount: d.num_comments ?? null,
        repostCount: d.num_crossposts ?? null,
        isReply: false,
        isQuote: !!d.crosspost_parent_list?.length,
        sensitive: !!d.over_18,
        spoiler: !!d.spoiler,
        overlayTitle: d.over_18 ? 'NSFW' : '',
        altText: '',
        community: d.subreddit_name_prefixed || '',
        media,
        externalLinks: extLinks.length ? extLinks : undefined,
      };
    },
  });

  // ---------- notice posts on the page and ask Reddit for their data ----------
  const asked = new Map(); // id -> when its data was asked for
  let timer = null;
  let apiBlockedUntil = 0; // circuit-breaker: after 401/403/429 on /by_id/, read DOM directly for 5 min
  const API_COOLDOWN_MS = 5 * 60e3;
  function idsOnPage() {
    const ids = [];
    for (const el of document.querySelectorAll('shreddit-post[id^="t3_"], [data-fullname^="t3_"]')) {
      const id = (el.id || el.getAttribute('data-fullname') || '').slice(3);
      if (/^[a-z0-9]+$/.test(id)) ids.push(id);
    }
    // A post's own page names its post in the address even before the post appears.
    const m = location.pathname.match(/\/comments\/([a-z0-9]+)/);
    if (m) ids.push(m[1]);
    return ids;
  }
  function ask() {
    timer = null;
    const blocked = Date.now() < apiBlockedUntil;
    if (!blocked) {
      const fresh = [...new Set(idsOnPage())].filter(id => !asked.has(id));
      for (let i = 0; i < fresh.length; i += 100) {
        const batch = fresh.slice(i, i + 100);
        batch.forEach(id => asked.set(id, Date.now()));
        fetch(`/by_id/${batch.map(id => 't3_' + id).join(',')}.json?raw_json=1`, { credentials: 'include' })
          .then(r => {
            if (r.ok) return r.text().then(t => cap.ingest(t, 'fetch'));
            batch.forEach(id => asked.set(id, 0));
            if (r.status === 401 || r.status === 403 || r.status === 429) {
              apiBlockedUntil = Date.now() + API_COOLDOWN_MS;
              readPage(true);
            }
          })
          .catch(() => batch.forEach(id => asked.set(id, 0)))
          .finally(later);
      }
    }
    readPage(blocked);
    readComments();
  }
  const later = () => { if (!timer) timer = setTimeout(ask, 600); };
  new MutationObserver(later).observe(document, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', later);
  later();
  setInterval(later, 2000); // posts whose data hasn't come in time are read off the page

  // ---------- when the data doesn't come: read the post off the page ----------
  // Reddit's JSON can be refused (rate limits, bot checks, logged-out limits). The post element
  // itself names the author, title and link, and shows its photos; a video with sound is there
  // too when Reddit's player has one.
  const WAIT = 3000;
  const lastRead = new Map(); // id -> what the post showed when last read
  function readPage(immediate = false) {
    for (const el of document.querySelectorAll('shreddit-post[id^="t3_"]')) {
      const id = el.id.slice(3);
      if (fromData.has(id)) continue;
      if (!immediate && (!asked.has(id) || Date.now() - asked.get(id) < WAIT)) continue;
      const media = domMedia(el, id);
      const extLinks = externalLinksIn(
        el.getAttribute('content-href'),
        ...[...el.querySelectorAll('a[href]')].filter(a => !a.closest('shreddit-comment')).map(a => a.getAttribute('href')),
      );
      const sig = media.map(m => m.url).join('|') + '#' + extLinks.join('|');
      if ((!media.length && !extLinks.length) || lastRead.get(id) === sig) continue;
      lastRead.set(id, sig);
      const a = (k) => el.getAttribute(k) || '';
      const permalink = a('permalink');
      cap.send(id, {
        code: id,
        url: `https://www.reddit.com${permalink || `/comments/${id}/`}`,
        user: { username: a('author'), pk: a('author-id'), fullName: '', verified: false, pic: '' },
        caption: a('post-title'),
        takenAt: Date.parse(a('created-timestamp')) || 0,
        likeCount: a('score') ? Number(a('score')) : null,
        replyCount: a('comment-count') ? Number(a('comment-count')) : null,
        repostCount: null,
        isReply: false,
        isQuote: false,
        sensitive: el.hasAttribute('nsfw'),
        spoiler: el.hasAttribute('spoiler'),
        overlayTitle: el.hasAttribute('nsfw') ? 'NSFW' : '',
        altText: '',
        community: a('subreddit-prefixed-name'),
        media,
        externalLinks: extLinks.length ? extLinks : undefined,
      });
    }
  }
  const isMedia = (u) => REDDIT_MEDIA_RX.test(u || '');
  const srcOf = (img) => [img.getAttribute('src'), img.getAttribute('data-lazy-src'), img.currentSrc,
    (img.getAttribute('srcset') || '').split(',').pop()?.trim().split(' ')[0]].find(isMedia) || null;
  const SKIP_MEDIA_RX = /\/(?:avatars?|community_icon|snoovatar|emoji|flair|award|icon)/i;
  function domMedia(el, id) {
    const type = el.getAttribute('post-type') || '';
    const rawHref = decode(el.getAttribute('content-href') || '');
    const href = rawHref.split('?')[0];
    const out = [];
    const seenAssets = new Map(); // assetId -> index in out
    const isResized = (u) => /[?&]width=/i.test(u || '');
    const add = (m) => {
      if (!m?.assetId) return;
      if (!seenAssets.has(m.assetId)) { seenAssets.set(m.assetId, out.length); out.push(m); return; }
      // Prefer a non-resized media.redd.it original (e.g. ?v=M) over a width-capped preview.
      const idx = seenAssets.get(m.assetId);
      if (isResized(out[idx].url) && !isResized(m.url)) out[idx] = { ...out[idx], ...m };
    };
    // A video: packaged MP4 (sound included) first, then player HLS/DASH/MP4 stream or v.redd.it link.
    const pk = packagedMp4(id);
    const player = el.querySelector('shreddit-player-2, shreddit-player') || findInPost(el, 'shreddit-player-2, shreddit-player');
    const poster = player?.getAttribute('poster') || null;
    if (pk) {
      return [{ kind: 'video', url: pk.url, assetId: reddItAssetId(pk.url) || id, w: pk.w, h: pk.h, thumb: poster, poster }];
    }
    const pSrc = decode(player?.getAttribute('src') || findInPost(el, 'video[src], video source[src]')?.getAttribute('src') || '');
    if (pSrc && /^https:\/\/[a-z0-9.-]*redd\.it\//i.test(pSrc)) {
      const stream = /\.m3u8(?:$|\?)/i.test(pSrc) ? 'hls' : /\.mpd(?:$|\?)/i.test(pSrc) ? 'dash' : undefined;
      const vid = reddItAssetId(pSrc) || id;
      return [{
        kind: 'video', url: pSrc, stream, assetId: vid, w: 0, h: 0, thumb: poster, poster,
        audioUrl: !stream && /\/(?:DASH|CMAF)_/i.test(pSrc) ? audioTrackFor(pSrc) : undefined,
      }];
    }
    const vReddHref = href.match(/^https:\/\/v\.redd\.it\/([a-z0-9]+)/i);
    if (vReddHref) {
      return [{ kind: 'video', url: `https://v.redd.it/${vReddHref[1]}/HLSPlaylist.m3u8`, stream: 'hls', assetId: vReddHref[1], w: 0, h: 0, thumb: poster, poster }];
    }
    if (type === 'video') return [];
    if (/^https:\/\/(?:i\.redd\.it\/[a-z0-9_-]+\.\w+|media\.redd\.it\/v\d+\/[^?]+\.\w+)$/i.test(href) && type !== 'gallery') {
      // Keep media.redd.it's query string (?v=M is required; stripping it returns HTTP 400).
      const url = /^https:\/\/media\.redd\.it\//i.test(rawHref) ? rawHref : href;
      const isVid = /\.(?:mp4|webm|m3u8)(?:$|\?)/i.test(url);
      const kind = isVid ? 'video' : /\.gif(?:$|\?)/i.test(url) ? 'gif' : 'image';
      const stream = /\.m3u8(?:$|\?)/i.test(url) ? 'hls' : undefined;
      const img = [...el.querySelectorAll('img')].find(i => srcOf(i));
      add({ kind, url, stream, assetId: reddItAssetId(url), w: img?.naturalWidth || 0, h: img?.naturalHeight || 0, thumb: (img && srcOf(img)) || (isVid ? null : url) });
      return out;
    }
    // Photos, galleries, and inline images inside long text posts (including open shadow roots),
    // skipping avatars, community icons, and nested comments.
    const POST_CHROME = '[slot="credit-bar"], [slot="authorName"], shreddit-comment, faceplate-hovercard';
    const scanNode = (root, depth = 0) => {
      if (!root || depth > 5) return;
      for (const img of root.querySelectorAll('img')) {
        if (img.closest && img.closest(POST_CHROME)) continue;
        const src = srcOf(img);
        if (src) {
          if (SKIP_MEDIA_RX.test(src)) continue;
          const url = original(src);
          const assetId = reddItAssetId(url) || reddItAssetId(src);
          if (assetId) add({ kind: /\.gif(?:$|\?)/i.test(url) ? 'gif' : 'image', url, fallbackUrl: src !== url ? src : undefined, assetId, w: img.naturalWidth || 0, h: img.naturalHeight || 0, thumb: src });
        } else {
          const imgur = imgurItem(img.getAttribute('src') || img.currentSrc || '');
          if (imgur) add({ ...imgur, w: img.naturalWidth || 0, h: img.naturalHeight || 0 });
        }
      }
      for (const a of root.querySelectorAll('a[href]')) {
        if (a.closest && a.closest(POST_CHROME)) continue;
        const href = a.getAttribute('href') || '';
        if (isMedia(href) && !SKIP_MEDIA_RX.test(href)) {
          const url = original(href);
          const assetId = reddItAssetId(url) || reddItAssetId(href);
          if (assetId) add({ kind: /\.gif(?:$|\?)/i.test(url) ? 'gif' : 'image', url, fallbackUrl: href !== url ? href : undefined, assetId, w: 0, h: 0, thumb: href });
        } else {
          const imgur = imgurItem(href);
          if (imgur) add(imgur);
        }
      }
      for (const child of root.querySelectorAll('*')) {
        if (child.shadowRoot && (!child.closest || !child.closest(POST_CHROME))) scanNode(child.shadowRoot, depth + 1);
      }
    };
    const areas = [...el.querySelectorAll('[slot="post-media-container"], gallery-carousel, [slot="text-body"], shreddit-post-text-body, [id$="-post-rtjson-content"]')];
    if (areas.length) {
      for (const area of areas) scanNode(area);
    }
    if (!out.length) scanNode(el);
    return out;
  }

  // ---------- comments with images on the page (Shreddit + Old Reddit) ----------
  const COMMENT_SEL = 'shreddit-comment[thingid^="t1_"], shreddit-profile-comment, .comment[data-fullname^="t1_"]';
  const CHROME_SEL = '[slot="commentAvatar"], [slot="commentMeta"], [slot="actionRow"], shreddit-comment-action-row, faceplate-hovercard, .tagline, .buttons';
  const lastCommentRead = new Map();

  function walkCommentDom(root, el, visit, depth = 0) {
    if (!root || depth > 5) return;
    for (const node of root.querySelectorAll('img, video, source, a[href]')) {
      if (node.closest && (node.closest(COMMENT_SEL) !== el || node.closest(CHROME_SEL))) continue;
      visit(node);
    }
    for (const child of root.querySelectorAll('*')) {
      if (child.shadowRoot && (!child.closest || (child.closest(COMMENT_SEL) === el && !child.closest(CHROME_SEL)))) {
        walkCommentDom(child.shadowRoot, el, visit, depth + 1);
      }
    }
  }

  function commentDomMedia(el) {
    const out = [];
    const seenAssets = new Set();
    const add = (m) => { if (m?.assetId && !seenAssets.has(m.assetId)) { seenAssets.add(m.assetId); out.push(m); } };
    const addReddIt = (raw, w = 0, h = 0) => {
      if (!raw || SKIP_MEDIA_RX.test(raw)) return;
      const url = original(raw);
      const assetId = reddItAssetId(url) || reddItAssetId(raw);
      if (!assetId) return;
      const isVid = /\.mp4(?:$|\?)/i.test(url);
      const kind = isVid ? 'video' : /\.gif(?:$|\?)/i.test(url) ? 'gif' : 'image';
      add({ kind, url, fallbackUrl: raw !== url ? raw : undefined, assetId, w, h, thumb: isVid ? null : raw });
    };
    walkCommentDom(el, el, (node) => {
      const tag = node.tagName;
      if (tag === 'IMG') {
        const src = srcOf(node);
        if (src) return addReddIt(src, node.naturalWidth || 0, node.naturalHeight || 0);
        const raw = node.getAttribute('src') || node.currentSrc || '';
        const imgur = imgurItem(raw);
        if (imgur) add({ ...imgur, w: node.naturalWidth || 0, h: node.naturalHeight || 0 });
      } else if (tag === 'VIDEO' || tag === 'SOURCE') {
        const src = node.getAttribute('src') || node.currentSrc || '';
        if (isMedia(src)) addReddIt(src);
        else { const imgur = imgurItem(src); if (imgur) add(imgur); }
      } else if (tag === 'A') {
        const href = node.getAttribute('href') || '';
        if (isMedia(href)) addReddIt(href);
        else { const imgur = imgurItem(href); if (imgur) add(imgur); }
      }
    });
    return out;
  }

  function commentPermalinkOf(el) {
    const direct = el.getAttribute('permalink') || el.getAttribute('href') || '';
    if (/\/comments\/[a-z0-9]+/i.test(direct)) return direct;
    for (const a of el.querySelectorAll('a[href*="/comments/"]')) {
      if (a.closest(COMMENT_SEL) !== el) continue;
      const href = a.getAttribute('href') || '';
      if (/\/comments\/[a-z0-9]+\/[^/]+\/[a-z0-9]+/i.test(href)) return href;
    }
    return '';
  }

  function commentIdFrom(el) {
    const t = el.getAttribute('thingid') || el.getAttribute('data-fullname') || el.getAttribute('comment-id') || '';
    if (/^t1_[a-z0-9]+$/i.test(t)) return t.slice(3);
    const link = commentPermalinkOf(el);
    const m = link.match(/\/comments\/[a-z0-9]+\/[^/]+\/([a-z0-9]+)/i);
    return m ? m[1] : null;
  }

  function readComments() {
    const pageLinkId = (location.pathname.match(/\/comments\/([a-z0-9]+)/i) || [])[1] || '';
    const profileUser = (location.pathname.match(/^\/(?:user|u)\/([A-Za-z0-9_-]{3,20})/i) || [])[1] || '';
    for (const el of document.querySelectorAll(COMMENT_SEL)) {
      const id = commentIdFrom(el);
      if (!id || fromData.has('t1_' + id)) continue;
      const media = commentDomMedia(el);
      const extLinks = externalLinksIn(
        ...[...el.querySelectorAll('a[href]')].filter(a => a.closest(COMMENT_SEL) === el && !a.closest(CHROME_SEL)).map(a => a.getAttribute('href')),
      );
      if (!media.length && !extLinks.length) continue;
      const sig = media.map(m => m.url).join('|') + '#' + extLinks.join('|');
      if (lastCommentRead.get(id) === sig) continue;
      lastCommentRead.set(id, sig);
      const permalink = commentPermalinkOf(el) || (pageLinkId ? `/comments/${pageLinkId}/_/${id}/` : '');
      const linkId = (permalink.match(/\/comments\/([a-z0-9]+)/i) || [])[1] || pageLinkId;
      const code = linkId ? `c_${linkId}_${id}` : `c_${id}`;
      if (fromData.has(code)) continue;
      const author = el.getAttribute('author') || el.getAttribute('data-author') || profileUser || 'unknown';
      const bodyEl = el.querySelector('[slot="comment"], [slot="comment-body"], .entry .usertext-body .md, .md');
      const caption = (bodyEl?.innerText || '').trim().slice(0, 1000);
      const ts = el.getAttribute('created-timestamp') || el.querySelector('time[datetime]')?.getAttribute('datetime') || '';
      const subMatch = permalink.match(/\/(r\/[^/]+)\//i);
      cap.send(code, {
        code,
        keys: ['t1_' + id, id],
        url: permalink.startsWith('http') ? permalink : `https://www.reddit.com${permalink || `/api/info?id=t1_${id}`}`,
        user: { username: author, pk: el.getAttribute('author-id') || '', fullName: '', verified: false, pic: '' },
        caption,
        takenAt: Date.parse(ts) || 0,
        likeCount: el.getAttribute('score') ? Number(el.getAttribute('score')) : null,
        replyCount: null,
        repostCount: null,
        isReply: true,
        isQuote: false,
        sensitive: !!document.querySelector('shreddit-post[nsfw]'),
        spoiler: false,
        overlayTitle: '',
        altText: '',
        community: subMatch ? subMatch[1] : '',
        media,
        externalLinks: extLinks.length ? extLinks : undefined,
      });
    }
  }
})();
