// Runs first on every page, but only once you let SaveX run on every site (Settings > Any site), so that
// scan.js finds a player's stream: it keeps the address of every stream playlist (.m3u8, .mpd) and media
// file the page downloads. The browser's own list of downloads (Resource Timing) holds only the first 250,
// and a playing video fills it with its pieces. Nothing leaves the page; scan.js reads it when asked.
(() => {
  if (window.__savexSeen) return;
  const seen = window.__savexSeen = [];
  const RX = /\.(m3u8|mpd|mp4|m4v|webm|mov|mkv|mp3|m4a|aac|ogg|opus|wav|flac)(?:$|[?#])/i;
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (RX.test(e.name.split(/[?#]/)[0]) && !seen.includes(e.name)) { seen.push(e.name); if (seen.length > 500) seen.shift(); }
      }
    }).observe({ type: 'resource', buffered: true });
  } catch { /* an old browser: scan.js still has the page's own list */ }
})();
