// ArtStation adapter, page decoration side (isolated world).
(() => {
  const ART_RX = /\/artwork\/([A-Za-z0-9]+)/;
  const RESERVED = new Set(['artwork', 'blogs', 'challenges', 'channels', 'community', 'jobs', 'learning', 'marketplace', 'prints', 'search', 'studios', 'users', 'myartstation', 'projects']);

  globalThis.SaveXPage = {
    platform: 'artstation',
    postSelector: 'projects-list-item, .gallery-grid-item, a.project-image, .artwork-page',
    isNested: (el) => !!el.parentElement?.closest('projects-list-item, .gallery-grid-item'),
    keyOf(el) {
      const href = el.getAttribute('href') || el.querySelector('a[href*="/artwork/"]')?.getAttribute('href') || '';
      const m = href.match(ART_RX);
      return m ? m[1] : (location.pathname.match(ART_RX) || [])[1] || null;
    },
    clearTopRight: true,
    profileOf(loc) {
      const segs = loc.pathname.split('/').filter(Boolean);
      if (!segs.length || RESERVED.has(segs[0].toLowerCase())) return null;
      return segs[0];
    },
    profileAnchor: () => document.querySelector('h1.artist-name, main h1, h1') || null,
    postFromUrl: (loc) => (loc.pathname.match(ART_RX) || [])[1] || null,
  };
})();
