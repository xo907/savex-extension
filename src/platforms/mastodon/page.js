// Mastodon / Fediverse adapter, page decoration side (isolated world).
(() => {
  const POST_RX = /^\/@[^/]+\/(\d{6,})/;

  globalThis.SaveXPage = {
    platform: 'mastodon',
    postSelector: 'article[data-id], .status__wrapper, .detailed-status__wrapper',
    isNested: (el) => !!el.parentElement?.closest('article[data-id], .status__wrapper'),
    keyOf(el) {
      const did = el.getAttribute('data-id') || el.closest('[data-id]')?.getAttribute('data-id');
      if (did && /^\d{6,}$/.test(did)) return did;
      for (const a of el.querySelectorAll('a[href*="/@"]')) {
        const m = (a.getAttribute('href') || '').match(POST_RX);
        if (m) return m[1];
      }
      return (location.pathname.match(POST_RX) || [])[1] || null;
    },
    saveInRow(el) {
      const bar = el.querySelector('.status__action-bar, .detailed-status__action-bar');
      if (!bar) return null;
      return bar.lastElementChild || null;
    },
    rowButtonClass: 'status__action-bar-button icon-button ts-icononly',
    rowButtonStyle: 'height: 28px; width: 28px;',
    clearTopRight: true,
    profileOf(loc) {
      const m = loc.pathname.match(/^\/@([A-Za-z0-9_.-]+(?:@[A-Za-z0-9.-]+)?)(?:\/(?:with_replies|media))?\/?$/);
      return m ? m[1] : null;
    },
    profileAnchor: () => document.querySelector('.account__header__tabs__name h1, main h1, h1') || null,
    postFromUrl: (loc) => (loc.pathname.match(POST_RX) || [])[1] || null,
  };
})();
