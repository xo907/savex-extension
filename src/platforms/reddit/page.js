// Reddit adapter, page decoration side (isolated world). Tells the shared content script where
// posts are in the page, which post each one is, and where a profile's Archive button goes.
(() => {
  const idIn = (el) => {
    const p = el.matches('[data-fullname], shreddit-post') ? el : el.querySelector('shreddit-post[id^="t3_"]');
    const v = p?.id || p?.getAttribute('data-fullname') || el.getAttribute('data-post-id') || '';
    return /^t3_[a-z0-9]+$/.test(v) ? v.slice(3) : null;
  };

  // A post draws its vote / comment / share row inside shadow roots; an extension may look in
  // even when they're closed.
  const shadowOf = (el) => { try { return chrome.dom?.openOrClosedShadowRoot?.(el) || el.shadowRoot; } catch { return el.shadowRoot; } };
  function deepFind(root, sel, depth = 0) {
    if (!root || depth > 4) return null;
    const hit = root.querySelector(sel);
    if (hit) return hit;
    for (const el of root.querySelectorAll('*')) {
      const sr = shadowOf(el);
      const found = sr && deepFind(sr, sel, depth + 1);
      if (found) return found;
    }
    return null;
  }
  // Where in the vote / comment / share row the Save button goes: straight after Share, as one
  // more item of that row, so Reddit's own layout lines it up at every width.
  const spotCache = new WeakMap(); // post → spot, or the time it was last looked for in vain
  const postIn = (el) => el.matches('shreddit-post') ? el : el.querySelector('shreddit-post');
  function shareSpot(el) {
    const post = postIn(el);
    if (!post) return null;
    const known = spotCache.get(post);
    if (known?.isConnected) return known;
    if (typeof known === 'number' && Date.now() - known < 1000) return null; // the deep search is slow
    const found = findSpot(post);
    spotCache.set(post, found || Date.now());
    return found;
  }
  const SHARE = 'slot[name="share-button"], shreddit-post-share-button, [data-post-click-location="share"]';
  const COMMENTS = '[data-post-click-location="comments-button"], slot[name="comment-button"]';
  function findSpot(post) {
    const row = deepFind(shadowOf(post), '[data-testid="action-row"]') || deepFind(post, '[data-testid="action-row"]');
    if (!row) return null;
    // Share (or failing that, Comments) may sit in a wrapper: the spot is the row's own item
    // that holds it, so the button still lines up as one more item of the row.
    const hit = row.querySelector(SHARE) || row.querySelector(COMMENTS);
    let item = hit;
    while (item && item.parentElement !== row) item = item.parentElement;
    return item || null;
  }
  // The classes of the row's Comments button, so Save is the same size, shape and colour.
  const ROW_BUTTON = 'button rpl-cab border-sm flex flex-row justify-center items-center h-xl font-semibold relative min-w-fit text-label-2 button-secondary inline-flex items-center px-sm py-xs';

  globalThis.SaveXPage = {
    platform: 'reddit',
    // Feed posts sit in an <article>; on a post's own page the post element stands alone.
    // Either way the button goes into its action row. Old Reddit: .thing rows.
    postSelector: 'article:has(shreddit-post), shreddit-post:not(article shreddit-post), .thing[data-fullname^="t3_"]',
    isNested: (el) => !!el.parentElement?.closest('article:has(shreddit-post), shreddit-post, .thing[data-fullname^="t3_"]'),
    keyOf: idIn,
    // Join and ⋯ fill the post's top-right, so the button joins the vote / comment / share row,
    // right after Share. If that row can't be found, it falls back to the post's bottom-right.
    saveInRow: shareSpot,
    rowButtonClass: ROW_BUTTON,
    rowButtonStyle: 'height: var(--size-button-sm-h);',
    saveBelow: postIn,
    profileOf(loc) {
      const m = loc.pathname.match(/^\/(?:user|u)\/([A-Za-z0-9_-]{3,20})\/?(?:submitted\/?)?$/);
      return m ? m[1] : null;
    },
    profileAnchor: () => document.querySelector('main h1, [role="main"] h1, h1') || null,
    postFromUrl: (loc) => (loc.pathname.match(/\/comments\/([a-z0-9]+)/) || [])[1] || null,
  };
})();
