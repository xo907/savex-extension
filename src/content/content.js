// Isolated-world content script, shared by every platform: relays captured posts to the
// service worker, adds the Save button to posts (using the platform's SaveXPage adapter from
// src/platforms/<id>/page.js), and drives auto-scrolling for Hunt and Archive.
(() => {
  if (window.__savexContent) return;
  window.__savexContent = true;

  const TAG = '__savex__';
  const PAGE = globalThis.SaveXPage; // platform adapter: where posts are and which is which
  const posts = new Map();     // code -> normalized post
  const aliases = new Map();   // other key the page may show (a photo's or video's id) -> code
  const findPost = (key) => posts.get(key) || posts.get(aliases.get(key));
  const status = new Map();    // code -> 'queued' | 'done' | 'partial' | 'error'
  let pending = new Map();     // code -> post not yet sent to SaveX
  let flushTimer = null;
  let alive = true;

  // Settings → On-page buttons. saveButtons: 'always' | 'hover' | 'off' (the D hotkey works either
  // way); archiveButton: the profile header's Archive button.
  const ui = { saveButtons: 'always', archiveButton: true };
  function applyUi(s) {
    const next = { saveButtons: s?.saveButtons || 'always', archiveButton: s?.archiveButton !== false };
    const changed = next.saveButtons !== ui.saveButtons || next.archiveButton !== ui.archiveButton;
    const archiveChanged = next.archiveButton !== ui.archiveButton;
    Object.assign(ui, next);
    const html = document.documentElement;
    html.classList.toggle('sx-always', ui.saveButtons === 'always');
    html.classList.toggle('sx-hover', ui.saveButtons === 'hover');
    if (!changed) return;
    if (ui.saveButtons === 'off') removeSaveButtons();
    if (archiveChanged) { if (!ui.archiveButton) removeFab(); else lastPath = null; } // back on the next check
    scheduleDecorate();
  }
  try {
    chrome.storage.local.get('settings', (r) => applyUi(r?.settings));
    chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.settings) applyUi(ch.settings.newValue); });
  } catch { /* cut off from the extension */ }
  function removeSaveButtons() {
    document.querySelectorAll('.ts-btn, .sx-rail, .sx-postpill').forEach(el => el.remove());
    inRow.forEach(b => b.remove()); inRow.clear();
    rail = null; pagePill = null;
  }

  // After the extension is updated or restarted, this copy of the script is cut off from
  // it. Say so clearly instead of leaving buttons that silently do nothing.
  const extensionGone = () => { try { return !chrome.runtime?.id; } catch { return true; } };
  let staleBar = null;
  // Save buttons placed inside a site's own action row (maybe in a shadow root, out of
  // querySelector's reach), by post container, plus all of them for clean-up.
  const rowBtns = new WeakMap();
  const inRow = new Set();
  function showStale() {
    if (staleBar) return;
    alive = false;
    document.querySelectorAll('.ts-btn, .sx-pbtn, .sx-fab-menu, .sx-rail').forEach(b => b.remove());
    inRow.forEach(b => b.remove()); inRow.clear();
    pagePill = null;
    staleBar = document.createElement('div');
    staleBar.className = 'ts-stale';
    staleBar.innerHTML = '<span><b>SaveX was updated.</b> Refresh this page to keep saving.</span><button type="button">Refresh</button>';
    staleBar.querySelector('button').addEventListener('click', () => location.reload());
    document.documentElement.appendChild(staleBar);
  }
  setInterval(() => { if (!staleBar && extensionGone()) showStale(); }, 4000);

  const send = (msg) => new Promise((resolve) => {
    if (!alive) return resolve(null);
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) { if (extensionGone()) showStale(); return resolve(null); }
        resolve(res);
      });
    } catch { showStale(); resolve(null); } // extension reloaded
  });

  // ---------- capture relay ----------
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || !e.data[TAG] || e.data.type !== 'posts') return;
    for (const p of e.data.posts) {
      if (!p?.code) continue;
      // New, or completed by data that arrived later (Facebook sends a post in parts).
      const old = posts.get(p.code);
      if (!old || JSON.stringify(old) !== JSON.stringify(p)) pending.set(p.code, p);
      posts.set(p.code, p);
      for (const k of p.keys || []) aliases.set(k, p.code);
    }
    if (pending.size && !flushTimer) flushTimer = setTimeout(flush, 250);
  });

  async function flush() {
    flushTimer = null;
    if (!pending.size) return;
    const batch = [...pending.values()]; pending = new Map();
    const res = await send({ type: 'posts', posts: batch, page: location.pathname });
    if (res?.statuses) applyStatuses(res.statuses);
    scheduleDecorate();
  }

  function applyStatuses(map) {
    for (const [code, st] of Object.entries(map)) status.set(code, st);
    scheduleDecorate();
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    // The panel's Creators tab asks whose profile this is, to fill in "Save a whole profile".
    if (msg?.type === 'profileHere') {
      let username = null;
      try { username = PAGE?.profileOf?.(location) || null; } catch { /* not a profile */ }
      reply({ platform: PAGE?.platform, username });
      return;
    }
    if (msg?.type === 'saveThreadHere') {
      const rootCode = (() => { try { return PAGE?.postFromUrl?.(location) || null; } catch { return null; } })();
      reply({ platform: PAGE?.platform, rootCode, posts: [...posts.values()] });
      return;
    }
    if (msg?.type === 'postStatus') applyStatuses(msg.statuses || {});
    if (msg?.type === 'postMedia') {
      for (const p of msg.posts || []) {
        if (!p?.code) continue;
        posts.set(p.code, p);
        for (const k of p.keys || []) aliases.set(k, p.code);
      }
      scheduleDecorate();
    }
    if (msg?.type === 'toast') toast(msg.text, msg.tone);
  });

  // ---------- feed decoration ----------
  const ICONS = {
    down: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m6.5 10.5 5.5 5.5 5.5-5.5"/><path d="M5 20h14"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    spin: '<svg class="ts-spin" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9"/></svg>',
    warn: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 8v5"/><path d="M12 16.5v.5"/><circle cx="12" cy="12" r="9"/></svg>',
  };

  let decorateQueued = false;
  function scheduleDecorate() {
    if (decorateQueued) return;
    decorateQueued = true;
    requestAnimationFrame(() => { decorateQueued = false; decorate(); });
  }

  function decorate() {
    if (!document.body || staleBar || !PAGE) return; // cut off from the extension: no dead buttons
    const hidden = ui.saveButtons === 'off';
    for (const c of document.querySelectorAll(PAGE.postSelector)) {
      if (PAGE.isNested?.(c)) continue; // e.g. quoted posts inside a post
      let key = c.dataset.tsCode || PAGE.keyOf(c);
      let post = key ? findPost(key) : null;
      if (!post && PAGE.matchPost) {
        // No usable link in the post: let the platform recognise it another way (not on every
        // frame; reading a post's text is slow).
        if (Date.now() - (Number(c.dataset.tsTried) || 0) > 1500) {
          c.dataset.tsTried = Date.now();
          try { post = PAGE.matchPost(c, posts.values()) || null; } catch { post = null; }
          if (post) key = post.code;
        }
      }
      if (!key) continue;
      const code = post?.code || key; // the page may show a photo's id rather than the post's
      c.dataset.tsCode = code;
      let btn = c.querySelector(':scope > .ts-btn') || rowBtns.get(c);
      // No media, buttons turned off, or a reels viewer whose round button (the rail) serves this post.
      let railed = false;
      try { railed = !!PAGE.railOnly?.(c); } catch { railed = false; }
      if (!post || !post.media?.length || hidden || railed) { btn?.remove(); rowBtns.delete(c); continue; }
      if (!btn) {
        if (getComputedStyle(c).position === 'static') c.style.position = 'relative';
        btn = document.createElement('button');
        btn.className = 'ts-btn';
        btn.type = 'button';
        btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); downloadCode(c.dataset.tsCode); }, true);
        c.appendChild(btn);
      }
      const st = status.get(code) || 'idle';
      if (btn.dataset.state !== st || !btn.innerHTML) {
        btn.dataset.state = st;
        const n = post.media.length;
        const label = st === 'done' ? 'Saved' : st === 'queued' ? 'Saving…' : st === 'error' ? 'Retry' : st === 'partial' ? 'Partly saved' : `Save ${n > 1 ? n + ' items' : post.media[0].kind}`;
        btn.innerHTML = `${st === 'done' ? ICONS.check : st === 'queued' ? ICONS.spin : st === 'error' ? ICONS.warn : ICONS.down}<span>${label}</span>`;
        btn.title = `SaveX: ${label}${post.sensitive ? ' (sensitive)' : ''}  ·  hotkey: hover + D`;
      }
      c.classList.toggle('ts-sensitive', !!post.sensitive);
      placeBtn(c, btn);
      // A small tile (profile grids) gets a round icon instead of the labelled pill.
      if (!btn.classList.contains('ts-inrow')) {
        const w = c.getBoundingClientRect().width;
        if (w) btn.classList.toggle('ts-compact', w < 320);
      }
    }
    decoratePostPage();
    dodgeFloating();
  }

  // Default spot: top-right (content.css). A platform whose posts have their own buttons there
  // names an element to sit beside (saveBeside), or asks to clear that corner (clearTopRight).
  // One whose top bar is out of reach puts the button into the post's own action row instead
  // (saveInRow: the element it follows, dressed in rowButtonClass), so the site's layout keeps
  // it in line at any width; failing that, in an element's free bottom-right corner (saveBelow).
  function placeBtn(c, btn) {
    let spot = null;
    try { spot = PAGE.saveInRow?.(c) || null; } catch { spot = null; }
    if (spot) {
      // The site's look, not SaveX's pill. Class and style may depend on the row (a site that is
      // part-way through a redesign draws two kinds of row).
      let cls = PAGE.rowButtonClass, css = PAGE.rowButtonStyle;
      try { if (typeof cls === 'function') cls = cls(spot); if (typeof css === 'function') css = css(spot); } catch { /* defaults */ }
      cls = `ts-inrow ${cls || ''}`.trim(); css = css || '';
      if (btn.className !== cls || btn.dataset.sxCss !== css) {
        btn.className = cls;
        btn.removeAttribute('style');
        if (css) btn.style.cssText = css;
        btn.dataset.sxCss = css;
      }
      if (spot.nextSibling !== btn) {
        spot.after(btn);
        for (const b of inRow) if (!b.isConnected) inRow.delete(b);
        inRow.add(btn);
      }
      rowStyle(spot.getRootNode());
      rowBtns.set(c, btn);
      if (btn.classList.contains('ts-icononly')) {
        // Icons are drawn bigger on a post's own page than in the feed: match the one beside it.
        const w = Math.round(spot.querySelector('svg')?.getBoundingClientRect().width || 0);
        if (w && btn.style.getPropertyValue('--ts-icon') !== w + 'px') btn.style.setProperty('--ts-icon', w + 'px');
      }
      return;
    }
    if (btn.classList.contains('ts-inrow')) { // the row went away: back to the post's corner
      btn.className = 'ts-btn';
      btn.removeAttribute('style');
      delete btn.dataset.sxCss;
      rowBtns.delete(c);
    }
    if (btn.parentElement !== c) c.appendChild(btn);
    const cr = c.getBoundingClientRect();
    if (!cr.width) return;
    const set = (top, right) => {
      top = Math.round(top) + 'px'; right = Math.round(right) + 'px';
      if (btn.style.top !== top) btn.style.top = top;
      if (btn.style.right !== right) btn.style.right = right;
    };
    let low = null;
    try { low = PAGE.saveBelow?.(c) || null; } catch { low = null; }
    const lr = low && low.getBoundingClientRect();
    if (lr && lr.width) return set(lr.bottom - cr.top - 28 - 14, cr.right - lr.right + 16);
    let anchor = null;
    try { anchor = PAGE.saveBeside?.(c) || null; } catch { anchor = null; }
    let ar = anchor && anchor.getBoundingClientRect();
    if ((!ar || !ar.width) && PAGE.clearTopRight) {
      // The leftmost of the site's controls in the corner (⋯, ✕, Follow), whatever the language.
      // Badges and other tiny marks inside the author's name aren't controls.
      for (const el of c.querySelectorAll('[role="button"], button, a[role="link"][aria-label]')) {
        if (el === btn || btn.contains(el) || el.closest('.ts-btn')) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 20 || r.top - cr.top > 70 || r.right < cr.right - 160 || r.width > 160) continue;
        if (!ar || !ar.width || r.left < ar.left) ar = r;
      }
    }
    // The corner spot: beside the anchor, or the stylesheet's default (top-right).
    const bw = btn.offsetWidth || 110;
    let top = ar?.width ? ar.top - cr.top + ar.height / 2 - 14 : 10;
    let right = ar?.width ? cr.right - ar.left + 8 : 52;
    // If that would cover the post's header text (a long name, a title), the button goes onto the
    // top-right corner of the post's photo or video instead.
    if (coversText(c, cr, { left: cr.right - right - bw, right: cr.right - right, top: cr.top + top, bottom: cr.top + top + 28 }, btn)) {
      const m = mainMedia(c, btn);
      if (m) return set(m.top - cr.top + 10, cr.right - m.right + 10);
    }
    if (!ar?.width) { btn.style.top = btn.style.right = ''; return; }
    set(top, right);
  }

  // Does the box overlap any text near the top of the post? Only the first ~110px are read, and
  // the answer is kept for a moment (decorate runs on every change to the page).
  const textCache = new WeakMap();
  function coversText(c, cr, box, btn) {
    const key = [box.left - cr.left, box.top - cr.top, cr.width].map(Math.round).join();
    const hit = textCache.get(c);
    if (hit && hit.key === key && Date.now() - hit.t < 1500) return hit.v;
    const v = readCovers(c, cr, box, btn);
    textCache.set(c, { key, v, t: Date.now() });
    return v;
  }
  function readCovers(c, cr, box, btn) {
    const walk = document.createTreeWalker(c, NodeFilter.SHOW_TEXT, {
      acceptNode: (t) => !t.nodeValue.trim() || btn.contains(t) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const range = document.createRange();
    let n = 0;
    for (let t; (t = walk.nextNode()) && n < 60; n++) {
      range.selectNodeContents(t);
      for (const r of range.getClientRects()) {
        if (r.top - cr.top > 110) return false; // past the header
        if (r.width && r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom) return true;
      }
    }
    return false;
  }

  // The post's biggest photo or video on screen (not a nested post's, not an avatar).
  function mainMedia(c, btn) {
    let best = null, area = 0;
    for (const m of c.querySelectorAll('img, video')) {
      if (btn.contains(m)) continue;
      const r = m.getBoundingClientRect();
      if (r.width < 120 || r.height < 80) continue;
      if (r.width * r.height > area) { best = r; area = r.width * r.height; }
    }
    return best;
  }

  // A button inside the site's action row may live in a shadow root, which content.css can't
  // reach: give each such root the few rules it needs (red icon, red on hover).
  const styledRoots = new WeakSet();
  function rowStyle(root) {
    if (styledRoots.has(root)) return;
    styledRoots.add(root);
    const s = document.createElement('style');
    s.textContent = '.ts-inrow{cursor:pointer;gap:4px;display:inline-flex;align-items:center;flex:none}.ts-inrow svg{width:16px;height:16px;flex:none;color:#ff0000}'
      + '.ts-inrow span{white-space:nowrap}.ts-inrow:hover{background:#ff0000!important;color:#fff!important}.ts-inrow:hover svg{color:#fff}'
      // A row of bare icons (X): a round icon button, as big as the icon beside it (--ts-icon), centred
      // on the row and taking no more room than that icon.
      + '.ts-icononly{display:inline-flex;align-items:center;justify-content:center;align-self:center;flex:none;'
      + 'width:calc(var(--ts-icon,19px) + 16px);height:calc(var(--ts-icon,19px) + 16px);margin:-8px -8px -8px 0;'
      + 'padding:0;border:0;border-radius:999px;background:transparent}'
      + '.ts-icononly svg{width:var(--ts-icon,19px);height:var(--ts-icon,19px)}.ts-icononly span{display:none}';
    (root.nodeType === Node.DOCUMENT_NODE ? root.head || root.documentElement : root).appendChild(s);
  }

  // Reels viewers (Facebook, Instagram) have a Like / Comment / Share column beside the video and
  // no post container: a round Save button sits at the top of that column.
  let rail = null;
  function railAnchor() {
    try { return PAGE.railAnchor?.(location) || null; } catch { return null; }
  }
  function decorateRail(anchor, code) {
    if (!anchor || !code || staleBar) { rail?.remove(); rail = null; return false; }
    if (!rail) {
      rail = document.createElement('button');
      rail.type = 'button';
      rail.className = 'sx-rail';
      rail.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); downloadCode(rail.dataset.code, { rescan: true }); });
    }
    if (!rail.isConnected) document.documentElement.appendChild(rail);
    const post = findPost(code);
    if (post) code = post.code;
    const st = status.get(code) || 'idle';
    if (rail.dataset.code !== code || rail.dataset.state !== st || !rail.innerHTML) {
      rail.dataset.code = code;
      rail.dataset.state = st;
      rail.innerHTML = st === 'done' ? ICONS.check : st === 'queued' ? ICONS.spin : st === 'error' ? ICONS.warn : ICONS.down;
      const n = post?.media?.length || 0;
      rail.title = `SaveX: ${st === 'done' ? 'Saved' : st === 'queued' ? 'Saving…' : st === 'error' ? 'Retry' : n > 1 ? `Save ${n} items` : `Save ${post?.media?.[0]?.kind || 'video'}`}`;
    }
    positionRail(anchor);
    return true;
  }
  function positionRail(anchor = railAnchor()) {
    if (!rail) return;
    const r = anchor?.getBoundingClientRect();
    if (!r?.width) { rail.style.display = 'none'; return; }
    rail.style.display = '';
    const left = Math.round(r.left + r.width / 2 - 20);
    // Just above the Like button; if the column has something there already (the creator's
    // picture, a Follow button), above that instead.
    let top = r.top - 40 - 14;
    for (let i = 0; i < 3; i++) {
      const hit = blockerAt(left + 20, top + 20) || blockerAt(left + 20, top + 4) || blockerAt(left + 20, top + 36);
      if (!hit) break;
      top = hit.top - 40 - 8;
    }
    rail.style.left = left + 'px';
    rail.style.top = Math.max(8, Math.round(top)) + 'px';
  }
  // A small control or picture of the site's at this point (not SaveX's, not a video or backdrop).
  function blockerAt(x, y) {
    if (y < 0 || y > innerHeight) return null;
    for (const el of document.elementsFromPoint(x, y)) {
      if (el === rail || rail.contains(el)) continue;
      const hit = el.closest('a, button, [role="button"], img, picture, svg') || el;
      const r = hit.getBoundingClientRect();
      if (r.width > 120 || r.height > 120 || hit.matches('video, html, body')) return null; // the video or the page behind
      return r;
    }
    return null;
  }
  let railFrame = 0;
  const railFollow = () => { if (rail && !railFrame) railFrame = requestAnimationFrame(() => { railFrame = 0; positionRail(); }); };
  window.addEventListener('scroll', railFollow, { passive: true, capture: true });
  window.addEventListener('resize', railFollow, { passive: true });
  setInterval(() => { if (PAGE?.railAnchor) scheduleDecorate(); }, 700); // the reel changes as you scroll

  // A post's own page may have no post container to put the button on (Instagram, logged
  // out); then a "Save post" button sits in the bottom-right corner instead.
  const inViewport = (el) => {
    if (!el?.isConnected) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight;
  };
  let pagePill = null;
  function decoratePostPage() {
    if (ui.saveButtons === 'off') { rail?.remove(); rail = null; pagePill?.remove(); pagePill = null; return; }
    let code = null;
    try { code = PAGE.postFromUrl?.(location) || null; } catch { code = null; }
    // A feed of full-screen videos (TikTok's For You) has no post address: the adapter names the
    // one on screen.
    let railCode = code;
    try { railCode = PAGE.railCode?.(location) || code; } catch { railCode = code; }
    if (decorateRail(railCode && railAnchor(), railCode)) { pagePill?.remove(); pagePill = null; return; }
    const post = code && findPost(code);
    if (post) code = post.code;
    // Show the floating Save pill whenever the post's inline Save button isn't visible on screen
    // (e.g. a logged-out post page, or a long text+image Reddit post whose action row is way below the fold).
    const inline = code && [...document.querySelectorAll('[data-ts-code]')].some(c => c.dataset.tsCode === code
      && inViewport(c.querySelector(':scope > .ts-btn') || rowBtns.get(c)));
    if (!post || !post.media?.length || inline) { pagePill?.remove(); pagePill = null; return; }
    if (!pagePill) {
      pagePill = document.createElement('button');
      pagePill.type = 'button';
      pagePill.className = 'sx-pbtn floating sx-postpill';
      pagePill.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); downloadCode(pagePill.dataset.code); });
    }
    if (!pagePill.isConnected) document.body.appendChild(pagePill);
    const st = status.get(code) || 'idle';
    if (pagePill.dataset.code !== code || pagePill.dataset.state !== st) {
      pagePill.dataset.code = code;
      pagePill.dataset.state = st;
      const n = post.media.length;
      const label = st === 'done' ? 'Saved' : st === 'queued' ? 'Saving…' : st === 'error' ? 'Retry saving' : `Save ${n > 1 ? n + ' items' : post.media[0].kind} with SaveX`;
      pagePill.innerHTML = `${st === 'done' ? ICONS.check : st === 'queued' ? ICONS.spin : st === 'error' ? ICONS.warn : ICONS.down}<span>${label}</span>`;
    }
  }

  async function downloadCode(code, { rescan = false } = {}) {
    let post = findPost(code);
    if (!post && rescan) {
      // Ask the page-side capture to read everything loaded so far once more, then look again.
      window.postMessage({ [TAG]: true, type: 'rescan' }, '*');
      toast('Reading this post…', 'info');
      for (let i = 0; i < 8 && !post; i++) { await new Promise(r => setTimeout(r, 400)); post = findPost(code); }
    }
    if (post) code = post.code;
    let ownPage = false; // this page's address is this post's
    try { ownPage = PAGE.postFromUrl?.(location) === code; } catch { ownPage = false; }
    if (!post && rescan && ownPage) {
      // Still nothing: let SaveX open this post's link by itself and read it there.
      status.set(code, 'queued'); scheduleDecorate();
      const r = await send({ type: 'saveLink', text: location.href });
      status.set(code, r && !r.error ? (r.queued ? 'queued' : 'done') : 'error'); scheduleDecorate();
      return toast(!r ? "SaveX didn't answer. Refresh the page and try again." : r.error ? r.error
        : r.queued ? `Queued ${r.queued} item${r.queued > 1 ? 's' : ''} from @${r.username}` : 'Already in your library (duplicate)', r && !r.error ? 'ok' : 'warn');
    }
    if (!post?.media?.length) return toast("This post's data hasn't loaded yet. Scroll a little and try again.", 'warn');
    status.set(code, 'queued'); scheduleDecorate();
    const res = await send({ type: 'downloadPost', post });
    if (!res) {
      status.set(code, 'error'); scheduleDecorate();
      if (extensionGone()) return showStale();
      return toast("SaveX didn't answer. Open its panel > Settings > Check for problems.", 'warn');
    }
    if (res.queued === 0) {
      status.set(code, res.duplicate ? 'done' : 'idle'); scheduleDecorate();
      toast(res.duplicate ? 'Already in your library (duplicate)' : 'Nothing to download', 'info');
    } else toast(`Queued ${res.queued} item${res.queued > 1 ? 's' : ''} from @${post.user.username}${res.resumed ? ' · downloads were paused, resumed them' : ''}`, 'ok');
  }

  // Hover + D downloads the post under the cursor.
  let hovered = null;
  document.addEventListener('mouseover', (e) => {
    const c = e.target.closest?.('[data-ts-code]');
    if (c) hovered = c;
  }, { passive: true });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'd' && e.key !== 'D') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.shiftKey && ['x', 'threads', 'bluesky', 'reddit', 'mastodon'].includes(PAGE?.platform)) {
      const rootCode = (() => { try { return PAGE.postFromUrl?.(location) || null; } catch { return null; } })();
      if (rootCode || posts.size) {
        e.preventDefault();
        send({ type: 'saveThread', platform: PAGE.platform, rootCode, posts: [...posts.values()] }).then((r) => {
          if (!r || r.error) toast(r?.error || 'No thread posts found on this page yet', 'warn');
          else toast(`Saved thread (${r.posts} posts, ${r.queued} new files)`, 'ok');
        });
        return;
      }
    }
    if (hovered?.isConnected && hovered.matches(':hover')) {
      e.preventDefault();
      downloadCode(hovered.dataset.tsCode);
    } else if (rail?.isConnected && rail.style.display !== 'none' && rail.dataset.code) {
      // A reels viewer: D saves the reel on screen.
      e.preventDefault();
      downloadCode(rail.dataset.code, { rescan: true });
    }
  });

  const domObserver = new MutationObserver(() => scheduleDecorate());
  function startDom() {
    domObserver.observe(document.body, { childList: true, subtree: true });
    scheduleDecorate();
  }
  if (document.body) startDom(); else document.addEventListener('DOMContentLoaded', startDom);
  // Shadow-DOM action rows (e.g. Reddit's <rpl-action-bar> and <shreddit-comment-action-row>)
  // hydrate and re-render outside document.body's MutationObserver, and scrolling changes whether
  // a tall post's inline button is on screen.
  let scrollDecoTimer = null;
  window.addEventListener('scroll', () => {
    if (scrollDecoTimer) return;
    scrollDecoTimer = setTimeout(() => { scrollDecoTimer = null; scheduleDecorate(); }, 180);
  }, { passive: true });
  setInterval(() => { if (!document.hidden && PAGE?.saveInRow) scheduleDecorate(); }, 1200);

  // ---------- Archive button on profile pages ----------
  // Sits in the profile header under the creator's name (the adapter finds the spot).
  // If the spot can't be found, it floats bottom-right, clear of the site's own buttons.
  const ARCHIVE_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/></svg>';
  let fab = null;        // the button
  let fabMenu = null;    // its menu (fixed-positioned, so card overflow can't clip it)
  let fabState = null;   // last status from the service worker
  let hideFab = false;   // true in Hunt windows, which only browse

  const profileUser = () => { try { return PAGE?.profileOf?.(location) || null; } catch { return null; } };

  function ensureFab() {
    if (!fab) {
      fab = document.createElement('button');
      fab.type = 'button';
      fab.className = 'sx-pbtn';
      fab.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggleFabMenu(); });
      fabMenu = document.createElement('div');
      fabMenu.className = 'sx-fab-menu';
      fabMenu.hidden = true;
      fabMenu.addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]');
        if (b) { e.stopPropagation(); fabAction(b.dataset.act); }
      });
      document.addEventListener('click', () => { if (fabMenu) fabMenu.hidden = true; });
      window.addEventListener('scroll', () => { if (fabMenu) fabMenu.hidden = true; }, { passive: true });
    }
    if (!fabMenu.isConnected) document.body.appendChild(fabMenu);
    placeFab();
    return fab;
  }

  // Put the button under the name in the profile header; React may re-render and drop it,
  // so this runs again whenever the page changes.
  function placeFab() {
    if (!fab || !fabState?.user) return;
    let anchor = null;
    try { anchor = PAGE.profileAnchor?.(fabState.user) || null; } catch { anchor = null; }
    if (anchor && !PAGE.profileAnchorExact) anchor = lineOf(anchor);
    if (anchor) {
      if (fab.previousElementSibling !== anchor || !fab.isConnected) anchor.insertAdjacentElement('afterend', fab);
      fab.classList.remove('floating');
    } else if (!fab.isConnected || !fab.classList.contains('floating')) {
      fab.classList.add('floating');
      document.body.appendChild(fab);
    }
    dodgeFloating();
  }

  // The whole line the name sits on (with its badges, handle, ⋯), so the button goes under that
  // line, never inside it between the name and its badge. Climbs from the name while the parent is
  // still one line high, and out of any row that lays its children side by side. The button
  // itself is left out of the measuring.
  function lineOf(anchor) {
    const restore = fab?.isConnected && fab.style.display;
    if (fab?.isConnected) fab.style.display = 'none';
    try {
      // One line of the name's type (a long name may wrap onto two).
      const acs = getComputedStyle(anchor);
      const line = parseFloat(acs.lineHeight) || (parseFloat(acs.fontSize) || 16) * 1.3;
      const h = Math.min(anchor.getBoundingClientRect().height, line * 1.25);
      if (!h) return anchor;
      let el = anchor;
      for (let i = 0; i < 6 && el.parentElement && el.parentElement !== document.body; i++) {
        const p = el.parentElement;
        if (p.matches('main, [role="main"], header, section, article')) break;
        const ph = p.getBoundingClientRect().height;
        const cs = getComputedStyle(p);
        const sideBySide = (/flex/.test(cs.display) && !cs.flexDirection.startsWith('column')) || /^inline/.test(cs.display);
        if (ph <= Math.max(h * 1.6, h + 14) || (sideBySide && ph <= h * 2.6)) el = p; else break;
      }
      return el;
    } finally {
      if (fab?.isConnected) fab.style.display = restore || '';
    }
  }

  // Floating buttons sit bottom-right, where some sites keep their own floating button
  // (compose, scroll-to-top). If one is under ours, lift ours just above it. The Save pill goes
  // first, then the Archive button, which also clears the pill.
  function dodgeFloating() {
    for (const el of [pagePill, fab]) if (el?.isConnected && el.classList.contains('floating')) liftAboveSite(el);
  }
  function liftAboveSite(el) {
    el.style.bottom = '';
    const r = el.getBoundingClientRect();
    if (!r.width) return;
    const vh = innerHeight;
    let top = Infinity;
    const xs = [0.04, 0.3, 0.5, 0.7, 0.96].map(f => r.left + r.width * f);
    const ys = [r.top + 3, r.top + r.height / 2, r.bottom - 3];
    for (const x of xs) for (const y of ys) {
      for (const hit of document.elementsFromPoint(x, y)) {
        if (hit === el || el.contains(hit) || hit.closest('.sx-fab-menu, .ts-toasts') || (el === pagePill && hit.closest('.sx-pbtn'))) continue;
        // Only the site's own pinned controls count, not page content scrolling past. Measure the
        // control itself (the outermost button-sized ancestor of the hit), not the bar, dock or
        // layer it sits in.
        let control = null;
        for (let n = hit; n && n !== document.body; n = n.parentElement) {
          const b = n.getBoundingClientRect();
          if (b.width > 160 || b.height > 160) break;
          control = n;
        }
        if (!control || !staysPut(control)) continue;
        top = Math.min(top, control.getBoundingClientRect().top);
      }
    }
    if (top < r.bottom) el.style.bottom = `${Math.round(vh - top + 12)}px`;
  }
  // Does this stay where it is while the page scrolls? Fixed or sticky, or outside every scrolling
  // area (Facebook keeps its Messenger dock out of the scrolling part of the page).
  function staysPut(n) {
    for (; n && n !== document.body; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.position === 'fixed' || cs.position === 'sticky') return true;
      if (/auto|scroll/.test(cs.overflowY) && n.scrollHeight > n.clientHeight) return false;
    }
    return document.scrollingElement.scrollHeight <= innerHeight;
  }
  window.addEventListener('resize', () => dodgeFloating(), { passive: true });

  function removeFab() {
    fab?.remove(); fabMenu?.remove();
    fab = null; fabMenu = null; fabState = null;
  }

  // On Reddit profiles, detect when the profile appears empty or curated/hidden so SaveX highlights
  // its one-click hidden history browser right on the profile header.
  function redditProfileLooksHidden() {
    if (PAGE?.platform !== 'reddit') return false;
    if (document.querySelector('shreddit-post, .thing[data-fullname^="t3_"]')) return false;
    const main = document.querySelector('main, [role="main"]') || document.body;
    const txt = (main?.textContent || '').slice(0, 4000);
    return /hasn't posted|nothing here|curated|hidden|keeps their posts/i.test(txt) || pageReady;
  }

  async function updateFab() {
    const user = profileUser();
    if (!user || hideFab || staleBar || !alive || !ui.archiveButton) { removeFab(); return; }
    const st = await send({ type: 'profileStatus', platform: PAGE.platform, username: user });
    if (!st || profileUser() !== user) return;
    const hiddenProfile = redditProfileLooksHidden();
    fabState = { ...st, user, hiddenProfile };
    ensureFab();
    const job = st.job;
    const running = job && (job.state === 'running' || job.state === 'queued');
    fab.classList.toggle('busy', !!running);
    fab.innerHTML = running
      ? `<span class="sx-fab-dot"></span><span>${job.state === 'queued' ? (st.waitingFor ? `Waiting for @${st.waitingFor}` : 'Starting…') : `Archiving · ${job.found} posts`}</span>`
      : hiddenProfile
        ? `${ARCHIVE_ICON}<span>Hidden history · SaveX</span>`
        : `${ARCHIVE_ICON}<span>${st.saved ? 'Sync' : 'Archive'} with SaveX</span>`;
    fab.title = running ? (job.state === 'queued' && st.waitingFor ? `Archives run one at a time. This starts when @${st.waitingFor} finishes.` : 'Archive in progress. Click for options.')
      : hiddenProfile ? `u/${user}'s profile appears curated or empty. Click to browse or archive hidden posts & comments.`
      : st.saved ? `Saved creator${st.lastSync ? ', last synced ' + new Date(st.lastSync).toLocaleString() : ''}. Click to save new posts.`
      : `Save @${user}'s photos and videos with SaveX`;
    dodgeFloating(); // the label changed width
  }

  function toggleFabMenu() {
    if (!fabMenu.hidden) { fabMenu.hidden = true; return; }
    const job = fabState?.job;
    const running = job && (job.state === 'running' || job.state === 'queued');
    const isReddit = PAGE?.platform === 'reddit';
    const redditItems = isReddit
      ? `<button data-act="browseHidden">Browse hidden history</button><button data-act="archiveHidden">Archive hidden posts &amp; comments</button>`
      : '';
    fabMenu.innerHTML = running
      ? (job.state === 'queued'
        ? `<div class="sx-fab-head">${fabState?.waitingFor ? `Waiting for @${fabState.waitingFor}` : 'Starting'}</div><button data-act="stop" class="danger">Cancel this archive</button>`
        : `${!job.headless ? '<button data-act="show">Show archive window</button>' : ''}<button data-act="stop" class="danger">Stop archiving</button>`)
      : `<div class="sx-fab-head">${fabState?.saved ? 'Save new posts from' : 'Archive'} ${isReddit ? 'u/' : '@'}${fabState?.user || ''}</div>
         ${fabState?.hiddenProfile ? redditItems : ''}
         <button data-act="all">All media</button><button data-act="image">Photos only</button><button data-act="video">Videos only</button>
         ${!fabState?.hiddenProfile ? redditItems : ''}
         ${job?.state === 'done' ? `<div class="sx-fab-note">Last run: ${job.found} posts, ${job.queued} new files</div>` : ''}`;
    fabMenu.hidden = false;
    // Open below the button, kept on screen.
    const r = fab.getBoundingClientRect();
    const w = fabMenu.offsetWidth, h = fabMenu.offsetHeight;
    fabMenu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
    fabMenu.style.top = (r.bottom + h + 8 > window.innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6) + 'px';
  }

  async function fabAction(act) {
    fabMenu.hidden = true;
    const user = fabState?.user;
    if (!user) return;
    if (act === 'stop') { await send({ type: 'cancelJob', jobId: fabState.job.id }); toast(`Stopped archiving @${user}`); return updateFab(); }
    if (act === 'show') { send({ type: 'focusJob', jobId: fabState.job.id }); return; }
    if (act === 'browseHidden') {
      await send({ type: 'openRedditBrowser', username: user });
      toast(`Opening hidden history for u/${user} in SaveX…`, 'ok');
      return;
    }
    if (act === 'archiveHidden') {
      const r = await send({ type: 'startArchive', options: { username: user, platform: 'reddit', kinds: { image: true, video: true, gif: true }, incremental: true, save: true, includeHidden: true, exportLog: true } });
      if (!r || r.error) return toast(r?.error || "SaveX didn't answer.", 'warn');
      toast(`Archiving hidden posts & comments for u/${user}…`, 'ok');
      return updateFab();
    }
    const kinds = act === 'image' ? { image: true, video: false, gif: true } : act === 'video' ? { image: false, video: true, gif: false } : { image: true, video: true, gif: true };
    const r = await send({ type: 'startArchive', options: { username: user, platform: PAGE.platform, kinds, incremental: true, save: true } });
    if (!r || r.error) return toast(r?.error || "SaveX didn't answer. Refresh the page and try again.", 'warn');
    if (r.job?.state === 'error') toast(`Couldn't start: ${r.job.result}`, 'warn');
    else if (r.waitingFor) toast(`Queued. Archives run one at a time; this starts when @${r.waitingFor} finishes.`, 'ok');
    else toast(`Archiving @${user} in a small window. Files you already have are skipped.`, 'ok');
    updateFab();
  }

  // Single-page sites change profiles without reloading: watch the address, and re-place
  // the button whenever the page re-renders.
  // Wait until the site has finished building the page: touching it earlier makes React
  // throw away and rebuild its own HTML (hydration error #418).
  let pageReady = false;
  const markReady = () => setTimeout(() => { pageReady = true; }, 1500);
  if (document.readyState === 'complete') markReady(); else window.addEventListener('load', markReady, { once: true });
  let lastPath = null;
  setInterval(() => {
    if (!pageReady) return;
    if (location.pathname !== lastPath) { lastPath = location.pathname; removeFab(); updateFab(); }
  }, 800);
  setInterval(() => { if (fab) updateFab(); }, 3000);
  let placeTimer = null;
  new MutationObserver(() => {
    if (!fab || !fabState || placeTimer || (fab.isConnected && !fab.classList.contains('floating'))) return;
    placeTimer = setTimeout(() => { placeTimer = null; placeFab(); }, 300); // throttled
  }).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- toasts & automation HUD ----------
  let toastHost = null;
  function ensureHost() {
    if (toastHost?.isConnected) return toastHost;
    toastHost = document.createElement('div');
    toastHost.className = 'ts-toasts';
    document.documentElement.appendChild(toastHost);
    return toastHost;
  }
  function toast(text, tone = 'info') {
    const el = document.createElement('div');
    el.className = `ts-toast ts-${tone}`;
    el.textContent = text;
    ensureHost().appendChild(el);
    setTimeout(() => el.classList.add('ts-out'), 2800);
    setTimeout(() => el.remove(), 3300);
  }

  let hud = null;
  function setHud(text) {
    if (!text) { hud?.remove(); hud = null; return; }
    if (!hud) {
      hud = document.createElement('div');
      hud.className = 'ts-hud';
      hud.innerHTML = '<span class="ts-dot"></span><span class="ts-hud-text"></span><button type="button">Stop</button>';
      hud.querySelector('button').addEventListener('click', () => { stopRequested = true; });
      document.documentElement.appendChild(hud);
    }
    hud.querySelector('.ts-hud-text').textContent = text;
  }

  // ---------- auto-scroll engine ----------
  let stopRequested = false;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const jitter = (base) => base * (0.75 + Math.random() * 0.6);

  async function autoScroll({ maxSteps, label, check, onHiddenStall }) {
    stopRequested = false;
    let idle = 0, hiddenIdle = 0, lastCount = posts.size, lastHeight = 0;
    for (let step = 1; step <= maxSteps; step++) {
      if (stopRequested) return 'stopped';
      window.scrollBy({ top: Math.round(window.innerHeight * 0.92), behavior: 'smooth' });
      await sleep(jitter(1400));
      await flush();
      const h = document.documentElement.scrollHeight;
      const stalled = posts.size === lastCount && h === lastHeight;
      if (stalled && document.hidden) {
        // Hidden pages stop lazy-loading; that's not the end of the profile. Wait instead.
        hiddenIdle++;
        if (hiddenIdle === 12) onHiddenStall?.();
        if (hiddenIdle > 300) return 'hidden';
        step--;
        await sleep(3000);
        continue;
      }
      hiddenIdle = 0;
      if (stalled) idle++; else idle = 0;
      lastCount = posts.size; lastHeight = h;
      setHud(`${label} · step ${step} · ${posts.size} posts seen`);
      if (check) {
        const verdict = await check(step);
        if (verdict) return verdict;
      }
      if (idle >= 6) {
        // Nudge: scroll up a bit and back to retrigger lazy-loading before giving up.
        window.scrollBy({ top: -600 }); await sleep(800);
        window.scrollTo({ top: document.documentElement.scrollHeight });
        await sleep(jitter(2200)); await flush();
        if (posts.size === lastCount) return 'end';
        idle = 0; lastCount = posts.size;
      }
    }
    return 'limit';
  }

  // Facebook's capture looks some videos' addresses up separately; an archive waits for those
  // before it ends (other sites never report any).
  let lookupsPending = 0;
  window.addEventListener('message', (e) => {
    if (e.source === window && e.data?.[TAG] && e.data.type === 'lookups') lookupsPending = e.data.pending;
  });
  async function lookupsDone(label) {
    window.postMessage({ [TAG]: true, type: 'lookupStatus' }, '*');
    await sleep(300);
    for (const end = Date.now() + 120e3; lookupsPending && Date.now() < end;) {
      setHud(`${label} · fetching ${lookupsPending} video${lookupsPending === 1 ? '' : 's'}`);
      await sleep(1000);
    }
    await sleep(300); // the last posts' message
  }

  async function runMode() {
    scheduleDecorate();
    flush();
    const mode = await send({ type: 'hello', url: location.href });
    if (!mode?.mode) return;
    // Give the page a moment to render its first batch.
    await sleep(2500);
    await flush();

    if (mode.mode === 'hunt') {
      hideFab = true; removeFab();
      const step = mode.step;
      const label = `Hunting · ${step.label}`;
      const result = await autoScroll({
        maxSteps: step.depth || 15,
        label,
        check: async () => {
          const s = await send({ type: 'huntStatus' });
          if (!s?.running || s.stepId !== step.id) return 'cancelled';
          setHud(`${label} · ${s.fresh} new · ${s.matches} match${s.matches === 1 ? '' : 'es'}`);
          if (s.staleStreak >= 30) return 'stale'; // nothing new here, move on
          if (step.kind === 'lead' && step.maxPosts && s.leadFound >= step.maxPosts) return 'max';
          return null;
        },
        onHiddenStall: () => send({ type: 'needVisible', hunt: true }),
      });
      await flush();
      setHud(null);
      if (result !== 'cancelled') send({ type: 'huntStepDone', stepId: step.id, result });
    }

    if (mode.mode === 'archive') {
      const job = mode.job;
      const label = `Archiving @${job.username}${mode.phase === 'replies' ? ' (replies)' : ''}`;
      window.postMessage({ [TAG]: true, type: 'lookupAll' }, '*'); // nothing plays out of sight
      const result = await autoScroll({
        maxSteps: job.maxSteps || 400,
        label,
        check: async () => {
          const s = await send({ type: 'jobStatus', jobId: job.id });
          if (!s || s.state === 'cancelled') return 'cancelled';
          if (s.found) setHud(`${label} · ${s.found} posts · ${s.queued} files queued`);
          if (job.maxPosts && s.found >= job.maxPosts) return 'max';
          if (job.incremental && s.knownStreak >= 8) return 'caught-up';
          return null;
        },
        onHiddenStall: () => send({ type: 'needVisible', jobId: job.id }),
      });
      if (result !== 'cancelled') await lookupsDone(label);
      await flush();
      setHud(null);
      send({ type: 'archivePhaseDone', jobId: job.id, phase: mode.phase, result });
    }
  }

  if (document.readyState === 'complete') runMode();
  else window.addEventListener('load', runMode, { once: true });
})();
