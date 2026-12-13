// Pixiv adapter, page decoration side (isolated world).
(() => {
  const ART_RX = /\/artworks\/(\d{5,})/;

  globalThis.SaveXPage = {
    platform: 'pixiv',
    postSelector: 'figure, li:has(a[href*="/artworks/"]), div[data-ga4-label="thumbnail"]',
    isNested: (el) => !!el.parentElement?.closest('figure, li:has(a[href*="/artworks/"])'),
    keyOf(el) {
      for (const a of el.querySelectorAll('a[href*="/artworks/"]')) {
        const m = (a.getAttribute('href') || '').match(ART_RX);
        if (m) return m[1];
      }
      return (location.pathname.match(ART_RX) || [])[1] || null;
    },
    clearTopRight: true,
    profileOf(loc) {
      const m = loc.pathname.match(/\/users\/(\d+)/);
      return m ? m[1] : null;
    },
    profileAnchor: () => document.querySelector('h1') || null,
    postFromUrl: (loc) => (loc.pathname.match(ART_RX) || [])[1] || null,
  };
})();
