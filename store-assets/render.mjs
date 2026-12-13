// Chrome Web Store images for SaveX: node store-assets/render.mjs  (Node 18+, Microsoft Edge or Chrome).
//
// The screenshots show the real side panel (src/app: its own HTML, CSS and code), running in a plain page
// with a stand-in for the chrome.* APIs and a sample library (stub-chrome.js, stub-db.js). Each image is
// composed around it, saved by a headless browser at the exact size the store asks for, then made a
// 24-bit PNG without alpha (by PowerShell on Windows). Output: store-assets/out/.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'store-assets', 'out');
fs.mkdirSync(out, { recursive: true });

const browser = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(p => fs.existsSync(p));
if (!browser) throw new Error('Needs Microsoft Edge or Google Chrome');

const PORT = 8899, BASE = `http://127.0.0.1:${PORT}`;

// ---------------------------------------------------------------- the real panel, with the stand-ins
function panelPage() {
  const html = fs.readFileSync(path.join(root, 'src/app/app.html'), 'utf8');
  const head = `
  <script type="importmap">{ "imports": { "${BASE}/src/lib/db.js": "/store-assets/stub-db.js" } }</script>
  <script>localStorage.setItem('ts:tab', JSON.stringify(new URLSearchParams(location.search).get('tab') || 'library'));</script>
  <script src="/store-assets/stub-chrome.js"></script>
  <style>::-webkit-scrollbar { display: none; }</style>`;
  return html
    .replace('<head>', `<head><base href="/src/app/">${head}`)
    .replace('<script type="module" src="app.js"></script>', '<script type="module" src="/src/app/app.js"></script>');
}

// ---------------------------------------------------------------- the store images
const css = `
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; }
  body { font-family: "Segoe UI", system-ui, sans-serif; color: #fff;
    background: radial-gradient(1200px 700px at 85% 40%, rgba(255,0,0,.16), transparent 60%), radial-gradient(900px 600px at 0% 100%, rgba(255,40,40,.08), transparent 60%), #0a0a0d; }
  .brand { display: flex; align-items: center; gap: 14px; }
  .brand img { border-radius: 22%; box-shadow: 0 10px 40px rgba(255,0,0,.25); }
  .brand b { font-weight: 800; letter-spacing: -.02em; }
  h1 { font-weight: 800; letter-spacing: -.03em; line-height: 1.05; margin: 0; }
  p { color: #b9b9c2; line-height: 1.5; margin: 0; }
  ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
  li { color: #e6e6ea; padding-left: 26px; position: relative; font-size: 18px; }
  li::before { content: ""; position: absolute; left: 0; top: .5em; width: 10px; height: 10px; border-radius: 3px; background: #ff1f1f; box-shadow: 0 0 12px rgba(255,0,0,.7); }
  .frame { border-radius: 16px; overflow: hidden; background: #000; border: 1px solid #26262c; box-shadow: 0 30px 80px rgba(0,0,0,.6), 0 0 0 1px rgba(255,255,255,.03); }
  .frame iframe { border: 0; display: block; width: 100%; height: 100%; }
`;

function screenshot({ tab, title, text, points }) {
  return `<!doctype html><meta charset="utf-8"><style>${css}
    .left { position: absolute; left: 80px; top: 0; bottom: 0; width: 600px; display: flex; flex-direction: column; justify-content: center; gap: 26px; }
    h1 { font-size: 52px; } p { font-size: 20px; }
    .frame { position: absolute; right: 80px; top: 50px; width: 440px; height: 700px; }
  </style>
  <div class="left">
    <div class="brand"><img src="/icons/icon128.png" width="52" height="52"><b style="font-size:26px">SaveX</b></div>
    <h1>${title}</h1><p>${text}</p><ul>${points.map(p => `<li>${p}</li>`).join('')}</ul>
  </div>
  <div class="frame"><iframe src="/store-assets/panel.html?tab=${tab}"></iframe></div>`;
}

