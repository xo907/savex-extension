// Instagram adapter, page decoration side (isolated world). Tells the shared content script
// where posts are in the page, which post each one is, and where a profile's Archive button goes.
(() => {
  // First path segments that are Instagram pages, not usernames.
  const RESERVED = new Set(['explore', 'reels', 'reel', 'p', 'tv', 'direct', 'accounts', 'stories', 'about', 'legal',
    'developer', 'emails', 'challenge', 'web', 'data', 'lite', 'session', 'privacy', 'press', 'api', 'graphql', 'ar', 'threads']);
  const POST_RX = /\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/;
  const STORY_RX = /^\/stories\/([^/]+)\/(\d+)/;
  const HIGHLIGHT_RX = /^\/stories\/highlights\/(\d+)(?:\/(\d+))?/;

  const onScreen = (r) => Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));

  function assetIdOf(url) {
    try {
      const last = new URL(url).pathname.split('/').pop() || '';
      return last.replace(/\.[a-z0-9]+$/i, '') || null;
    } catch { return null; }
  }

  // Largest visible media element on a Stories / Highlights viewer page.
  function activeStoryFrame() {
    let best = null, area = 0;
    for (const el of document.querySelectorAll('video, img')) {
      const r = el.getBoundingClientRect();
      if (r.width < 180 || r.height < 240) continue;
      const a = onScreen(r);
      if (a > area) { area = a; best = el; }
    }
    return best;
  }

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
    // On a post's, reel's, or story's own page: the item's code/id.
    postFromUrl(loc) {
      const pm = loc.pathname.match(POST_RX);
      if (pm) return pm[1];
      const hm = loc.pathname.match(HIGHLIGHT_RX);
      if (hm) return hm[2] || null;
      const sm = loc.pathname.match(STORY_RX);
      return sm && sm[1] !== 'highlights' ? sm[2] : null;
    },
    // The post's header holds Follow and ⋯, so the Save button goes in the action row instead,
    // just left of the bookmark (works in any UI language via structural fallback).
    saveBeside(el) {
      const svg = el.querySelector('section svg[aria-label="Save"], section svg[aria-label="Remove"]')
        || [...el.querySelectorAll('svg[aria-label="Save"], svg[aria-label="Remove"]')].pop();
      if (svg) return svg.closest('[role="button"], button') || svg;
      // Non-English UI fallback: the action <section> has 3+ icon buttons on one horizontal line;
      // the rightmost one is the bookmark button.
      for (const sec of el.querySelectorAll('section')) {
        const btns = [...sec.querySelectorAll('[role="button"], button')].filter(b => {
          const s = b.querySelector('svg');
          if (!s) return false;
          const r = b.getBoundingClientRect();
          return r.width >= 20 && r.width <= 52 && r.height >= 20 && r.height <= 52;
        });
        if (btns.length < 3) continue;
        const y0 = btns[0].getBoundingClientRect().top;
        const row = btns.filter(b => Math.abs(b.getBoundingClientRect().top - y0) < 12);
        if (row.length >= 3) return row.sort((a, b) => b.getBoundingClientRect().left - a.getBoundingClientRect().left)[0];
      }
      return null;
    },
    clearTopRight: true, // if the action row can't be found: left of Follow / ⋯
    // Reels & Stories viewer: round Save button next to the active video/story.
    railAnchor(loc) {
      if (STORY_RX.test(loc.pathname) || HIGHLIGHT_RX.test(loc.pathname)) {
        const frame = activeStoryFrame();
        if (!frame) return null;
        const fr = frame.getBoundingClientRect();
        // Anchor near the bottom-right control area of the story card (or right edge of the story).
        let best = null, bestD = Infinity;
        for (const b of document.querySelectorAll('[role="button"], button')) {
          if (!b.querySelector('svg')) continue;
          const r = b.getBoundingClientRect();
          if (r.width < 18 || r.width > 56 || r.bottom < fr.top || r.top > fr.bottom + 30) continue;
          if (r.left < fr.right - 140 || r.left > fr.right + 80) continue;
          const d = Math.abs(r.bottom - fr.bottom) + Math.abs(r.right - fr.right);
          if (d < bestD) { best = b; bestD = d; }
        }
        return best || frame;
      }
      if (!/^\/reels?\/[A-Za-z0-9_-]+/.test(loc.pathname)) return null;
      // The reel playing now: the biggest video on screen. Its column is just right of it.
      let video = null, area = 0;
      for (const v of document.querySelectorAll('video')) {
        const r = v.getBoundingClientRect();
        const a = onScreen(r);
        if (a > area) { area = a; video = r; }
      }
      const pickClosest = (els) => {
        let best = null, bestD = Infinity;
        for (const el of els) {
          const r = el.getBoundingClientRect();
          if (!r.width || r.bottom < 0 || r.top > innerHeight) continue;
          const d = video
            ? (r.left < video.left - 10 || r.top > video.bottom + 40 || r.bottom < video.top - 40 ? Infinity : Math.abs(r.left - video.right))
            : Math.abs(r.top + r.height / 2 - innerHeight / 2);
          if (d < bestD) { best = el; bestD = d; }
        }
        return video && bestD > 260 ? null : best;
      };
      const eng = [...document.querySelectorAll('svg[aria-label="Like"], svg[aria-label="Unlike"]')]
        .filter(s => s.getBoundingClientRect().width >= 20)
        .map(s => s.closest('[role="button"], button') || s);
      const hit = pickClosest(eng);
      if (hit) return hit;
      // Non-English UI fallback: topmost icon button in the vertical rail right of the active video.
      if (!video) return null;
      const railBtns = [...document.querySelectorAll('[role="button"], button')].filter(b => {
        const s = b.querySelector('svg');
        if (!s || s.getBoundingClientRect().width < 20) return false;
        const r = b.getBoundingClientRect();
        return r.left >= video.right - 8 && r.left <= video.right + 160 && r.top >= video.top && r.bottom <= video.bottom + 40;
      }).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      return railBtns[0] || null;
    },
    railCode(loc) {
      const direct = this.postFromUrl(loc);
      if (direct) return direct;
      if (STORY_RX.test(loc.pathname) || HIGHLIGHT_RX.test(loc.pathname)) {
        const frame = activeStoryFrame();
        const src = frame?.currentSrc || frame?.getAttribute('src') || frame?.getAttribute('poster') || '';
        const aid = src ? assetIdOf(src) : null;
        if (aid) return 'ig:' + aid;
      }
      return null;
    },
  };
})();
