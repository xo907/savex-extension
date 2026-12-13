// Upgraded self-contained Offline Gallery HTML builder.
// Features: platform/creator/media-type/NSFW/sort filters, full-text caption search, lightbox viewer,
// and client-side Web Crypto `.sxe` decryption (SXE1 format from src/lib/sxe.js) so encrypted files
// can be unlocked offline right in the browser without any server.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeJson = (v) => JSON.stringify(v).replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');

/**
 * Builds a single-file offline gallery HTML document for saved files.
 * `files`: records from IndexedDB `files` store ({ path, postId, platform, username, kind, nsfw, size, savedAt })
 * `posts`: Map<postId, postRecord>
 */
export function buildGalleryHtml(name, files, posts) {
  const rel = (p) => '../../' + String(p || '').split('/').map(encodeURIComponent).join('/');
  const items = (files || []).map((f) => {
    const p = posts?.get?.(f.postId) || {};
    const path = String(f.path || '');
    const encrypted = path.toLowerCase().endsWith('.sxe');
    return {
      path,
      src: rel(path),
      name: path.split('/').pop() || path,
      platform: f.platform || p.platform || 'web',
      username: f.username || p.user?.username || 'unknown',
      kind: f.kind || 'image',
      encrypted,
      nsfw: !!(f.nsfw || p.sensitive),
      size: Number(f.size) || 0,
      takenAt: p.takenAt || f.savedAt || 0,
      caption: (p.caption || '').slice(0, 600),
      alt: p.altText || '',
      url: p.url || '',
    };
  });

  const hasEncrypted = items.some(i => i.encrypted);
  const title = name === 'all' ? 'SaveX Gallery' : `@${name} · SaveX Gallery`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{color-scheme:dark;--bg:#070709;--card:#111115;--card2:#1a1a21;--line:#23232c;--fg:#f4f4f6;--fg2:#c4c4cf;--mute:#7e7e8c;--acc:#ff2d2d;--acc2:#ff4d4d}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
header{position:sticky;top:0;z-index:10;padding:14px 20px;background:rgba(7,7,9,.92);backdrop-filter:blur(14px);border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:10px;align-items:center}
h1{margin:0;font-size:17px;font-weight:800;letter-spacing:-.01em}
.sub{color:var(--mute);font-size:12.5px}
.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-left:auto}
select,input[type="search"],input[type="password"]{height:34px;padding:0 10px;border-radius:9px;border:1px solid var(--line);background:var(--card);color:var(--fg);font:inherit;font-size:13px}
input[type="search"]{min-width:200px}
.btn{height:34px;padding:0 12px;border:1px solid var(--line);border-radius:9px;background:var(--card2);color:var(--fg);font:600 12.5px/1 system-ui,sans-serif;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.btn:hover{background:#252530}.btn.primary{background:var(--acc);border-color:var(--acc);color:#fff}.btn.primary:hover{background:var(--acc2)}
.sxe-bar{padding:10px 20px;background:#120d10;border-bottom:1px solid #351b22;display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:13px}
.sxe-bar[hidden]{display:none}
.sxe-bar small{color:var(--fg2)}
main{columns:270px;column-gap:14px;padding:18px 20px 64px}
figure{break-inside:avoid;margin:0 0 14px;background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;position:relative}
figure.blur .media-wrap img,figure.blur .media-wrap video{filter:blur(22px) brightness(.7);transform:scale(1.06)}
figure.blur:hover .media-wrap img,figure.blur:hover .media-wrap video{filter:none;transform:none}
.media-wrap{position:relative;cursor:pointer;overflow:hidden;background:#000}
.media-wrap img,.media-wrap video{display:block;width:100%;height:auto;transition:filter .2s,transform .2s}
.media-wrap audio{display:block;width:100%;padding:12px}
.locked-box{padding:36px 16px;text-align:center;color:var(--mute);display:flex;flex-direction:column;align-items:center;gap:8px}
.locked-box b{color:var(--fg);font-size:13px}.locked-box small{font-size:11.5px;word-break:break-all}
.badges{position:absolute;top:8px;left:8px;display:flex;gap:5px;pointer-events:none}
.b{padding:2px 7px;border-radius:6px;background:rgba(0,0,0,.76);color:#fff;font-size:11px;font-weight:700}
.b.nsfw{background:var(--acc)}.b.enc{background:#5b21b6}
figcaption{padding:10px 12px;display:flex;flex-wrap:wrap;gap:4px 8px;align-items:baseline}
figcaption a{color:var(--acc);text-decoration:none;font-weight:700;font-size:13px}
figcaption .meta{color:var(--mute);font-size:11.5px}
figcaption p{margin:4px 0 0;width:100%;color:var(--fg2);font-size:12.5px;white-space:pre-wrap;word-break:break-word;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.empty{text-align:center;padding:64px 20px;color:var(--mute)}
.more-wrap{padding:0 20px 48px;text-align:center}
/* Lightbox */
.lb{position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.94);display:flex;flex-direction:column}
.lb[hidden]{display:none}
.lb-top{display:flex;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid var(--line)}
.lb-title{min-width:0;flex:1}.lb-title b{display:block;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.lb-title small{color:var(--mute);font-size:12px}
.lb-stage{flex:1;min-height:0;display:grid;place-items:center;position:relative;overflow:hidden;padding:12px}
.lb-stage img,.lb-stage video{max-width:100%;max-height:100%;object-fit:contain;border-radius:8px}
.lb-stage.zoom{overflow:auto;place-items:start center}.lb-stage.zoom img{max-width:none;max-height:none;cursor:zoom-out}
.lb-nav{position:absolute;top:50%;transform:translateY(-50%);width:42px;height:42px;border-radius:50%;border:1px solid var(--line);background:rgba(17,17,21,.85);color:#fff;font-size:20px;cursor:pointer}
.lb-nav.prev{left:14px}.lb-nav.next{right:14px}.lb-nav[hidden]{display:none}
.lb-cap{padding:10px 18px 14px;border-top:1px solid var(--line);color:var(--fg2);font-size:13px;max-height:110px;overflow:auto;white-space:pre-wrap}
</style>
</head>
<body>
<header>
  <div>
    <h1>${esc(title)}</h1>
    <div class="sub" id="summary"></div>
  </div>
  <div class="controls">
    <select id="fPlat" aria-label="Platform"><option value="">All platforms</option></select>
    <select id="fUser" aria-label="Creator"><option value="">All creators</option></select>
    <select id="fKind" aria-label="Media type">
      <option value="">All media</option>
      <option value="image">Photos</option>
      <option value="video">Videos</option>
      <option value="gif">GIFs</option>
      <option value="audio">Audio</option>
      ${hasEncrypted ? '<option value="encrypted">Encrypted (.sxe)</option>' : ''}
    </select>
    <select id="fNsfw" aria-label="NSFW">
      <option value="blur">Blur 18+</option>
      <option value="show">Show 18+</option>
      <option value="hide">Hide 18+</option>
      <option value="only">18+ only</option>
    </select>
    <select id="fSort" aria-label="Sort">
      <option value="new">Newest</option>
      <option value="old">Oldest</option>
      <option value="user">Creator</option>
      <option value="size">Largest</option>
    </select>
    <input id="q" type="search" placeholder="Search captions, @creators…">
    ${hasEncrypted ? '<button class="btn" id="toggleSxe" type="button">Unlock .sxe</button>' : ''}
  </div>
</header>

<section class="sxe-bar" id="sxeBar" ${hasEncrypted ? '' : 'hidden'}>
  <strong>Encrypted files (.sxe):</strong>
  <input id="sxePw" type="password" placeholder="SaveX password" autocomplete="off">
  <button class="btn primary" id="sxeUnlock" type="button">Unlock</button>
  <button class="btn" id="sxePickFolder" type="button" title="Pick your Downloads/SaveX folder if opened over file://">Load .sxe folder…</button>
  <input id="sxeFolderInput" type="file" webkitdirectory multiple hidden>
  <small id="sxeStatus">Password stays in this tab only — nothing is sent anywhere.</small>
</section>

<main id="grid"></main>
<div class="empty" id="empty" hidden>No files match this filter.</div>
<div class="more-wrap"><button class="btn" id="moreBtn" type="button" hidden>Show more</button></div>

<div class="lb" id="lb" hidden role="dialog" aria-label="Media viewer">
  <div class="lb-top">
    <div class="lb-title"><b id="lbTitle"></b><small id="lbSub"></small></div>
    <a class="btn" id="lbDl" download hidden>Download decrypted</a>
    <a class="btn" id="lbOrig" target="_blank" rel="noreferrer" hidden>Original ↗</a>
    <button class="btn" id="lbClose" type="button">Close (Esc)</button>
  </div>
  <div class="lb-stage" id="lbStage"></div>
  <button class="lb-nav prev" id="lbPrev" type="button">‹</button>
  <button class="lb-nav next" id="lbNext" type="button">›</button>
  <div class="lb-cap" id="lbCap" hidden></div>
</div>

<script>
const ITEMS = ${safeJson(items)};
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtBytes = (b) => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b >= 1e3 ? Math.round(b / 1e3) + ' KB' : (b ? b + ' B' : '');

// ---- Built-in SXE1 decryptor (matches src/lib/sxe.js: PBKDF2-SHA256 + HKDF-SHA256 + AES-256-GCM) ----
const SXE = {
  enc: new TextEncoder(), dec: new TextDecoder(), HEAD: 46, TAG: 16,
  INFO: new TextEncoder().encode('savex sxe1 file'),
  pw: '', keys: new Map(), unlocked: new Map(), localFiles: new Map(),
  u32: (b, a) => ((b[a] << 24) | (b[a + 1] << 16) | (b[a + 2] << 8) | b[a + 3]) >>> 0,
  put32: (b, a, v) => { b[a] = v >>> 24; b[a + 1] = v >>> 16; b[a + 2] = v >>> 8; b[a + 3] = v; },
  nonce(idx, flag) { const n = new Uint8Array(12); this.put32(n, 0, Math.floor(idx / 4294967296)); this.put32(n, 4, idx >>> 0); this.put32(n, 8, flag); return n; },
  infoNonce() { const n = new Uint8Array(12).fill(0xff); this.put32(n, 8, 2); return n; },
  readHead(b) {
    if (b.length < this.HEAD || this.dec.decode(b.subarray(0, 4)) !== 'SXE1' || b[4] !== 1) return null;
    return { rounds: this.u32(b, 6), salt: b.slice(10, 26), fileSalt: b.slice(26, 42), infoLen: this.u32(b, 42), chunkLog: b[5] };
  },
  async baseKey(password, salt, rounds) {
    const k = rounds + ':' + Array.from(salt, x => x.toString(16).padStart(2, '0')).join('');
    if (this.keys.has(k)) return this.keys.get(k);
    const raw = await crypto.subtle.importKey('raw', this.enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, raw, 256);
    const hk = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    this.keys.set(k, hk);
    return hk;
  },
  async decryptBlob(blob, password) {
    const head = new Uint8Array(await blob.slice(0, this.HEAD).arrayBuffer());
    const h = this.readHead(head);
    if (!h) throw new Error('Not a valid .sxe file');
    const base = await this.baseKey(password, h.salt, h.rounds);
    const fk = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: h.fileSalt, info: this.INFO }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    let info;
    try {
      const sealedInfo = await blob.slice(this.HEAD, this.HEAD + h.infoLen).arrayBuffer();
      info = JSON.parse(this.dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: this.infoNonce(), additionalData: head }, fk, sealedInfo)));
    } catch { throw new Error('Wrong password'); }
    const step = (1 << h.chunkLog) + this.TAG, start = this.HEAD + h.infoLen;
    const count = Math.max(1, Math.ceil((blob.size - start) / step)), parts = [];
    for (let i = 0; i < count; i++) {
      const seg = await blob.slice(start + i * step, start + (i + 1) * step).arrayBuffer();
      parts.push(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: this.nonce(i, i === count - 1 ? 1 : 0), additionalData: head }, fk, seg)));
    }
    return { info, blob: new Blob(parts, { type: info.type || 'application/octet-stream' }) };
  },
  async getBlob(item) {
    const picked = this.localFiles.get(item.name.toLowerCase()) || this.localFiles.get(item.path.toLowerCase());
    if (picked) return picked;
    const r = await fetch(item.src);
    if (!r.ok) throw new Error('Could not read file');
    return r.blob();
  },
  async unlockItem(item) {
    if (!item.encrypted) return { url: item.src, name: item.name };
    if (this.unlocked.has(item.path)) return this.unlocked.get(item.path);
    if (!this.pw) throw new Error('Enter your SaveX password first');
    const raw = await this.getBlob(item);
    const { info, blob } = await this.decryptBlob(raw, this.pw);
    const res = { url: URL.createObjectURL(blob), name: info.name || item.name.replace(/\\.sxe$/i, ''), type: info.type || '' };
    this.unlocked.set(item.path, res);
    return res;
  },
};

// Populate filter selects
const plats = [...new Set(ITEMS.map(i => i.platform))].sort();
$('#fPlat').innerHTML = '<option value="">All platforms</option>' + plats.map(p => '<option value="' + esc(p) + '">' + esc(p) + '</option>').join('');
const users = [...new Set(ITEMS.map(i => i.username))].sort((a, b) => a.localeCompare(b));
$('#fUser').innerHTML = '<option value="">All creators (' + users.length + ')</option>' + users.map(u => '<option value="' + esc(u) + '">@' + esc(u) + '</option>').join('');

let shown = 180, visible = [], lbIndex = -1;
function applyFilters() {
  const plat = $('#fPlat').value, user = $('#fUser').value, kind = $('#fKind').value, nsfw = $('#fNsfw').value, sort = $('#fSort').value, q = $('#q').value.trim().toLowerCase();
  visible = ITEMS.filter(i => {
    if (plat && i.platform !== plat) return false;
    if (user && i.username !== user) return false;
    if (kind === 'encrypted') { if (!i.encrypted) return false; }
    else if (kind && i.kind !== kind) return false;
    if (nsfw === 'hide' && i.nsfw) return false;
    if (nsfw === 'only' && !i.nsfw) return false;
    if (q && !(i.caption + ' ' + i.username + ' ' + i.platform + ' ' + i.name).toLowerCase().includes(q)) return false;
    return true;
  });
  if (sort === 'new') visible.sort((a, b) => b.takenAt - a.takenAt);
  else if (sort === 'old') visible.sort((a, b) => a.takenAt - b.takenAt);
  else if (sort === 'user') visible.sort((a, b) => a.username.localeCompare(b.username) || b.takenAt - a.takenAt);
  else if (sort === 'size') visible.sort((a, b) => b.size - a.size);
  render();
}

function render() {
  const blur = $('#fNsfw').value === 'blur';
  $('#summary').textContent = visible.length + ' of ' + ITEMS.length + ' files · SaveX by XO';
  $('#empty').hidden = visible.length > 0;
  const slice = visible.slice(0, shown);
  $('#grid').innerHTML = slice.map((it, idx) => {
    const dec = it.encrypted ? SXE.unlocked.get(it.path) : null;
    const src = dec ? dec.url : it.src;
    let media;
    if (it.encrypted && !dec) {
      media = '<div class="locked-box"><b>🔒 Encrypted (.sxe)</b><small>' + esc(it.name) + '</small><small>Enter password above to view</small></div>';
    } else if (it.kind === 'video') {
      media = '<video src="' + esc(src) + '" controls preload="metadata"></video>';
    } else if (it.kind === 'audio') {
      media = '<audio src="' + esc(src) + '" controls preload="metadata"></audio>';
    } else {
      media = '<img src="' + esc(src) + '" loading="lazy" alt="' + esc(it.alt) + '">';
    }
    const badges = [
      it.encrypted ? '<span class="b enc">' + (dec ? 'Unlocked' : 'SXE') + '</span>' : '',
      it.kind === 'video' ? '<span class="b">Video</span>' : it.kind === 'gif' ? '<span class="b">GIF</span>' : it.kind === 'audio' ? '<span class="b">Audio</span>' : '',
      it.nsfw ? '<span class="b nsfw">18+</span>' : '',
    ].join('');
    const dt = it.takenAt ? new Date(it.takenAt).toLocaleDateString() : '';
    return '<figure class="' + (blur && it.nsfw ? 'blur' : '') + '" data-i="' + idx + '">' +
      '<div class="media-wrap">' + media + '<div class="badges">' + badges + '</div></div>' +
      '<figcaption><a href="' + esc(it.url || '#') + '" target="_blank" rel="noreferrer">@' + esc(it.username) + '</a>' +
      '<span class="meta">' + esc([it.platform, dt, fmtBytes(it.size)].filter(Boolean).join(' · ')) + '</span>' +
      (it.caption ? '<p>' + esc(it.caption) + '</p>' : '') +
      '</figcaption></figure>';
  }).join('');
  $('#moreBtn').hidden = visible.length <= shown;
  $('#moreBtn').textContent = 'Show ' + Math.min(180, visible.length - shown) + ' more';
}

async function openLb(idx) {
  if (idx < 0 || idx >= visible.length) return;
  lbIndex = idx;
  const it = visible[idx];
  $('#lb').hidden = false;
  $('#lbTitle').textContent = '@' + it.username + ' · ' + it.name;
  $('#lbSub').textContent = (idx + 1) + ' of ' + visible.length + ' · ' + [it.platform, it.takenAt ? new Date(it.takenAt).toLocaleString() : '', fmtBytes(it.size)].filter(Boolean).join(' · ');
  $('#lbPrev').hidden = idx === 0;
  $('#lbNext').hidden = idx >= visible.length - 1;
  $('#lbOrig').hidden = !it.url;
  if (it.url) $('#lbOrig').href = it.url;
  $('#lbCap').hidden = !it.caption;
  $('#lbCap').textContent = it.caption || '';
  $('#lbDl').hidden = true;
  const stage = $('#lbStage');
  stage.classList.remove('zoom');
  stage.innerHTML = '<div style="color:var(--mute)">Loading…</div>';
  try {
    const res = await SXE.unlockItem(it);
    if (it.encrypted) {
      $('#lbDl').hidden = false;
      $('#lbDl').href = res.url;
      $('#lbDl').download = res.name;
      render();
    }
    stage.innerHTML = '';
    if (it.kind === 'video') {
      const v = document.createElement('video'); v.src = res.url; v.controls = true; v.autoplay = true; stage.appendChild(v);
    } else if (it.kind === 'audio') {
      const a = document.createElement('audio'); a.src = res.url; a.controls = true; a.autoplay = true; stage.appendChild(a);
    } else {
      const img = document.createElement('img'); img.src = res.url; img.alt = it.alt || '';
      img.onclick = () => stage.classList.toggle('zoom');
      stage.appendChild(img);
    }
  } catch (e) {
    stage.innerHTML = '<div style="color:var(--acc);text-align:center;max-width:420px"><b>' + esc(e.message) + '</b><p style="color:var(--mute)">If opened directly from disk (file://), click "Load .sxe folder…" above to grant read access to your SaveX folder.</p></div>';
  }
}
function closeLb() {
  for (const m of document.querySelectorAll('#lbStage video, #lbStage audio')) { m.pause(); m.removeAttribute('src'); }
  $('#lb').hidden = true;
}

$('#grid').addEventListener('click', (e) => {
  const wrap = e.target.closest('.media-wrap');
  if (!wrap || e.target.closest('video, audio')) return;
  const fig = wrap.closest('figure');
  if (fig) openLb(Number(fig.dataset.i));
});
$('#lbClose').onclick = closeLb;
$('#lbPrev').onclick = () => openLb(lbIndex - 1);
$('#lbNext').onclick = () => openLb(lbIndex + 1);
document.addEventListener('keydown', (e) => {
  if ($('#lb').hidden) return;
  if (e.key === 'Escape') closeLb();
  else if (e.key === 'ArrowLeft') openLb(lbIndex - 1);
  else if (e.key === 'ArrowRight') openLb(lbIndex + 1);
});

for (const id of ['#fPlat', '#fUser', '#fKind', '#fNsfw', '#fSort']) $(id).addEventListener('change', () => { shown = 180; applyFilters(); });
$('#q').addEventListener('input', () => { shown = 180; applyFilters(); });
$('#moreBtn').addEventListener('click', () => { shown += 180; render(); });
$('#toggleSxe')?.addEventListener('click', () => { $('#sxeBar').hidden = !$('#sxeBar').hidden; });
$('#sxePickFolder')?.addEventListener('click', () => $('#sxeFolderInput').click());
$('#sxeFolderInput')?.addEventListener('change', (e) => {
  let n = 0;
  for (const f of e.target.files || []) {
    if (!f.name.toLowerCase().endsWith('.sxe')) continue;
    SXE.localFiles.set(f.name.toLowerCase(), f);
    if (f.webkitRelativePath) SXE.localFiles.set(f.webkitRelativePath.toLowerCase(), f);
    n++;
  }
  $('#sxeStatus').textContent = 'Loaded ' + n + ' encrypted file' + (n === 1 ? '' : 's') + '. Enter your password and click Unlock.';
});
$('#sxeUnlock')?.addEventListener('click', async () => {
  const pw = $('#sxePw').value;
  if (!pw) { $('#sxeStatus').textContent = 'Enter your SaveX password first.'; return; }
  SXE.pw = pw; SXE.keys.clear();
  const encItems = ITEMS.filter(i => i.encrypted);
  let ok = 0, fail = 0;
  $('#sxeStatus').textContent = 'Unlocking ' + encItems.length + ' encrypted files…';
  for (const it of encItems) {
    try { await SXE.unlockItem(it); ok++; } catch { fail++; }
    if ((ok + fail) % 5 === 0) $('#sxeStatus').textContent = 'Unlocked ' + ok + ' of ' + encItems.length + '…';
  }
  $('#sxeStatus').textContent = ok
    ? 'Unlocked ' + ok + ' file' + (ok === 1 ? '' : 's') + (fail ? ' (' + fail + ' could not be read — pick your SaveX folder if using file://)' : '.')
    : 'Could not unlock files. Check your password, or click "Load .sxe folder…" if opened over file://.';
  render();
});

applyFilters();
</script>
</body>
</html>`;
}
