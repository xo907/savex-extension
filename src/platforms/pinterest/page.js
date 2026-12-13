// Pinterest adapter, page decoration side (isolated world).
(() => {
  const PIN_RX = /\/pin\/(\d{6,})/;
  const RESERVED = new Set(['pin', 'ideas', 'today', 'search', 'settings', 'business', 'login', 'logout', 'create', 'pin-creation-tool', 'messages', 'notifications', '_']);

  globalThis.SaveXPage = {
    platform: 'pinterest',
    postSelector: '[data-test-id="pin"], [data-test-id="pinWrapper"], [data-test-id="closeup-container"]',
    isNested: (el) => !!el.parentElement?.closest('[data-test-id="pin"], [data-test-id="pinWrapper"]'),
    keyOf(el) {
      const pid = el.getAttribute('data-test-pin-id') || el.querySelector('[data-test-pin-id]')?.getAttribute('data-test-pin-id');
      if (pid && /^\d{6,}$/.test(pid)) return pid;
      for (const a of el.querySelectorAll('a[href*="/pin/"]')) {
        const m = (a.getAttribute('href') || '').match(PIN_RX);
        if (m) return m[1];
      }
      return (location.pathname.match(PIN_RX) || [])[1] || null;
    },
    clearTopRight: true,
    profileOf(loc) {
      const segs = loc.pathname.split('/').filter(Boolean);
      if (!segs.length || RESERVED.has(segs[0].toLowerCase())) return null;
      // Support both user profiles (/user/) and specific boards (/user/board-slug/)
      if (segs.length >= 2 && !['pins', '_saved', '_created', 'followers', 'following'].includes(segs[1].toLowerCase())) {
        return `${segs[0]}/${segs[1]}`;
      }
      return segs[0];
    },
    profileAnchor: () => document.querySelector('[data-test-id="profile-name"] h1, main h1, h1') || null,
    postFromUrl: (loc) => (loc.pathname.match(PIN_RX) || [])[1] || null,
  };
})();
