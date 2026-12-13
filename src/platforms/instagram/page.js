// Instagram adapter, page decoration side (isolated world). Tells the shared content script
// where posts are in the page, which post each one is, and where a profile's Archive button goes.
(() => {
  // First path segments that are Instagram pages, not usernames.
  const RESERVED = new Set(['explore', 'reels', 'reel', 'p', 'tv', 'direct', 'accounts', 'stories', 'about', 'legal',
    'developer', 'emails', 'challenge', 'web', 'data', 'lite', 'session', 'privacy', 'press', 'api', 'graphql', 'ar', 'threads']);
  const POST_RX = /\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/;

  globalThis.SaveXPage = {
    platform: 'instagram',
    // Feed posts and the post on a post page are <article>s; profile, explore and tag grids are
    // links to posts (a round Save button sits in each tile's corner).
    postSelector: 'article, main a[href*="/p/"]:not(article a), main a[href*="/reel/"]:not(article a)',
    isNested: (el) => !!el.parentElement?.closest('article'),
    keyOf(el) {
      if (el.matches('a[href]')) return ((el.getAttribute('href') || '').match(POST_RX) || [])[1] || null;
      let first = null;
      for (const a of el.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]')) {
        const m = (a.getAttribute('href') || '').match(POST_RX);
        if (!m) continue;
        if (a.querySelector('time')) return m[1]; // the timestamp links to the post itself
        if (!first) first = m[1];
      }
      // On a post page the post's own address is the key.
      return first || (location.pathname.match(POST_RX) || [])[1] || null;
    },
    // Username if this page is someone's profile (/name/, /name/reels/, /name/tagged/).
    profileOf(loc) {
      const m = loc.pathname.match(/^\/([A-Za-z0-9._]{1,30})\/?(?:reels|tagged|saved)?\/?$/);
      return m && !RESERVED.has(m[1].toLowerCase()) ? m[1] : null;
    },
    // Archive button goes right after the username in the profile header (found by its text,
    // so it works in any language). Links and the top bar are skipped.
    profileAnchor(username) {
      const want = username.toLowerCase();
      // The page has several <header>s; the profile's username is a heading inside one of them.
      const scope = document.querySelector('main') || document.body;
      let fallback = null;
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.nodeValue.trim().toLowerCase() !== want) continue;
        const el = node.parentElement;
        if (!el || !el.closest('header') || el.closest('.sx-pbtn, nav, a, [role="link"]')) continue;
        const heading = el.closest('h1, h2');
        if (heading) return heading;
        fallback = fallback || el;
      }
      return fallback;
    },
    // On a post's own page: the post's code (used when the page has no post container).
    postFromUrl: (loc) => (loc.pathname.match(POST_RX) || [])[1] || null,
    // The post's header holds Follow and ⋯, so the Save button goes in the action row instead,
    // just left of the bookmark (the empty stretch after Share).
    saveBeside(el) {
      const svg = el.querySelector('section svg[aria-label="Save"], section svg[aria-label="Remove"]')
        || [...el.querySelectorAll('svg[aria-label="Save"], svg[aria-label="Remove"]')].pop();
      return svg ? (svg.closest('[role="button"], button') || svg) : null;
    },
    clearTopRight: true, // if the action row can't be found: left of Follow / ⋯
    // Reels viewer: the Like button of the reel on screen. A round Save button sits above it.
    railAnchor(loc) {
      if (!/^\/reels?\/[A-Za-z0-9_-]+/.test(loc.pathname)) return null;
      // The reel playing now: the biggest video on screen. Its column is just right of it.
      let video = null, area = 0;
      for (const v of document.querySelectorAll('video')) {
        const r = v.getBoundingClientRect();
        const a = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
        if (a > area) { area = a; video = r; }
      }
      let best = null, bestD = Infinity;
      for (const svg of document.querySelectorAll('svg[aria-label="Like"], svg[aria-label="Unlike"]')) {
        if (svg.getBoundingClientRect().width < 20) continue; // comments' small hearts
        const el = svg.closest('[role="button"], button') || svg;
        const r = el.getBoundingClientRect();
        if (!r.width || r.bottom < 0 || r.top > innerHeight) continue; // other reels, off screen
        const d = video
          ? (r.left < video.left - 10 || r.top > video.bottom + 40 || r.bottom < video.top - 40 ? Infinity : Math.abs(r.left - video.right))
          : Math.abs(r.top + r.height / 2 - innerHeight / 2);
        if (d < bestD) { best = el; bestD = d; }
      }
      return video && bestD > 260 ? null : best;
    },
  };
})();
