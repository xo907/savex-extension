// Facebook adapter, page decoration side (isolated world). Tells the shared content script where
// posts are in the page, which post each one is, and where a profile's Archive button goes.
(() => {
  // First path segments that are Facebook pages, not profile names.
  const RESERVED = new Set(['photo', 'photo.php', 'photos', 'reel', 'reels', 'watch', 'videos', 'video', 'groups', 'permalink.php',
    'story.php', 'profile.php', 'people', 'share', 'events', 'marketplace', 'gaming', 'hashtag', 'pages', 'login', 'help',
    'policies', 'privacy', 'ads', 'business', 'settings', 'notifications', 'messages', 'friends', 'bookmarks', 'saved',
    'stories', 'search', 'home.php', 'l.php', 'plugins', 'dialog', 'sharer', 'sharer.php', 'media', 'ajax', 'api', 'tr']);

  // The post (or photo/video) a link points at. Same rules as codeFromUrl() in capture.js.
  function codeFromUrl(url) {
    let u;
    try { u = new URL(url, location.href); } catch { return null; }
    if (!/(^|\.)facebook\.com$/.test(u.hostname) || u.searchParams.has('comment_id')) return null;
    const p = u.pathname, q = u.searchParams;
    let m;
    if ((m = p.match(/\/posts\/(pfbid\w+|\d+)/))) return m[1];
    if (/^\/(permalink|story)\.php/.test(p) && q.get('story_fbid')) return q.get('story_fbid');
    if ((m = p.match(/^\/groups\/[^/]+\/(?:permalink|posts)\/(\d+)/))) return m[1];
    if ((m = p.match(/^\/(?:reel|reels)\/(\d+)/))) return m[1];
    if ((m = p.match(/\/videos\/(?:[^/]+\/)?(\d+)/))) return m[1];
    if (/^\/watch\/?$/.test(p) && q.get('v')) return q.get('v');
    if (/^\/photo(\.php)?\/?$/.test(p) && q.get('fbid')) return q.get('fbid');
    if ((m = p.match(/^\/stories\/[^/]+\/([^/?#]+)/))) return m[1];
    return null;
  }

  function commentIdFromUrl(url) {
    try {
      const u = new URL(url, location.href);
      if (!/(^|\.)facebook\.com$/.test(u.hostname)) return null;
      const cid = u.searchParams.get('reply_comment_id') || u.searchParams.get('comment_id');
      return cid && /^\d+$/.test(cid) ? 'c_' + cid : null;
    } catch { return null; }
  }

  const POST = '[aria-posinset], [role="article"]';
  const ASIDE = '[role="banner"], [role="navigation"], [role="dialog"], [role="complementary"], [role="article"]';

  // Logged in, a person's profile shows their name without any heading tag. The tab title has it
  // ("(3) Jane Doe | Facebook"): find that text in the header, drawn in the biggest type, and take
  // the outermost block holding just the name (and its badges), so the button goes below it.
  function nameByTitle() {
    const name = document.title.replace(/^\(\d+\+?\)\s*/, '').replace(/\s*\|\s*Facebook\s*$/i, '').trim();
    if (!name || /^facebook$/i.test(name)) return null;
    const main = document.querySelector('[role="main"]');
    if (!main) return null;
    let best = null, size = 0;
    const walk = document.createTreeWalker(main, NodeFilter.SHOW_TEXT, { acceptNode: (t) => t.nodeValue.trim() === name ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP });
    for (let t; (t = walk.nextNode());) {
      const el = t.parentElement;
      if (!el || el.closest(ASIDE) || !el.getClientRects().length) continue;
      const s = parseFloat(getComputedStyle(el).fontSize) || 0;
      if (s > size) { best = el; size = s; }
    }
    if (!best || size < 18) return null; // a passing mention, not the header
    while (best.parentElement?.textContent.trim() === name && !best.parentElement.matches('[role="main"]')) best = best.parentElement;
    return best;
  }

  // Failing that (the title can differ from how the name is drawn): the biggest text on the page
  // outside posts, menus and chat, which on a profile is the name in the header.
  function biggestText() {
    const root = document.querySelector('[role="main"]') || document.body;
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => n.nodeType === 1
        ? (n.matches(`${ASIDE}, [aria-posinset], .sx-pbtn`) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP)
        : (n.nodeValue.trim().length > 1 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
    });
    let best = null, size = 0;
    for (let t; (t = walk.nextNode());) {
      const el = t.parentElement;
      const s = parseFloat(getComputedStyle(el).fontSize) || 0;
      if (s > size && el.getClientRects().length) { best = el; size = s; }
    }
    if (!best || size < 20) return null;
    const text = best.textContent.trim();
    while (best.parentElement && best.parentElement !== root && best.parentElement.textContent.trim() === text) best = best.parentElement;
    // The name can itself be a link or button: go after it, not inside it.
    return best.closest('a, [role="button"], [role="link"]') || best;
  }

  const LIKE ='[role="button"][aria-label="Like"], [role="button"][aria-label="Remove Like"], [role="button"][aria-label="Unlike"], [role="button"][aria-label^="Like:"]';
  const isCommentArticle = (el) => el.matches('[role="article"]') && !el.hasAttribute('aria-posinset') && !!el.parentElement?.closest(POST);

  globalThis.SaveXPage = {
    platform: 'facebook',
    // Feed posts carry aria-posinset; comments are [role="article"] inside them.
    postSelector: POST,
    isNested: (el) => !!el.parentElement?.closest(POST) && !isCommentArticle(el),
    // For comments, look for comment_id=; for posts, look for the post's own link.
    keyOf(el) {
      if (isCommentArticle(el)) {
        for (const a of el.querySelectorAll('a[href*="comment_id="]')) {
          if (a.closest('[role="article"]') !== el) continue;
          const cid = commentIdFromUrl(a.getAttribute('href'));
          if (cid) return cid;
        }
        return null;
      }
      for (const a of el.querySelectorAll('a[href]')) {
        const code = codeFromUrl(a.getAttribute('href'));
        if (code) return code;
      }
      return null;
    },
    // Profile name if this page is a profile: /NASA, /NASA/photos, /profile.php?id=123.
    profileOf(loc) {
      if (loc.pathname.startsWith('/profile.php')) return new URLSearchParams(loc.search).get('id');
      const m = loc.pathname.match(/^\/([A-Za-z0-9.]{2,80})\/?(?:posts|photos|videos|reels|about)?\/?$/);
      return m && !RESERVED.has(m[1].toLowerCase()) ? m[1] : null;
    },
    // Archive button goes after the profile's name: the page's main heading. Facebook doesn't always
    // put the profile header inside [role="main"], so any visible heading outside the top bar,
    // menus and chat counts too.
    profileAnchor() {
      const main = document.querySelector('[role="main"] h1');
      if (main?.getClientRects().length && main.textContent.trim()) return main;
      for (const h of document.querySelectorAll('h1')) {
        if (h.closest(ASIDE)) continue;
        if (h.getClientRects().length && h.textContent.trim()) return h;
      }
      return nameByTitle() || biggestText();
    },
    // On a post's, photo's or reel's own page.
    postFromUrl: (loc) => codeFromUrl(loc.href),
    // A post's top-right corner holds its own buttons (⋯, ✕): the Save button goes left of them.
    saveBeside: (el) => el.querySelector('[aria-label="Actions for this post"]'),
    clearTopRight: true, // other languages: left of whatever buttons sit in that corner
    // Reels & Stories: round Save button beside the active video/story.
    railAnchor(loc) {
      if (/^\/stories\/[^/]+\/[^/?#]+/.test(loc.pathname)) {
        let best = null, area = 0;
        for (const el of document.querySelectorAll('video, img')) {
          const r = el.getBoundingClientRect();
          if (r.width < 180 || r.height < 240) continue;
          const a = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
          if (a > area) { area = a; best = el; }
        }
        return best;
      }
      if (!/^\/(reel|reels)\/\d+/.test(loc.pathname)) return null;
      // The reel playing now: the biggest video on screen. Its column is just right of it.
      let video = null, area = 0;
      for (const v of document.querySelectorAll('video')) {
        const r = v.getBoundingClientRect();
        const a = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
        if (a > area) { area = a; video = r; }
      }
      let best = null, bestD = Infinity;
      for (const el of document.querySelectorAll(LIKE)) {
        // Comments have Like buttons too (the comment panel beside the reel): not those.
        if (el.closest('[role="article"], [role="complementary"], [role="dialog"] [role="article"]')) continue;
        const r = el.getBoundingClientRect();
        if (!r.width || r.bottom < 0 || r.top > innerHeight) continue; // other reels, preloaded off screen
        const d = video
          ? (r.left < video.left - 10 || r.top > video.bottom + 40 || r.bottom < video.top - 40 ? Infinity : Math.abs(r.left - video.right))
          : Math.abs(r.top + r.height / 2 - innerHeight / 2);
        if (d < bestD) { best = el; bestD = d; }
      }
      return video && bestD > 260 ? null : best; // nothing in the reel's own column
    },
    // Feed posts often carry no link to themselves until you point at their time (videos above
    // all), so a post is also recognised by its author's name and the start of its text.
    matchPost(el, posts) {
      const text = el.innerText || '';
      if (text.length < 20) return null;
      let best = null, bestLen = 0;
      for (const p of posts) {
        if (!p.media?.length) continue;
        // Facebook draws emoji as pictures, which aren't in the page's text: stop before the first.
        const name = p.user?.fullName;
        const cap = (p.caption || '').trim().split('\n')[0].split(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/u)[0].slice(0, 60).trim();
        if (!name || cap.length < 12 || cap.length <= bestLen) continue;
        if (text.includes(name) && text.includes(cap)) { best = p; bestLen = cap.length; }
      }
      return best;
    },
  };
})();
