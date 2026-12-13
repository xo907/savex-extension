// Pixiv adapter, page side (MAIN world). Runs after src/capture/core.js.
//
// Captures Pixiv's /ajax/illust/<id>, /ajax/illust/<id>/pages (multi-page manga/illustrations!),
// and /ajax/user/<id>/profile/all responses. Image requests require Referer: https://www.pixiv.net/
// (automatically enforced by mediaHeaderRules in src/background.js via registry.js).
(() => {
  const pagesById = new Map(); // illustId -> [originalUrl, ...]
  const metaById = new Map();  // illustId -> normalized post

  const origFromMaster = (u) => {
    if (!u || !/i\.pximg\.net/i.test(u)) return u;
    return u;
  };

  function buildPagesMedia(id, urls, w, h, thumb, u) {
    return urls.map((url, idx) => ({
      kind: /\.gif(?:$|\?)/i.test(url) ? 'gif' : 'image',
      url,
      assetId: `${id}_p${idx}`,
      w: idx === 0 ? (w || 0) : 0,
      h: idx === 0 ? (h || 0) : 0,
      thumb: idx === 0 ? (thumb || url) : url,
    }));
  }

  function mediaFromIllust(o, u) {
    const id = String(o.illustId || o.id);
    const knownPages = pagesById.get(id);
    if (knownPages?.length) return buildPagesMedia(id, knownPages, o.width, o.height, o.urls?.small || o.url, u);

    const orig = o.urls?.original || o.urls?.regular || o.url;
    if (!orig) return [];
    const pageCount = Number(o.pageCount) || 1;
    if (pageCount > 1 && /_p0\.(\w+)$/i.test(orig)) {
      // Pixiv multi-page works follow _p0, _p1, ..., _p{n-1} when pages endpoint hasn't fired yet
      const urls = Array.from({ length: Math.min(pageCount, 200) }, (_, i) => orig.replace(/_p0(\.\w+)$/i, `_p${i}$1`));
      return buildPagesMedia(id, urls, o.width, o.height, o.urls?.small || orig, u);
    }
    return [{
      kind: /\.gif(?:$|\?)/i.test(orig) ? 'gif' : 'image',
      url: origFromMaster(orig),
      assetId: `${id}_p0`,
      w: o.width || 0,
      h: o.height || 0,
      thumb: o.urls?.small || o.urls?.thumb || orig,
    }];
  }

  const cap = window.SaveXCapture.register({
    platform: 'pixiv',
    requestRx: /pixiv\.net\/ajax\//,
    textHint: 'pximg.net',

    postId(o) {
      if (!o || typeof o !== 'object') return null;
      const id = o.illustId || (o.illustType != null ? o.id : null);
      if (!id || !/^\d{5,}$/.test(String(id))) return null;
      if (!o.urls?.original && !o.urls?.regular && !o.url) return null;
      return String(id);
    },

    normalize(o, u) {
      const id = String(o.illustId || o.id);
      const user = o.userName || o.userAccount || `user_${o.userId || 'pixiv'}`;
      const tags = (o.tags?.tags || o.tags || []).map(t => typeof t === 'string' ? t : t?.tag).filter(Boolean);
      const sensitive = Number(o.xRestrict) > 0 || tags.some(t => /^r-?18/i.test(t));
      const post = {
        code: id,
        url: `https://www.pixiv.net/artworks/${id}`,
        user: {
          username: String(o.userId || user),
          pk: String(o.userId || ''),
          fullName: user,
          verified: false,
          pic: o.profileImageUrl || '',
        },
        caption: [o.illustTitle || o.title || '', o.description ? String(o.description).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''].filter(Boolean).join('\n\n'),
        takenAt: Date.parse(o.createDate || o.uploadDate || '') || 0,
        likeCount: o.likeCount ?? o.bookmarkCount ?? null,
        replyCount: o.commentCount ?? null,
        repostCount: null,
        isReply: false,
        isQuote: false,
        sensitive,
        spoiler: false,
        overlayTitle: sensitive ? 'R-18' : '',
        altText: o.alt || o.illustTitle || o.title || '',
        community: tags.slice(0, 6).map(t => '#' + t).join(' '),
        media: mediaFromIllust(o, u),
      };
      metaById.set(id, post);
      return post;
    },
  });

  // On artwork pages, fetch /ajax/illust/<id> and /ajax/illust/<id>/pages once so multi-page works
  // always get exact per-page extensions (.png vs .jpg) immediately.
  const fetched = new Set();
  function checkArtworkPage() {
    const m = location.pathname.match(/\/artworks\/(\d{5,})/);
    if (!m || fetched.has(m[1])) return;
    const id = m[1];
    fetched.add(id);
    fetch(`/ajax/illust/${id}/pages`, { credentials: 'include' })
      .then(r => r.ok ? r.json() : null)
      .then(j => {
        const list = (j?.body || []).map(p => p?.urls?.original).filter(Boolean);
        if (!list.length) return;
        pagesById.set(id, list);
        const existing = metaById.get(id);
        if (existing) {
          existing.media = list.map((url, idx) => ({
            kind: /\.gif(?:$|\?)/i.test(url) ? 'gif' : 'image',
            url, assetId: `${id}_p${idx}`, w: 0, h: 0, thumb: existing.media?.[0]?.thumb || url,
          }));
          cap.send(id, existing);
        }
      }).catch(() => {});
    fetch(`/ajax/illust/${id}`, { credentials: 'include' }).catch(() => {});
  }
  setInterval(checkArtworkPage, 1500);
  checkArtworkPage();
})();
