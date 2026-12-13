// Reddit adapter, page side (MAIN world). Runs after src/capture/core.js; also used unchanged by
// the Android app's WebView.
//
// Reddit's pages are finished HTML, so this adapter notices the posts on the page (their "t3_…"
// ids) and asks Reddit's own JSON API for them, in batches (/by_id/t3_a,t3_b.json). The core reads
// those responses like any other data the page loads.
(() => {
  const decode = (s) => String(s || '').replace(/&amp;/g, '&'); // older responses escape URLs

  // i.redd.it / preview.redd.it address -> the original file on i.redd.it.
  function original(url, mime) {
    const u = decode(url);
    const m = u.match(/^https:\/\/(?:preview|i)\.redd\.it\/(?:[^/?]*-)?([a-z0-9]+)\.(\w+)/i);
    if (!m) return u;
    const ext = (mime || '').split('/')[1]?.replace('jpeg', 'jpg') || m[2];
    return `https://i.redd.it/${m[1]}.${ext}`;
  }

  // A video with sound in one file, if the page offers one (Reddit's own player has it).
  function packagedMp4(id) {
    const el = document.querySelector(`shreddit-post[id="t3_${id}"] [packaged-media-json], [post-id="t3_${id}"][packaged-media-json]`);
    if (!el) return null;
    try {
      const perms = JSON.parse(el.getAttribute('packaged-media-json'))?.playbackMp4s?.permutations || [];
      const best = perms.map(p => p.source).filter(s => s?.url)
        .sort((a, b) => (b.dimensions?.width || 0) * (b.dimensions?.height || 0) - (a.dimensions?.width || 0) * (a.dimensions?.height || 0))[0];
      return best ? { url: best.url, w: best.dimensions?.width || 0, h: best.dimensions?.height || 0 } : null;
    } catch { return null; }
  }

  function mediaOf(d) {
    const src = d.crosspost_parent_list?.[0] || d; // a crosspost shows the original's media
    const thumb = decode(src.preview?.images?.[0]?.resolutions?.slice(-1)[0]?.url || src.thumbnail || '') || null;
    const v = src.secure_media?.reddit_video || src.media?.reddit_video || src.preview?.reddit_video_preview;
    if (v?.fallback_url) {
      const pk = packagedMp4(d.id) || (src !== d ? packagedMp4(src.id) : null);
      const url = pk?.url || decode(v.fallback_url);
      const base = decode(v.fallback_url).split('?')[0].replace(/\/[^/]+$/, '');
      return [{
        kind: v.is_gif ? 'gif' : 'video', url, assetId: (base.match(/redd\.it\/(\w+)/) || [])[1] || src.id,
        w: pk?.w || v.width || 0, h: pk?.h || v.height || 0, thumb, poster: thumb,
        // Reddit's standard video file has no sound; SaveX adds this track to it (extension and app).
        audioUrl: !pk && v.has_audio !== false && !v.is_gif ? `${base}/DASH_AUDIO_128.mp4` : undefined,
      }];
    }
    if (src.is_gallery && src.media_metadata) {
      const order = src.gallery_data?.items?.map(i => i.media_id) || Object.keys(src.media_metadata);
      return order.map((mid) => {
        const m = src.media_metadata[mid];
        if (!m || m.status !== 'valid' || !m.s) return null;
        const w = m.s.x || 0, h = m.s.y || 0;
        if (m.e === 'AnimatedImage' && (m.s.mp4 || m.s.gif)) {
          return { kind: 'gif', url: decode(m.s.mp4 || m.s.gif), assetId: mid, w, h, thumb: decode(m.p?.slice(-1)[0]?.u || '') || null };
        }
        const url = original(m.s.u || `https://i.redd.it/${mid}.jpg`, m.m);
        return { kind: 'image', url, assetId: mid, w, h, thumb: decode(m.p?.slice(-1)[0]?.u || m.s.u || '') || url };
      }).filter(Boolean);
    }
    const link = decode(src.url_overridden_by_dest || src.url || '');
    if (/^https:\/\/i\.redd\.it\//.test(link)) {
      const s = src.preview?.images?.[0]?.source;
      const gif = /\.gif$/i.test(link) && src.preview?.images?.[0]?.variants?.mp4?.source?.url;
      if (gif) return [{ kind: 'gif', url: decode(gif), assetId: (link.match(/i\.redd\.it\/(\w+)/) || [])[1], w: s?.width || 0, h: s?.height || 0, thumb }];
      return [{ kind: 'image', url: link, assetId: (link.match(/i\.redd\.it\/(\w+)/) || [])[1], w: s?.width || 0, h: s?.height || 0, thumb: thumb || link }];
    }
    return [];
  }

  const fromData = new Set(); // posts Reddit's JSON has delivered
  const cap = window.SaveXCapture.register({
    platform: 'reddit',
    requestRx: /reddit\.com\/.*\.json|\/by_id\/|\/api\/info/,
    textHint: '"t3"',

    // A post in Reddit's JSON: { kind: "t3", data: { id, author, … } }.
    postId: (o) => (o.kind === 't3' && o.data?.id && o.data.author && o.data.author !== '[deleted]') ? o.data.id : null,

    normalize(o) {
      const d = o.data;
      fromData.add(d.id);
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
        media: mediaOf(d),
      };
    },
  });

  // ---------- notice posts on the page and ask Reddit for their data ----------
  const asked = new Map(); // id -> when its data was asked for
  let timer = null;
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
    const fresh = [...new Set(idsOnPage())].filter(id => !asked.has(id));
    for (let i = 0; i < fresh.length; i += 100) {
      const batch = fresh.slice(i, i + 100);
      batch.forEach(id => asked.set(id, Date.now()));
      fetch(`/by_id/${batch.map(id => 't3_' + id).join(',')}.json?raw_json=1`, { credentials: 'include' })
        .then(r => { if (!r.ok) batch.forEach(id => asked.set(id, 0)); }) // turned away: read the page now
        .catch(() => batch.forEach(id => asked.set(id, 0)))
        .finally(later);
    }
    readPage();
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
  function readPage() {
    for (const el of document.querySelectorAll('shreddit-post[id^="t3_"]')) {
      const id = el.id.slice(3);
      if (fromData.has(id) || !asked.has(id) || Date.now() - asked.get(id) < WAIT) continue;
      const media = domMedia(el, id);
      const sig = media.map(m => m.url).join('|');
      if (!media.length || lastRead.get(id) === sig) continue;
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
      });
    }
  }
  const isMedia = (u) => /^https:\/\/(?:i|preview|external-preview)\.redd\.it\//.test(u || '');
  const srcOf = (img) => [img.getAttribute('src'), img.getAttribute('data-lazy-src'), img.currentSrc,
    (img.getAttribute('srcset') || '').split(',').pop()?.trim().split(' ')[0]].find(isMedia) || null;
  function domMedia(el, id) {
    const type = el.getAttribute('post-type') || '';
    const href = (el.getAttribute('content-href') || '').split('?')[0];
    const out = [];
    const seenAssets = new Set();
    const add = (m) => { if (m.assetId && !seenAssets.has(m.assetId)) { seenAssets.add(m.assetId); out.push(m); } };
    // A video: only when the player offers one file with sound in it.
    const pk = packagedMp4(id);
    if (pk) {
      const poster = el.querySelector('shreddit-player-2[poster], shreddit-player[poster]')?.getAttribute('poster') || null;
      return [{ kind: 'video', url: pk.url, assetId: (pk.url.match(/v\.redd\.it\/(\w+)/) || [])[1] || id, w: pk.w, h: pk.h, thumb: poster, poster }];
    }
    if (type === 'video') return []; // left to the JSON, which has the separate sound track
    if (/^https:\/\/i\.redd\.it\/\w+\.\w+$/.test(href) && type !== 'gallery') {
      const kind = /\.gif$/i.test(href) ? 'gif' : 'image';
      const img = [...el.querySelectorAll('img')].find(i => srcOf(i));
      add({ kind, url: href, assetId: (href.match(/i\.redd\.it\/(\w+)/) || [])[1], w: 0, h: 0, thumb: (img && srcOf(img)) || href });
      return out;
    }
    // Photos and galleries: every Reddit-hosted picture in the post's media area (not avatars or
    // community icons, which live elsewhere).
    const area = el.querySelector('[slot="post-media-container"], gallery-carousel') || el;
    for (const img of area.querySelectorAll('img')) {
      const src = srcOf(img);
      if (!src || /\/(?:avatars?|community_icon|snoovatar)/i.test(src)) continue;
      const url = original(src);
      const assetId = (url.match(/i\.redd\.it\/(\w+)/) || [])[1];
      if (!assetId) continue;
      add({ kind: /\.gif$/i.test(url) ? 'gif' : 'image', url, assetId, w: 0, h: 0, thumb: src });
    }
    return out;
  }
})();
