// Reddit adapter, page decoration side (isolated world). Tells the shared content script where
// posts are in the page, which post each one is, and where a profile's Archive button goes.
(() => {
  // For Shreddit comments, target the visible light-DOM comment body div (never the Shadow DOM host
  // <shreddit-comment>, where an unslotted fallback button would be invisible).
  const COMMENT_HOST = 'shreddit-comment[thingid^="t1_"], shreddit-profile-comment, .comment[data-fullname^="t1_"]';
  const COMMENT_SEL = [
    'shreddit-comment[thingid^="t1_"] > [slot="comment"]',
    'shreddit-comment[thingid^="t1_"] > [slot="comment-body"]',
    'shreddit-comment[thingid^="t1_"] > [id$="-comment-rtjson-content"]',
    'shreddit-profile-comment > [slot="comment"]',
    'shreddit-profile-comment > [id$="-comment-rtjson-content"]',
    '.comment[data-fullname^="t1_"]',
  ].join(', ');
  const isComment = (el) => el.matches(COMMENT_SEL);
  const commentHostOf = (el) => el.closest(COMMENT_HOST);

  const idIn = (el) => {
    if (isComment(el)) {
      const host = commentHostOf(el);
      if (!host) return null;
      const t = host.getAttribute('thingid') || host.getAttribute('data-fullname') || host.getAttribute('comment-id') || '';
      if (/^t1_[a-z0-9]+$/i.test(t)) return t;
      for (const a of host.querySelectorAll('a[href*="/comments/"]')) {
        if (a.closest(COMMENT_HOST) !== host) continue;
        const m = (a.getAttribute('href') || '').match(/\/comments\/[a-z0-9]+\/[^/]+\/([a-z0-9]+)/i);
        if (m) return 't1_' + m[1];
      }
      return null;
    }
    const p = el.matches('[data-fullname], shreddit-post') ? el : el.querySelector('shreddit-post[id^="t3_"]');
    const v = p?.id || p?.getAttribute('data-fullname') || el.getAttribute('data-post-id') || '';
    return /^t3_[a-z0-9]+$/.test(v) ? v.slice(3) : null;
  };

  // A post or comment draws its vote / comment / share row inside shadow roots; an extension may
  // look in even when they're closed.
  const shadowOf = (el) => { try { return chrome.dom?.openOrClosedShadowRoot?.(el) || el.shadowRoot; } catch { return el.shadowRoot; } };
  function deepFind(root, sel, depth = 0) {
    if (!root || depth > 5) return null;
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
  const spotCache = new WeakMap(); // post/comment -> spot, or the time it was last looked for in vain
  const postIn = (el) => isComment(el) ? null : (el.matches('shreddit-post') ? el : el.querySelector('shreddit-post'));
  const commentMediaEl = (el) => {
    for (const m of el.querySelectorAll('img, video')) {
      if (m.closest(COMMENT_HOST) !== commentHostOf(el)) continue;
      const r = m.getBoundingClientRect();
      if (r.width >= 32 && r.height >= 32) return m;
    }
    return el;
  };
  function shareSpot(el) {
    const target = isComment(el) ? commentHostOf(el) : postIn(el);
    if (!target) return null;
    const known = spotCache.get(target);
    if (known?.isConnected) return known;
    if (typeof known === 'number' && Date.now() - known < 1000) return null; // the deep search is slow
    const found = isComment(el) ? findCommentSpot(target) : findSpot(target);
    spotCache.set(target, found || Date.now());
    return found;
  }
  const SHARE = 'slot[name="share-button"], slot[name="share"], shreddit-post-share-button, shreddit-share-button, [data-post-click-location="share"], button[aria-label*="Share" i]';
  const COMMENTS = '[data-post-click-location="comments-button"], slot[name="comment-button"], a[data-post-click-location="comments-button"], button[aria-label*="Comment" i]';
  function findSpot(post) {
    const sr = shadowOf(post);
    const row = (sr && deepFind(sr, '[data-testid="action-row"]')) || deepFind(post, '[data-testid="action-row"]');
    if (row && !shadowOf(row)) {
      // Share (or failing that, Comments, or the row's last item) may sit in a wrapper: the spot is
      // the row's own item that holds it, so the button still lines up as one more item of the row.
      const hit = row.querySelector(SHARE) || row.querySelector(COMMENTS) || row.lastElementChild;
      let item = hit;
      while (item && item.parentElement && item.parentElement !== row) item = item.parentElement;
      if (item && item.parentElement === row) return item;
    }
    // Fallback if Reddit omits data-testid="action-row": find Share/Comments and walk up to its flex row.
    const hit = (sr && deepFind(sr, `${SHARE}, ${COMMENTS}`)) || deepFind(post, `${SHARE}, ${COMMENTS}`);
    if (!hit) return null;
    let item = hit;
    while (item.parentElement && item.parentElement !== post) {
      const p = item.parentElement;
      if (!shadowOf(p) && (p.matches('[role="group"]') || /flex/.test(getComputedStyle(p).display))) return item;
      item = p;
    }
    return null;
  }
  function findCommentSpot(comment) {
    // Only this comment's own action row (never a nested child reply's).
    let actionRow = null;
    for (const r of comment.querySelectorAll('shreddit-comment-action-row, [slot="actionRow"]')) {
      if (r.closest(COMMENT_HOST) === comment) { actionRow = r; break; }
    }
    if (!actionRow) return null;
    const sr = shadowOf(actionRow);
    const SEL = 'slot[name="comment-share"], slot[name="share"], shreddit-comment-share-button, shreddit-share-button, [slot="comment-share"], button[aria-label*="Share" i], slot[name="comment-reply"], slot[name="reply"], button[aria-label*="Reply" i]';
    const hit = (sr && deepFind(sr, SEL)) || deepFind(actionRow, SEL);
    if (!hit) return null;
    // Walk up to the flex row container that holds the buttons; never insert into a Shadow DOM host.
    let item = hit;
    while (item.parentElement && item.parentElement !== actionRow) {
      const p = item.parentElement;
      if (!shadowOf(p) && (p.matches('[data-testid="action-row"], [role="group"]') || /flex/.test(getComputedStyle(p).display))) {
        return item;
      }
      item = p;
    }
    return item.parentElement && !shadowOf(item.parentElement) ? item : null;
  }
  // The classes of the row's Comments button, so Save is the same size, shape and colour.
  const ROW_BUTTON = 'button rpl-cab border-sm flex flex-row justify-center items-center h-xl font-semibold relative min-w-fit text-label-2 button-secondary inline-flex items-center px-sm py-xs';
  const COMMENT_ROW_STYLE = 'display:inline-flex;align-items:center;gap:4px;height:32px;padding:0 10px;border:0;border-radius:999px;background:transparent;color:inherit;font:600 12px/1 system-ui,-apple-system,sans-serif;';
  const isInCommentRow = (spot) => {
    const root = spot?.getRootNode?.();
    const host = root?.host || spot?.closest?.('shreddit-comment-action-row, shreddit-comment');
    return !!host?.matches?.('shreddit-comment-action-row, shreddit-comment');
  };

  globalThis.SaveXPage = {
    platform: 'reddit',
    // Feed posts sit in an <article>; on a post's own page the post element stands alone.
    // Media-bearing comments (Shreddit + Old Reddit) also get Save buttons.
    postSelector: `article:has(shreddit-post), shreddit-post:not(article shreddit-post), .thing[data-fullname^="t3_"], ${COMMENT_SEL}`,
    isNested: (el) => !isComment(el) && !!el.parentElement?.closest('article:has(shreddit-post), shreddit-post, .thing[data-fullname^="t3_"]'),
    keyOf: idIn,
    // Join and ⋯ fill the post's top-right, so the button joins the vote / comment / share row,
    // right after Share. If that row can't be found, it falls back to the post's/image's bottom-right.
    saveInRow: shareSpot,
    rowButtonClass: (spot) => isInCommentRow(spot) ? '' : ROW_BUTTON,
    rowButtonStyle: (spot) => isInCommentRow(spot) ? COMMENT_ROW_STYLE : 'height: var(--size-button-sm-h);',
    saveBelow: (el) => isComment(el) ? commentMediaEl(el) : postIn(el),
    profileOf(loc) {
      const m = loc.pathname.match(/^\/(?:user|u)\/([A-Za-z0-9_-]{3,20})(?:\/(?:submitted|comments|overview|gilded))?\/?$/i);
      return m ? m[1] : null;
    },
    profileAnchor: () => document.querySelector('main h1, [role="main"] h1, h1') || null,
    postFromUrl: (loc) => (loc.pathname.match(/\/comments\/([a-z0-9]+)/) || [])[1] || null,
  };
})();
