// Tumblr adapter, page decoration side (isolated world).
(() => {
  const POST_RX = /^\/([A-Za-z0-9-]+)\/(\d{8,})/;
  const RESERVED = new Set(['dashboard', 'explore', 'search', 'tagged', 'inbox', 'settings', 'likes', 'following', 'activity', 'communities', 'login', 'register', 'new', 'blog']);

  globalThis.SaveXPage = {
    platform: 'tumblr',
    postSelector: 'article[data-id], div[data-id]:has(header)',
    isNested: (el) => !!el.parentElement?.closest('article[data-id]'),
    keyOf(el) {
      const did = el.getAttribute('data-id');
      if (did && /^\d{8,}$/.test(did)) return did;
      for (const a of el.querySelectorAll('a[href]')) {
        const m = (a.getAttribute('href') || '').match(/\/(\d{8,})(?:\/|$|[?#])/);
        if (m) return m[1];
      }
      return null;
    },
    clearTopRight: true,
    profileOf(loc) {
      const segs = loc.pathname.split('/').filter(Boolean);
      if (!segs.length) return null;
      if (segs[0].toLowerCase() === 'blog' && segs[1]) return segs[1].replace(/^view\//, '');
      if (RESERVED.has(segs[0].toLowerCase())) return null;
      return segs[0];
    },
    profileAnchor: () => document.querySelector('h1') || null,
    postFromUrl: (loc) => (loc.pathname.match(POST_RX) || [])[2] || null,
  };
})();
