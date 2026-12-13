// Bluesky adapter, page decoration side (isolated world). Tells the shared content script where
// posts are in the page, which post each one is, and where the Save button goes.
(() => {
  const POST_RX = /^\/profile\/([^/]+)\/post\/([A-Za-z0-9]+)/;
  const ITEM_SEL = '[data-testid^="feedItem-by-"], [data-testid^="postThreadItem-by-"]';

  function keyOf(el) {
    let first = null;
    for (const a of el.querySelectorAll('a[href*="/post/"]')) {
      if (a.closest(ITEM_SEL) !== el) continue;
      const m = (a.getAttribute('href') || '').match(POST_RX);
      if (!m) continue;
      if (a.getAttribute('aria-label') || a.querySelector('time')) return m[2];
      first = first || m[2];
    }
    return first || (location.pathname.match(POST_RX) || [])[2] || null;
  }

  // Place Save at the end of the reply / repost / like / share action row.
  function afterShare(el) {
    const mark = el.querySelector('[data-testid="postShareBtn"], [data-testid="postDropdownBtn"], [data-testid="likeBtn"]');
    if (!mark || mark.closest(ITEM_SEL) !== el) return null;
    for (let row = mark.parentElement; row && row !== el; row = row.parentElement) {
      if (row.querySelector('[data-testid="likeBtn"]') && row.querySelector('[data-testid="replyBtn"]')) {
        const end = row.lastElementChild;
        return end && !end.classList.contains('ts-inrow') ? end : end?.previousElementSibling || null;
      }
    }
    return null;
  }

  globalThis.SaveXPage = {
    platform: 'bluesky',
    postSelector: ITEM_SEL,
    isNested: (el) => !!el.parentElement?.closest(ITEM_SEL),
    keyOf,
    saveInRow: afterShare,
    rowButtonClass: 'ts-icononly',
    rowButtonStyle: 'margin: 0;',
    clearTopRight: true,
    profileOf(loc) {
      const m = loc.pathname.match(/^\/profile\/([^/]+)(?:\/(?:media|replies|likes|lists|feed))?\/?$/);
      return m ? m[1] : null;
    },
    postFromUrl: (loc) => (loc.pathname.match(POST_RX) || [])[2] || null,
  };
})();