const pages = {
  'screenshot-1-library': { size: [1280, 800], html: screenshot({
    tab: 'library', title: 'Every post you scroll past, in one library',
    text: 'Photos, carousels and videos from the posts you see, at full quality.',
    points: ['Save a post in one click, or press D', 'Filter by type, search captions and creators', 'Save from a link, or right-click any post'] }) },
  'screenshot-2-rules': { size: [1280, 800], html: screenshot({
    tab: 'rules', title: 'Rules decide what saves itself',
    text: 'Turn on auto-save and SaveX keeps what you care about as you browse.',
    points: ['By type, keywords, likes and age', 'Allow or block creators', 'Duplicates skipped, even re-uploads'] }) },
  'screenshot-3-archive': { size: [1280, 800], html: screenshot({
    tab: 'archive', title: 'Archive a whole profile',
    text: 'Save a creator\u2019s posts in the background. Running it again only fetches what\u2019s new.',
    points: ['Pick photos, videos or both', 'Keep favourite creators in sync', 'Runs out of the way in its own window'] }) },
  'screenshot-4-activity': { size: [1280, 800], html: screenshot({
    tab: 'activity', title: 'Neat folders, no duplicates',
    text: 'Files land in Downloads/SaveX, by site and creator, named by date.',
    points: ['Choose your own folder and file names', 'Reddit videos saved with sound', 'Already-saved files are skipped'] }) },

  'promo-small-440x280': { size: [440, 280], html: `<!doctype html><meta charset="utf-8"><style>${css}
    body { display: flex; flex-direction: column; justify-content: center; padding: 0 34px; gap: 14px; }
  </style>
  <div class="brand"><img src="/icons/icon128.png" width="72" height="72"><b style="font-size:44px">SaveX</b></div>
  <p style="font-size:19px;color:#e6e6ea;font-weight:600">Save photos and videos from your feeds</p>
  <p style="font-size:13px">From a link, or as you scroll</p>` },

  'promo-marquee-1400x560': { size: [1400, 560], html: `<!doctype html><meta charset="utf-8"><style>${css}
    .left { position: absolute; left: 90px; top: 0; bottom: 0; width: 700px; display: flex; flex-direction: column; justify-content: center; gap: 22px; }
    .frame { position: absolute; right: 110px; top: 40px; width: 420px; height: 600px; }
  </style>
  <div class="left">
    <div class="brand"><img src="/icons/icon128.png" width="96" height="96"><b style="font-size:76px">SaveX</b></div>
    <h1 style="font-size:40px">Save photos and videos from your feeds</h1>
    <p style="font-size:20px">Auto-save rules, whole-profile archives, no duplicates.</p>
  </div>
  <div class="frame"><iframe src="/store-assets/panel.html?tab=library"></iframe></div>` },
};

// ---------------------------------------------------------------- serve, capture, convert
const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.json': 'application/json', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  if (url === '/store-assets/panel.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(panelPage()); }
  const page = url.match(/^\/store-assets\/page\/(.+)$/)?.[1];
  if (page && pages[page]) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(pages[page].html); }
  const file = path.join(root, url);
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1');

const profile = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'savex-store-'));
try {
  for (const [name, { size: [w, h] }] of Object.entries(pages)) {
    const raw = path.join(out, `${name}.raw.png`);
    // (async: this same process serves the pages the browser loads)
    await promisify(execFile)(browser, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', `--user-data-dir=${profile}`,
      `--window-size=${w},${h}`, '--virtual-time-budget=8000', `--screenshot=${raw}`, `${BASE}/store-assets/page/${name}`], { timeout: 60e3 });
    // 24-bit PNG, no alpha (what the store asks for), at exactly w x h.
    execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Drawing;
      $s = [System.Drawing.Image]::FromFile('${raw}'); $b = New-Object System.Drawing.Bitmap ${w}, ${h}, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb);
      $g = [System.Drawing.Graphics]::FromImage($b); $g.DrawImage($s, 0, 0, ${w}, ${h}); $g.Dispose(); $s.Dispose();
      $b.Save('${path.join(out, name + '.png')}', [System.Drawing.Imaging.ImageFormat]::Png); $b.Dispose()`]);
    fs.rmSync(raw);
    console.log(`${name}.png  ${w}x${h}`);
  }
} finally {
  server.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
