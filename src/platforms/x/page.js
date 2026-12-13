// X (Twitter) adapter, page decoration side (isolated world). Tells the shared content script where
// posts are in the page, which post each one is, and where a profile's Archive button goes.
(() => {
  // First path segments that are X pages, not usernames.
  const RESERVED = new Set(['home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings', 'compose', 'login',
    'signup', 'logout', 'tos', 'privacy', 'jobs', 'hashtag', 'intent', 'share', 'download', 'premium', 'verified']);
  const STATUS_RX = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/;
  const idOf = (href) => { const m = (href || '').match(STATUS_RX); return m && !RESERVED.has(m[1].toLowerCase()) ? m[2] : null; };
  // The post's reply / repost / like / views / bookmark / share row (not a quoted post's). X draws
  // it two ways: the older layout (data-testid="reply", Share is the row's last item) and the newer
  // one (data-engagement-action="reply", Bookmark and Share grouped at the end). The Save button
  // follows Share either way.
  const ROW_MARK = '[data-testid="reply"], [data-testid="like"], [data-engagement-action="reply"], [data-engagement-action="like"]';
  const rowOf = (el) => {
    for (const row of el.querySelectorAll('[role="group"]')) {
      if (row.closest('article') === el && row.querySelector(ROW_MARK)) return row;
    }
    return null;
  };
  const isNew = (spot) => spot.matches('[data-engagement-action]');
  function afterShare(el) {
    const row = rowOf(el);
    if (!row) return null;
    const share = row.querySelector('[data-engagement-action="share"]');
    if (share) return share;
    const end = row.lastElementChild;
    return end && !end.classList.contains('ts-inrow') ? end : end?.previousElementSibling || null;
  }

  globalThis.SaveXPage = {
    platform: 'x',
    // Feed/thread tweets are <article>; profile /media grid tiles are <li role="listitem"> wrapping a status link.
    postSelector: 'article, li[role="listitem"]:has(a[href*="/status/"])',
    isNested: (el) => !!el.parentElement?.closest('article'), // a quoted post inside a post
    // Grok and ⋯ fill the post's top-right: the button is an icon at the end of the action row,
    // like X's own. If the row isn't there, it keeps left of the top-right buttons.
    saveInRow: afterShare,
    rowButtonClass: 'ts-icononly',
    // The newer row is a fixed 20px line with 36px buttons overhanging it: no negative margins there.
    rowButtonStyle: (spot) => isNew(spot) ? 'margin: 0;' : '',
    clearTopRight: true,
    // The post's own link wraps its time; otherwise the first link to a post.
    keyOf(el) {
      let first = null;
      for (const a of el.querySelectorAll('a[href*="/status/"]')) {
        const id = idOf(a.getAttribute('href'));
        if (!id) continue;
        if (a.querySelector('time')) return id;
        first = first || id;
      }
      return first;
    },
    profileOf(loc) {
      const m = loc.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?(?:with_replies|media|highlights)?\/?$/);
      return m && !RESERVED.has(m[1].toLowerCase()) ? m[1] : null;
    },
    // Archive button goes after the profile's name.
    profileAnchor: () => document.querySelector('[data-testid="UserName"]') || document.querySelector('main h1, main h2, h1') || null,
    postFromUrl: (loc) => idOf(loc.pathname),
  };
})();
