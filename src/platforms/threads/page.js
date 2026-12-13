// Threads adapter, page decoration side (isolated world). Tells the shared content script
// where posts are in the page and which post each one is, so it can add the Save button.
// Runs before src/content/content.js.
(() => {
// The post's Like / Comment / Repost / Share row: its buttons are about one icon high, with an icon
// (photos in a carousel are buttons too, but much taller). Found by shape, so it works in any
// language. The Save button follows the row's last item (Share).
const CONTAINER = '[data-pressable-container]';
function shareSpot(el) {
  const btns = [...el.querySelectorAll('[role="button"]')].filter((b) => {
    if (b.closest(CONTAINER) !== el || !b.querySelector('svg')) return false;
    const r = b.getBoundingClientRect();
    return r.height >= 24 && r.height <= 48;
  });
  const last = btns.pop();
  if (!last) return null;
  for (let row = last.parentElement; row && row !== el; row = row.parentElement) {
    const items = btns.filter(b => row.contains(b));
    if (items.length < 2) continue;
    // All on one line: this is the row.
    const top = last.getBoundingClientRect().top;
    if (items.some(b => Math.abs(b.getBoundingClientRect().top - top) > 6)) return null;
    let spot = last;
    while (spot.parentElement !== row) spot = spot.parentElement;
    return spot;
  }
  return null;
}

globalThis.SaveXPage = {
  platform: 'threads',
  // Save sits in the action row as one more icon, always in view.
  saveInRow: shareSpot,
  rowButtonClass: 'ts-icononly',
  rowButtonStyle: 'margin: 0;',
  // Outer element of each post in the feed.
  postSelector: '[data-pressable-container]',
  // Quoted posts are nested post containers; the button belongs on the outer one.
  isNested: (el) => !!el.parentElement?.closest('[data-pressable-container]'),
  // Username if this page is someone's profile (/@name, /@name/replies, /media, /reposts).
  profileOf(loc) {
    const m = loc.pathname.match(/^\/@([A-Za-z0-9._]+)\/?(?:replies|media|reposts)?\/?$/);
    return m ? m[1] : null;
  },
  // Where the profile's Archive button goes: right after the @handle under the display name.
  // Found by its text, so it works in any language. The same handle also appears as a link
  // in the sticky top bar and in every post, so those are skipped. (The whole app sits in a
  // position:fixed shell, so only *sticky* ancestors mean "top bar".)
  profileAnchor(username) {
    const want = username.toLowerCase();
    const inPost = (el) => el.closest('[data-pressable-container], a[href*="/post/"]');
    const inTopBar = (el) => {
      for (let a = el; a && a !== document.body; a = a.parentElement) {
        if (getComputedStyle(a).position === 'sticky') return true;
      }
      return false;
    };
    // When the display name is the handle too ("NASA" / "nasa"), both match: the handle is the
    // one in smaller type, under the name.
    let best = null, size = Infinity;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeValue.trim().toLowerCase() !== want) continue;
      const el = node.parentElement;
      if (!el || el.closest('.sx-pbtn, a, [role="link"]') || inPost(el) || inTopBar(el) || !el.getClientRects().length) continue;
      // Climb to the element that is the handle's own line (not a tiny inner span).
      let line = el;
      while (line.parentElement && line.parentElement.textContent.trim().toLowerCase() === want) line = line.parentElement;
      const fs = parseFloat(getComputedStyle(el).fontSize) || 0;
      if (fs < size) { best = line; size = fs; }
    }
    return best;
  },
  // On a post's own page: the post's code (used when the page has no post container).
  postFromUrl: (loc) => (loc.pathname.match(/^\/@[^/]+\/post\/([A-Za-z0-9_-]+)/) || [])[1] || null,
  // The post's shortcode, read from its timestamp link (/@user/post/CODE).
  keyOf(el) {
    const rx = /^\/@[^/]+\/post\/([A-Za-z0-9_-]+)\/?$/;
    let first = null;
    for (const a of el.querySelectorAll('a[href*="/post/"]')) {
      const m = (a.getAttribute('href') || '').match(rx);
      if (!m) continue;
      if (a.querySelector('time')) return m[1];
      if (!first) first = m[1];
    }
    return first;
  },
};
})();
