// TikTok adapter, page decoration side (isolated world). Tells the shared content script where
// posts are in the page, which post each one is, and where a profile's Archive button goes.
(() => {
  const ITEM_RX = /\/(?:video|photo)\/(\d{8,})/;
  const FEED_ITEM = '[data-e2e="recommend-list-item-container"]';

  function keyOf(el) {
    if (el.matches('a[href]')) {
      const m = (el.getAttribute('href') || '').match(ITEM_RX);
      if (m) return m[1];
    }
    for (const a of el.querySelectorAll('a[href]')) {
      const m = (a.getAttribute('href') || '').match(ITEM_RX);
      if (m) return m[1];
    }
    // The For You player is named after its video: id="xgwrapper-0-<video id>".
    const p = el.querySelector('[id^="xgwrapper-"]');
    return (p?.id.match(/(\d{8,})$/) || [])[1] || null;
  }

  // How much of an element is on screen, in px².
  const onScreen = (r) => Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));

  // The feed item playing now: the one most on screen.
  function activeItem() {
    let best = null, area = 0;
    for (const el of document.querySelectorAll(FEED_ITEM)) {
      const a = onScreen(el.getBoundingClientRect());
      if (a > area) { area = a; best = el; }
    }
    return best;
  }

  // The Like button of the video or photo slideshow playing now. TikTok's full-screen feed keeps
  // the Like / Comment / Favorite / Share column outside the feed item ("anchoring" layout); older
  // layouts keep it inside. Photo slideshows have no <video>, so we fall back to the largest
  // visible slide <img> (or active feed container) when locating the rail.
  let cache = { t: 0, v: null };
  function activeStageRect() {
    let stage = null, area = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const a = onScreen(r);
      if (a > area) { area = a; stage = r; }
    }
    if (stage && area > 20000) return stage;
    const scope = activeItem() || document;
    for (const img of scope.querySelectorAll('img')) {
      if (img.closest('[data-e2e*="avatar"], [data-e2e*="comment"]')) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 180 || r.height < 180) continue;
      const a = onScreen(r);
      if (a > area) { area = a; stage = r; }
    }
    return stage;
  }
  function likeButton() {
    if (Date.now() - cache.t < 150) return cache.v;
    const stage = activeStageRect();
    let best = null, bestD = Infinity;
    for (const el of document.querySelectorAll('[data-e2e="like-icon"], [data-e2e="browse-like-icon"]')) {
      if (el.closest('[data-e2e*="comment"]')) continue; // comments' hearts
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.bottom < 0 || r.top > innerHeight) continue;
      const d = stage
        ? (r.left < stage.left + stage.width / 2 || r.top > stage.bottom + 40 || r.bottom < stage.top - 40 ? Infinity : Math.abs(r.left - stage.right))
        : Math.abs(r.top + r.height / 2 - innerHeight / 2);
      if (d < bestD) { best = el; bestD = d; }
    }
    if (stage && bestD > 240) best = null;
    // A video's own page starts the column with the creator's picture: the button goes above that.
    if (best) {
      const lr = best.getBoundingClientRect();
      for (const av of document.querySelectorAll('[data-e2e="video-author-avatar"]')) {
        const r = av.getBoundingClientRect();
        if (r.width && Math.abs(r.left + r.width / 2 - (lr.left + lr.width / 2)) < 12 && r.bottom <= lr.top + 2 && lr.top - r.bottom < 80) { best = av; break; }
      }
    }
    cache = { t: Date.now(), v: best };
    return cache.v;
  }

  const isViewer = (loc) => loc.pathname === '/' || /^\/(foryou|following|explore|friends)\/?$/.test(loc.pathname) || ITEM_RX.test(loc.pathname);

  globalThis.SaveXPage = {
    platform: 'tiktok',
    // Profile grid tiles, For You feed items, search results, and grid tiles on other pages.
    postSelector: `[data-e2e="user-post-item"], ${FEED_ITEM}, [data-e2e="search_top-item"], [data-e2e="search-common-link"], [data-e2e="user-liked-item"], [data-e2e="music-item"], [data-e2e="challenge-item"]`,
    isNested: (el) => !!el.parentElement?.closest(`[data-e2e="user-post-item"], ${FEED_ITEM}, [data-e2e="search_top-item"]`),
    keyOf,
    profileOf(loc) {
      const m = loc.pathname.match(/^\/@([A-Za-z0-9._]{2,24})\/?$/);
      return m ? m[1] : null;
    },
    profileAnchor: () => document.querySelector('[data-e2e="user-title"], [data-e2e="user-subtitle"], h1') || null,
    postFromUrl: (loc) => (loc.pathname.match(ITEM_RX) || [])[1] || null,
    // Full-screen videos (For You, Following, a video's own page): a round Save button at the top of
    // the Like / Comment / Share column, for the video on screen.
    railAnchor: (loc) => (isViewer(loc) ? likeButton() : null),
    railCode(loc) {
      const own = (loc.pathname.match(ITEM_RX) || [])[1];
      if (own) return own;
      const item = activeItem();
      return item ? keyOf(item) : null;
    },
    // Feed items are served by that round button; no second one on the video itself.
    railOnly: (el) => el.matches(FEED_ITEM) && !!likeButton(),
  };
})();
