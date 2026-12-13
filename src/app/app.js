import * as db from '../lib/db.js';
import { loadSettings, saveSettings, mergeDefaults, evaluate, renderFilename, isNsfw, aiScore, DEFAULTS } from '../lib/settings.js';
import { sha256Hex, dHash } from '../lib/hash.js';
import { groupDuplicates } from '../lib/dedupe.js';
import { keyStore, encryptBlob, decryptBlob, EXT as SXE_EXT } from '../lib/sxe.js';
import { allowedMediaUrl, allowedWebMediaUrl, siteOrigins } from '../lib/hosts.js';
import { PLATFORMS, platformOf, platformForUrl, findPostLink } from '../platforms/registry.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const API_VERSION = 5; // must match background.js
const msg = (type, data = {}) => chrome.runtime.sendMessage({ type, ...data }).catch(e => ({ error: e.message }));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('ts:' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ts:' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

const I = {
  down: '<svg viewBox="0 0 24 24"><path d="M12 4v11M6.5 10.5 12 16l5.5-5.5M5 20h14"/></svg>',
  open: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-8 8M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
  ban: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/></svg>',
  star: '<svg viewBox="0 0 24 24"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/></svg>',
  flag: '<svg viewBox="0 0 24 24"><path d="M5 21V4M5 4h11l-2 4 2 4H5"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  spin: '<svg viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 9 9"/></svg>',
  warn: '<svg viewBox="0 0 24 24"><path d="M12 8v5M12 16.5v.5"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M7 5v14l12-7z" fill="currentColor"/></svg>',
  stack: '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="13" height="13" rx="2"/><path d="M4 16V5a1 1 0 0 1 1-1h11"/></svg>',
  img: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  expand: '<svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="19" cy="12" r="1.2" fill="currentColor"/></svg>',
};

let S = { ...DEFAULTS };   // settings
let A = null;              // app state from the service worker
let posts = [];
const selected = new Set();
const filters = { show: 'all', q: '', platform: '' }; // show: all | photos | videos | new
let shown = 120;

// ------------------------------------------------------------------ helpers
function toast(text) {
  const t = $('#toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, 2600);
}
function ago(ts) {
  if (!ts) return '';
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  if (s < 86400 * 30) return Math.floor(s / 86400) + 'd';
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: s > 86400 * 300 ? '2-digit' : undefined });
}
function bytes(n) {
  if (!n) return '0 MB';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i < 2 ? 0 : 1)} ${u[i]}`;
}
const num = (n) => (n || 0).toLocaleString();

// Instagram's CDN refuses to serve <img> requests from extension pages
// (Cross-Origin-Resource-Policy), but the extension's own fetch is allowed via its host
// permissions. So images are fetched lazily as they scroll into view and shown as blob URLs.
const imgCache = new Map(); // url -> Promise<objectURL>
const imgObserver = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { imgObserver.unobserve(e.target); loadImg(e.target); }
}, { rootMargin: '600px' });
async function loadImg(img) {
  const url = img.dataset.src;
  // Only from the sites' own servers: a made-up post could otherwise point the Library at any address.
  // (Saved from any site: shown straight from its server, as the page itself showed it.)
  if (url && img.dataset.web && (url.startsWith('data:image/') || (allowedWebMediaUrl(url) && !url.startsWith('blob:')))) {
    img.referrerPolicy = 'no-referrer'; img.src = url; img.onerror = () => { img.style.visibility = 'hidden'; }; return;
  }
  if (!url || !allowedMediaUrl(url)) { img.style.visibility = 'hidden'; return; }
  let p = imgCache.get(url);
  if (!p) {
    p = fetch(url, { credentials: 'omit' })
      .then(r => { if (!r.ok) throw new Error(r.status); return r.blob(); })
      .then(b => URL.createObjectURL(b));
    imgCache.set(url, p);
    if (imgCache.size > 2500) { const [k, old] = imgCache.entries().next().value; imgCache.delete(k); old.then(URL.revokeObjectURL, () => {}); }
  }
  try { img.src = await p; }
  catch { imgCache.delete(url); img.style.visibility = 'hidden'; } // e.g. expired link
}
function hydrate(root) { for (const img of root.querySelectorAll('img[data-src]')) imgObserver.observe(img); }
const getPath = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);

async function patchSetting(path, value) {
  const [head, ...rest] = path.split('.');
  let patch;
  if (!rest.length) patch = { [head]: value };
  else patch = { [head]: { ...S[head], [rest.join('.')]: value } };
  if (rest.length > 1) { // two-level nesting, e.g. sync.kinds.image
    const [mid, leaf] = rest;
    patch = { [head]: { ...S[head], [mid]: { ...S[head][mid], [leaf]: value } } };
  }
  S = await saveSettings(patch);
  syncChrome();
  renderRuleTest();
  if (head === 'ai' || /^nsfw|spoiler/.test(head)) { renderLibrary(); if (path === 'ai.threshold') aiThrLabel(); if (path === 'ai.enabled') renderAiStatus(); }
}

// ------------------------------------------------------------------ tabs
// Three tabs; Settings (gear) and Downloads (status chip) open as pages with a Back button.
const TABS = ['library', 'archive', 'rules'];
const OLD_TABS = { hunt: 'rules' }; // views that were merged into another
let lastTab = 'library';
function showTab(name) {
  name = OLD_TABS[name] || name;
  if (!document.querySelector(`.view[data-view="${name}"]`)) name = 'library';
  if (TABS.includes(name)) lastTab = name;
  $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  $$('.view').forEach(v => v.classList.toggle('active', v.dataset.view === name));
  $('#openSettings').classList.toggle('on', name === 'settings');
  if (name !== 'reddit' && name !== 'page') store.set('tab', name);
  window.scrollTo(0, 0);
  if (name === 'library') loadPosts();
  if (name === 'rules') renderAiStatus();
  if (name === 'archive') fillProfileHere();
}
$$('.tabs button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
$('#openSettings').addEventListener('click', () => showTab($('[data-view="settings"]').classList.contains('active') ? lastTab : 'settings'));
$$('[data-back]').forEach(b => b.addEventListener('click', () => showTab(lastTab)));

$('#openTab').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('src/app/app.html') + '#' + (store.get('tab', 'library')) }));
if (location.hash.length > 1) store.set('tab', location.hash.slice(1));

// ------------------------------------------------------------------ settings binding
function bindSettings() {
  for (const el of $$('[data-s]')) {
    const path = el.dataset.s;
    if (el.classList.contains('seg')) {
      el.addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b) return;
        $$('button', el).forEach(x => x.classList.toggle('on', x === b));
        patchSetting(path, b.dataset.v);
      });
    } else if (el.classList.contains('tags')) {
      tagInput(el, path);
    } else if (el.type === 'checkbox') {
      el.addEventListener('change', () => patchSetting(path, el.checked));
    } else if (el.type === 'number' || el.type === 'range') {
      el.addEventListener(el.type === 'range' ? 'input' : 'change', () => {
        patchSetting(path, Math.max(0, Number(el.value) || 0));
        if (path === 'perceptualThreshold') thrLabel();
      });
    } else {
      el.addEventListener('input', () => { namePreview(); });
      el.addEventListener('change', () => patchSetting(path, el.value.trim() || DEFAULTS[path]));
    }
  }
}

function fillSettings() {
  for (const el of $$('[data-s]')) {
    const v = getPath(S, el.dataset.s);
    if (el.classList.contains('seg')) $$('button', el).forEach(b => b.classList.toggle('on', b.dataset.v === v));
    else if (el.classList.contains('tags')) el._render?.(v || []);
    else if (el.type === 'checkbox') el.checked = !!v;
    else if (document.activeElement !== el) el.value = v ?? '';
  }
  thrLabel(); aiThrLabel(); namePreview(); syncChrome();
  $$('#huntPlatforms input').forEach(i => { i.checked = S.hunt.platforms.includes(i.dataset.p); });
}

function tagInput(el, path) {
  const input = document.createElement('input');
  input.placeholder = el.dataset.ph || 'add…';
  const isUser = /users/i.test(path);
  const render = (list) => {
    $$('.tag', el).forEach(t => t.remove());
    for (const v of list) {
      const t = document.createElement('span');
      t.className = 'tag';
      t.innerHTML = `${isUser ? '@' : ''}${esc(v)}<button type="button" aria-label="Remove ${esc(v)}">${I.x}</button>`;
      t.querySelector('button').addEventListener('click', () => patchSetting(path, (getPath(S, path) || []).filter(x => x !== v)).then(() => render(getPath(S, path))));
      el.insertBefore(t, input);
    }
  };
  const add = () => {
    const parts = input.value.split(',').map(s => s.trim().replace(isUser ? /^@|^https?:\/\/[^/]+\/@?/g : /^$/, '')).filter(Boolean);
    if (!parts.length) return;
    const cur = getPath(S, path) || [];
    const next = [...cur, ...parts.filter(p => !cur.some(c => c.toLowerCase() === p.toLowerCase()))];
    input.value = '';
    patchSetting(path, next).then(() => render(next));
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); }
    if (e.key === 'Backspace' && !input.value) {
      const cur = getPath(S, path) || [];
      if (cur.length) patchSetting(path, cur.slice(0, -1)).then(() => render(getPath(S, path)));
    }
  });
  input.addEventListener('blur', add);
  el.addEventListener('click', () => input.focus());
  el.appendChild(input);
  el._render = render;
}

function thrLabel() {
  const t = S.perceptualThreshold;
  $('#thrOut').textContent = t === 0 ? 'exact look only' : t <= 4 ? `strict (${t})` : t <= 8 ? `balanced (${t})` : `loose (${t})`;
}
function aiThrLabel() {
  const t = S.ai.threshold;
  $('#aiThrOut').textContent = `${Math.round(t * 100)}% · ${t < 0.5 ? 'catches more, some false alarms' : t <= 0.75 ? 'balanced' : 'only clear cases'}`;
}

async function renderAiStatus() {
  const el = $('#aiStatus');
  const btn = $('#aiScan');
  if (!S.ai.enabled) { el.innerHTML = '<span class="dot"></span>Off: only the sites\' own flags, tags and keywords are used'; btn.hidden = true; return; }
  const st = await msg('aiStatus');
  if (!st || st.error && !st.scanned) {
    el.innerHTML = `<span class="dot bad"></span>Model error: ${esc(st?.error || 'unavailable')}`;
    btn.hidden = false; btn.textContent = 'Retry';
    return;
  }
  const engine = st.backend === 'webgl' ? 'GPU' : st.backend ? st.backend.toUpperCase() : 'idle';
  const busy = st.pending > 0;
  el.innerHTML = `<span class="dot ${busy ? 'busy' : 'ok'}"></span>${busy ? `Scanning… ${num(st.pending)} posts left` : `${num(st.scanned)} posts scanned`} · ${engine}`;
  btn.hidden = busy || !st.unscanned;
  btn.textContent = `Scan ${num(st.unscanned)} unscanned`;
}

function namePreview() {
  const sample = { id: '3456', code: 'DeZtp-TkQHh', takenAt: Date.now(), caption: 'Sunset run', user: { username: 'creator' } };
  const tpl = $('[data-s="feedTemplate"]').value || S.feedTemplate;
  $('#namePreview').textContent = 'Downloads/' + renderFilename(tpl, sample, { index: 0, kind: 'image' }, 'jpg');
}
function syncChrome() {
  renderStatus();
}

// ------------------------------------------------------------------ library
async function loadPosts() {
  posts = await db.recentPosts(3000);
  const pending = new Set([...(await db.byIndex('queue', 'state', 'pending')), ...(await db.byIndex('queue', 'state', 'active'))].map(i => i.postId));
  for (const p of posts) p._queued = pending.has(p.id);
  renderLibrary();
  renderRuleTest();
}

function postState(p) {
  if (p._queued) return 'queued';
  if (p.savedCount && p.savedCount >= (p.media?.length || 0)) return 'done';
  if (p.errorCount && !p.savedCount) return 'error';
  return '';
}

function filtered() {
  const q = filters.q.toLowerCase().trim();
  return posts.filter(p => {
    if (p.dismissed) return false;
    const kinds = p.media?.map(m => m.kind) || [];
    if (!kinds.length) return false; // text-only posts have nothing to save
    if (filters.platform && p.platform !== filters.platform) return false;
    if (filters.show === 'photos' && (kinds.includes('video') || !kinds.some(k => k === 'image' || k === 'gif'))) return false;
    if (filters.show === 'videos' && !kinds.includes('video')) return false;
    if (filters.show === 'new' && p.savedCount) return false;
    if (q) {
      const hay = (p.username + ' ' + (p.user?.fullName || '') + ' ' + (p.caption || '')).toLowerCase();
      if (!q.split(/\s+/).every(w => hay.includes(w.replace(/^@/, '')))) return false;
    }
    return true;
  });
}

function card(p) {
  const st = postState(p);
  const m0 = p.media?.[0];
  const n = p.media?.length || 0;
  const nsfw = isNsfw(p, S);
  const score = S.ai.enabled ? aiScore(p, S) : null;
  const byAi = nsfw && !p.sensitive && score != null && score >= S.ai.threshold;
  const aiTip = p.ai?.items?.filter(Boolean).length
    ? 'Image check: ' + ['porn', 'hentai', 'sexy', 'drawing', 'neutral'].map(k => `${k} ${Math.round(Math.max(...p.ai.items.filter(Boolean).map(i => i[k])) * 100)}%`).join(' · ')
    : '';
  const badges = [
    p.isStory ? '<span class="badge">Story</span>' : '',
    (p.platform === 'reddit' || p.platform === 'facebook') && p.isReply ? '<span class="badge">Comment</span>' : '',
    n > 1 ? `<span class="badge">${I.stack}${n}</span>` : '',
    p.media?.some(m => m.kind === 'video') ? `<span class="badge">${I.play}</span>` : '',
    p.media?.some(m => m.kind === 'audio') ? '<span class="badge">Audio</span>' : '',
    m0?.kind === 'gif' ? '<span class="badge">GIF</span>' : '',
    byAi ? `<span class="badge ai" title="${esc(aiTip)}">AI ${Math.round(score * 100)}%</span>`
      : nsfw ? `<span class="badge nsfw" title="${esc(aiTip || (p.sensitive ? `Marked sensitive by ${platformOf(p.platform).name}` : 'Matched your NSFW creators/keywords'))}">18+</span>` : '',
  ].join('');
  const thumbUrl = m0?.thumb || (m0 && m0.kind !== 'audio' && m0.kind !== 'video' ? m0.url : '');
  const thumb = thumbUrl
    ? `<div class="thumb"><div class="ph">${I.img}</div><img data-src="${esc(thumbUrl)}"${p.platform === 'web' ? ' data-web="1"' : ''} alt=""></div>`
    : `<div class="thumb text">${esc(p.caption || (m0?.kind === 'audio' ? 'Voice / Audio post' : '(empty post)'))}</div>`;
  const stIcon = st === 'done' ? I.check : st === 'queued' ? I.spin : st === 'error' ? I.warn : '';
  return `<article class="item${selected.has(p.id) ? ' sel' : ''}${nsfw && S.blurNsfw ? ' blur' : ''}" data-id="${esc(p.id)}">
    ${thumb}
    <div class="badges">${badges}</div>
    <span class="selbox"></span>
    ${st ? `<span class="state ${st}">${stIcon}</span>` : ''}
    <div class="hover-acts">
      ${n ? `<button data-a="view" title="View">${I.expand}</button>` : ''}
      ${n ? `<button data-a="dl" title="Download">${I.down}</button>` : ''}
      <button data-a="open" title="Open on ${esc(platformOf(p.platform).name)}">${I.open}</button>
      <button data-a="more" title="More">${I.more}</button>
    </div>
    <div class="meta">
      ${p.user?.pic ? `<img data-src="${esc(p.user.pic)}" alt="">` : ''}
      <div><b>@${esc(p.user?.username)}</b><small>${multiPlatform ? platformOf(p.platform).name + ' · ' : ''}${ago(p.takenAt)}${p.likeCount != null ? ` · ♥ ${num(p.likeCount)}` : ''}</small></div>
    </div>
  </article>`;
}

let multiPlatform = false; // show platform names only when the library mixes platforms
function renderLibrary() {
  const withMedia = posts.filter(p => p.media?.length);
  const byPlat = new Map();
  for (const p of withMedia) byPlat.set(p.platform, (byPlat.get(p.platform) || 0) + 1);
  multiPlatform = byPlat.size > 1;
  const platSel = $('#libPlatform');
  platSel.hidden = !multiPlatform;
  if (multiPlatform) {
    const opts = [...byPlat.entries()].sort((a, b) => b[1] - a[1]);
    platSel.innerHTML = `<option value="">All sites (${num(withMedia.length)})</option>` +
      opts.map(([id, cnt]) => `<option value="${esc(id)}">${esc(platformOf(id).name)} (${num(cnt)})</option>`).join('');
    if (!byPlat.has(filters.platform)) filters.platform = '';
    platSel.value = filters.platform;
  } else {
    filters.platform = '';
  }
  const list = filtered();
  const grid = $('#grid');
  grid.innerHTML = list.slice(0, shown).map(card).join('') +
    (list.length > shown ? `<button class="btn ghost wide" id="more" style="grid-column:1/-1">Show ${Math.min(120, list.length - shown)} more</button>` : '');
  grid.classList.toggle('selecting', selected.size > 0);
  hydrate(grid);
  $('#more')?.addEventListener('click', () => { shown += 120; renderLibrary(); });
  const saved = withMedia.filter(p => p.savedCount).length;
  $('#libCount').textContent = !withMedia.length ? ''
    : list.length === withMedia.length ? `${num(list.length)} posts · ${num(saved)} saved` : `${num(list.length)} of ${num(withMedia.length)} posts`;
  $('#libEmpty').hidden = withMedia.length > 0;
  if (withMedia.length && !list.length) grid.innerHTML = '<div class="list-empty" style="grid-column:1/-1">Nothing here with this filter.</div>';
  renderSelbar();
}

function renderSelbar() {
  $('#selbar').hidden = selected.size === 0;
  $('#selCount').textContent = `${selected.size} selected`;
  $('#grid').classList.toggle('selecting', selected.size > 0);
}

$('#grid').addEventListener('click', async (e) => {
  const item = e.target.closest('.item'); if (!item) return;
  const p = posts.find(x => x.id === item.dataset.id); if (!p) return;
  const a = e.target.closest('[data-a]')?.dataset.a;
  const u = p.user?.username;
  if (a === 'dl') {
    const r = await msg('downloadPosts', { ids: [p.id] });
    toast(r.queued ? `Queued ${r.queued} file${r.queued > 1 ? 's' : ''}${r.resumed ? ' · downloads resumed' : ''}` : r.duplicate ? 'Already saved (duplicate)' : 'Nothing to download');
    return loadPosts();
  }
  if (a === 'open') return chrome.tabs.create({ url: p.url });
  if (a === 'view') {
    const all = filtered();
    const flat = all.flatMap(post => libraryMedia(post));
    const idx = flat.findIndex(m => m.postId === p.id);
    return openViewer(flat.length ? flat : libraryMedia(p), Math.max(0, idx), 'library');
  }
  if (a === 'more') return openCardMenu(p, e.target.closest('button'));
  return cardAction(a, p, item);
});

const THREAD_PLATFORMS = new Set(['x', 'threads', 'bluesky', 'reddit', 'mastodon']);
function openCardMenu(p, btn) {
  const u = p.user?.username;
  const m = $('#cardMenu');
  m.innerHTML = `<button data-m="archive">Save everything from @${esc(u)}</button>
    ${THREAD_PLATFORMS.has(p.platform) ? '<button data-m="thread">Save thread (HTML + MD)</button>' : ''}
    <button data-m="nsfw">${S.nsfwUsers.includes(u) ? 'Stop treating' : 'Treat'} @${esc(u)} as NSFW</button>
    <button data-m="block" class="danger">Never save @${esc(u)}</button>`;
  m.dataset.id = p.id;
  m.hidden = false;
  const r = btn.getBoundingClientRect();
  m.style.left = Math.min(r.left, window.innerWidth - m.offsetWidth - 8) + 'px';
  m.style.top = (r.bottom + m.offsetHeight + 8 > window.innerHeight ? r.top - m.offsetHeight - 4 : r.bottom + 4) + 'px';
}
document.addEventListener('click', (e) => {
  const m = $('#cardMenu');
  if (m.hidden) return;
  const b = e.target.closest('#cardMenu [data-m]');
  if (b) {
    const p = posts.find(x => x.id === m.dataset.id);
    if (p) cardAction(b.dataset.m, p);
  }
  if (!e.target.closest('[data-a="more"]')) m.hidden = true;
});
window.addEventListener('scroll', () => { $('#cardMenu').hidden = true; }, { passive: true });

async function cardAction(a, p, item) {
  const u = p.user?.username;
  if (a === 'archive') {
    showTab('archive');
    if (p.platform && PLATFORMS[p.platform]) $('#arPlatform').value = p.platform;
    $('#arUser').value = u;
    syncArPlatformUI();
    $('#arUser').focus();
    return;
  }
  if (a === 'thread') {
    const r = await msg('saveThread', { postId: p.id });
    if (r?.error) return toast(r.error);
    toast(`Saved thread (${r.posts} posts, ${r.queued} files) to Downloads/${r.path}`);
    return refresh();
  }
  if (a === 'nsfw') {
    const on = !S.nsfwUsers.includes(u);
    await patchSetting('nsfwUsers', on ? [...S.nsfwUsers, u] : S.nsfwUsers.filter(x => x !== u));
    fillSettings(); renderLibrary();
    return toast(on ? `@${u} tagged as NSFW` : `@${u} untagged`);
  }
  if (a === 'block') {
    if (!S.blockUsers.includes(u)) await patchSetting('blockUsers', [...S.blockUsers, u]);
    fillSettings();
    return toast(`@${u} won't be saved automatically`);
  }
  if (!item) return;
  if (selected.has(p.id)) selected.delete(p.id); else selected.add(p.id);
  item.classList.toggle('sel');
  renderSelbar();
}

$('#filters').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  $$('#filters button').forEach(x => x.classList.toggle('on', x === b));
  filters.show = b.dataset.v;
  shown = 120; renderLibrary();
});
$('#libPlatform').addEventListener('change', (e) => {
  filters.platform = e.target.value;
  shown = 120; renderLibrary();
});
$('#searchToggle').addEventListener('click', () => {
  const box = $('#searchBox');
  box.hidden = !box.hidden;
  $('#searchToggle').classList.toggle('on', !box.hidden);
  if (!box.hidden) $('#q').focus();
  else if (filters.q) { $('#q').value = ''; filters.q = ''; shown = 120; renderLibrary(); }
});
// Save from a link, like sharing a post to the Android app. Several links at once are fine.
$('#linkForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('#linkIn').value.trim();
  if (!text) return;
  // A link to any other page: its photos and videos are found and shown to pick from (This page).
  const words = text.split(/\s+/).filter(Boolean);
  const pageLink = words.find(w => /^https?:\/\//i.test(w) && !findPostLink(w));
  if (pageLink) {
    const postLinks = words.filter(w => findPostLink(w));
    $('#linkIn').value = postLinks.join(' ');
    await openPastedPage(pageLink);
    if (!postLinks.length) return;
  }
  const go = $('#linkGo');
  go.disabled = true; go.textContent = 'Opening…';
  toast('Opening the post out of sight to read it…');
  const r = await msg('saveLink', { text: $('#linkIn').value.trim() });
  go.disabled = false; go.textContent = 'Save';
  if (r?.error && !r.queued) return toast(r.error);
  $('#linkIn').value = '';
  if (r.links) toast(`${r.links} links: queued ${r.queued} files${r.duplicate ? ` · ${r.duplicate} already saved` : ''}${r.failed ? ` · ${r.failed} failed` : ''}`);
  else toast(r.queued ? `Saving ${r.queued} item${r.queued > 1 ? 's' : ''} from @${r.username}${r.resumed ? ' · downloads resumed' : ''}` : 'Already saved: every file in that post is in your library');
});
let qT; $('#q').addEventListener('input',(e) => { clearTimeout(qT); qT = setTimeout(() => { filters.q = e.target.value; shown = 120; renderLibrary(); }, 150); });
$('#selectAll').addEventListener('click', () => { for (const p of filtered().slice(0, shown)) if (p.media?.length) selected.add(p.id); renderLibrary(); });
$('#libClearHistory').addEventListener('click', clearAllHistory);
$('#selClear').addEventListener('click', () => { selected.clear(); renderLibrary(); });
$('#selDownload').addEventListener('click', async () => {
  const r = await msg('downloadPosts', { ids: [...selected] });
  toast(`Queued ${r.queued || 0} files${r.duplicate ? ` · ${r.duplicate} duplicates skipped` : ''}${r.resumed ? ' · downloads resumed' : ''}`);
  selected.clear(); loadPosts();
});
$('#dlMatching').addEventListener('click', async () => {
  const ids = posts.filter(p => !p.savedCount && evaluate(p, S).ok).map(p => p.id);
  if (!ids.length) return toast('Nothing new matches your rules');
  const r = await msg('downloadPosts', { ids, useRules: true });
  toast(`Queued ${r.queued || 0} files from ${ids.length} posts`);
  loadPosts();
});

function renderRuleTest() {
  const n = posts.filter(p => evaluate(p, S).ok).length;
  $('#ruleTest').innerHTML = posts.length ? `<b>${num(n)}</b> of the ${num(posts.length)} posts you've seen would be saved.` : '';
  $('#dlMatching').hidden = !posts.some(p => !p.savedCount && evaluate(p, S).ok);
}

$('#aiScan').addEventListener('click', async () => {
  const r = await msg('classifyLibrary');
  toast(r.error || (r.queued ? `Scanning ${num(r.queued)} posts on-device…` : 'Everything is already scanned'));
  renderAiStatus();
});

// ------------------------------------------------------------------ archive
$('#arNsfw').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  $$('#arNsfw button').forEach(x => x.classList.toggle('on', x === b));
});
$('#arStart').addEventListener('click', async () => {
  const kinds = Object.fromEntries($$('#arKinds input').map(i => [i.dataset.k, i.checked]));
  if (!Object.values(kinds).some(Boolean)) return showArError('Pick at least one media type');
  const plat = platformForUrl($('#arUser').value)?.id || $('#arPlatform').value;
  const includeHidden = plat === 'reddit' && $('#arHidden').checked;
  const r = await msg('startArchive', {
    options: {
      username: $('#arUser').value, platform: plat, kinds,
      nsfwMode: $('#arNsfw .on')?.dataset.v || 'any',
      incremental: $('#arIncremental').checked, includeReplies: $('#arReplies').checked,
      includeHidden, exportLog: includeHidden && $('#arExportLog').checked,
      save: $('#arSave').checked, maxPosts: Number($('#arMax').value) || 0,
    },
  });
  if (r?.error) return showArError(r.error);
  $('#arError').hidden = true; $('#arUser').value = arFilled = '';
  toast(r.waitingFor ? `Queued: starts when @${r.waitingFor} finishes` : r.job?.state === 'error' ? `Couldn't start: ${r.job.result}` : `Saving everything from @${r.job.username}…`);
  refresh();
});
$('#arUser').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#arStart').click(); });

function syncArPlatformUI() {
  const detected = platformForUrl($('#arUser').value)?.id;
  if (detected && $('#arPlatform').value !== detected) $('#arPlatform').value = detected;
  const plat = $('#arPlatform').value;
  const isReddit = plat === 'reddit';
  const rawVal = $('#arUser').value.trim();
  $('#arPrefix').textContent = isReddit ? (/^r\//i.test(rawVal) ? '' : 'u/') : '@';
  $('#arRedditOpts').hidden = !isReddit || /^(?:r\/|me:)/i.test(rawVal);
  $('#arInspect').hidden = !isReddit || /^(?:r\/|me:)/i.test(rawVal);
  $('#arExportLogRow').hidden = !isReddit || !$('#arHidden').checked;
  const quick = $('#arQuickPills');
  const shortcuts = plat === 'reddit'
    ? [{ label: 'Saved posts', val: 'me:saved' }, { label: 'Upvoted', val: 'me:upvoted' }, { label: 'Subreddit…', val: 'r/' }]
    : plat === 'x'
      ? [{ label: 'Bookmarks', val: 'i/bookmarks' }]
      : [];
  quick.hidden = !shortcuts.length;
  quick.innerHTML = shortcuts.map(s => `<button type="button" data-q="${esc(s.val)}">${esc(s.label)}</button>`).join('');
}
$('#arQuickPills').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-q]'); if (!b) return;
  $('#arUser').value = b.dataset.q;
  arFilled = '';
  syncArPlatformUI();
  $('#arUser').focus();
});
$('#arPlatform').addEventListener('change', syncArPlatformUI);
$('#arUser').addEventListener('input', syncArPlatformUI);
$('#arHidden').addEventListener('change', syncArPlatformUI);
$('#arInspect').addEventListener('click', () => {
  const raw = $('#arUser').value.trim();
  const username = PLATFORMS.reddit.parseUsername(raw);
  if (!username) return showArError('Enter a Reddit username or profile link');
  $('#arError').hidden = true;
  openRedditInspect(username, Number($('#arMax').value) || 250);
});

// On a profile page, the form starts filled in with that profile (asked of the page's SaveX script, which knows
// the site's profile addresses). What the person typed is left alone; an earlier fill follows the tab.
let arFilled = '', arAsk = 0;
async function fillProfileHere() {
  if (!$('.view[data-view="archive"]').classList.contains('active')) return;
  const field = $('#arUser');
  if (field.value && field.value !== arFilled) return;
  const ask = ++arAsk;
  const tab = await currentTab();
  const here = tab?.id ? await chrome.tabs.sendMessage(tab.id, { type: 'profileHere' }).catch(() => null) : null;
  if (ask !== arAsk) return; // a newer tab or page asked since
  if (field.value && field.value !== arFilled) return; // typed into while waiting
  if (here?.username && platformOf(here.platform)) {
    $('#arPlatform').value = here.platform;
    field.value = arFilled = here.username;
    syncArPlatformUI();
  } else if (arFilled) {
    field.value = arFilled = '';
  }
}
chrome.tabs.onActivated.addListener(() => fillProfileHere());
chrome.tabs.onUpdated.addListener((id, info, tab) => { if (tab.active && (info.url || info.status === 'complete')) fillProfileHere(); });

// Platform pickers (Archive form and Hunt) list every supported platform.
$('#arPlatform').innerHTML = Object.values(PLATFORMS).map(p => `<option value="${p.id}">${p.name}</option>`).join('');
syncArPlatformUI();
$('#huntPlatforms').innerHTML = Object.values(PLATFORMS).map(p => `<label class="tog"><input type="checkbox" data-p="${p.id}"><span>${p.name}</span></label>`).join('');
$('#huntPlatforms').addEventListener('change', () => {
  patchSetting('hunt.platforms', $$('#huntPlatforms input').filter(i => i.checked).map(i => i.dataset.p));
});
function showArError(t) { $('#arError').textContent = t; $('#arError').hidden = false; }

const PHASE_LABELS = { reddit: 'reddit search', archives: 'archives', posts: 'posts', comments: 'comments', refresh: 'checking live', external: 'resolving links', queuing: 'queuing', exporting: 'saving log', replies: 'replies' };
function renderJobs() {
  const jobs = A?.jobs || [];
  $('#jobsGroup').hidden = !jobs.length;
  $('#jobs').innerHTML = jobs.length ? jobs.map(j => {
    const live = j.state === 'running' || j.state === 'queued';
    const done = j.saved + j.dupes + j.errors;
    const pct = j.queued ? Math.round((done / j.queued) * 100) : 0;
    const label = j.state === 'running' ? (PHASE_LABELS[j.phase] || 'scanning') : j.state === 'queued' ? 'waiting' : j.state;
    const result = j.result === 'caught-up' ? ' · caught up' : j.result === 'max' ? ' · limit reached'
      : j.result === 'log saved' ? ' · log saved'
      : (j.state === 'cancelled' || j.state === 'error') && j.result ? ` · ${j.result}` : '';
    const counts = j.includeHidden
      ? `${num(j.postsFound || 0)} posts · ${num(j.commentsFound || 0)} comments`
      : `${num(j.found)} posts`;
    return `<div class="row" data-job="${j.id}">
      <div class="av">${esc(j.username[0]?.toUpperCase() || '@')}</div>
      <div class="body"><b>@${esc(j.username)} <span class="st ${j.state}">${label}</span></b>
        <small>${counts} · ${num(j.queued)} queued · ${num(j.saved)} saved · ${num(j.dupes)} dupes${j.errors ? ` · ${j.errors} failed` : ''}${result}</small>
        ${j.sourceSummary ? `<small class="src-line" title="${esc(j.sourceSummary)}">${esc(j.sourceSummary)}</small>` : ''}
        ${live || (j.queued && done < j.queued) ? `<div class="progress${j.state === 'running' && !j.queued ? ' indet' : ''}"><i style="width:${pct}%"></i></div>` : ''}
      </div>
      <div class="acts">${j.state === 'running' && !j.headless ? '<button data-a="focus">Show</button>' : ''}${live ? '<button data-a="cancel">Stop</button>' : ''}</div>
    </div>`;
  }).join('') : '<div class="list-empty">No archive jobs yet.</div>';
}
$('#jobs').addEventListener('click', (e) => {
  const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
  const jobId = e.target.closest('[data-job]').dataset.job;
  msg(a === 'focus' ? 'focusJob' : 'cancelJob', { jobId }).then(refresh);
});
$('#jobsClear').addEventListener('click', () => msg('clearJobs').then(refresh));

function renderCreators() {
  const list = S.savedCreators || [];
  $('#creators').innerHTML = list.length ? list.map(c => `<div class="row" data-u="${esc(c.username)}" data-p="${esc(c.platform)}">
      <div class="av">${esc(c.username[0]?.toUpperCase())}</div>
      <div class="body"><b>@${esc(c.username)}</b><small>${platformOf(c.platform).name}${c.includeHidden ? ' · hidden' : ''} · ${c.lastSync ? 'updated ' + ago(c.lastSync) + ' ago' : 'not updated yet'}</small></div>
      <div class="acts">${c.platform === 'reddit' ? `<button data-a="browse" title="Browse hidden posts & comments">Browse</button><button data-a="toggleHidden" class="${c.includeHidden ? 'on' : ''}" title="Toggle hidden posts & comments sync">Hidden: ${c.includeHidden ? 'on' : 'off'}</button>` : ''}<button data-a="sync" title="Save their new posts">Update</button><button data-a="open" title="Open their profile">Open</button><button data-a="rm" title="Remove">✕</button></div>
    </div>`).join('') : '<div class="list-empty">Creators you save a whole profile from show up here, so you can check them for new posts in one click.</div>';
}
$('#creators').addEventListener('click', async (e) => {
  const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
  const { u: username, p: platform } = e.target.closest('[data-u]').dataset;
  if (a === 'browse') return openRedditInspect(username, 250);
  if (a === 'toggleHidden') {
    await msg('toggleCreatorHidden', { username, platform });
    S = await loadSettings();
    const cur = S.savedCreators.find(c => c.platform === platform && c.username.toLowerCase() === username.toLowerCase());
    toast(cur?.includeHidden ? `u/${username}: hidden archive enabled for updates` : `u/${username}: hidden archive turned off`);
    return refresh();
  }
  if (a === 'sync') { await msg('syncCreators', { creators: [{ username, platform }] }); toast(`Checking @${username} for new posts`); }
  if (a === 'open') chrome.tabs.create({ url: platformOf(platform).profileUrl(username) });
  if (a === 'rm') { await msg('removeCreator', { username, platform }); S = await loadSettings(); }
  refresh();
});

// ------------------------------------------------------------------ Reddit hidden history browser
const RD_SRC_LABEL = {
  'reddit-profile': 'Profile',
  'reddit-search': 'Search',
  'reddit-live': 'Live',
  'arctic-shift': 'Arctic Shift',
  pullpush: 'PullPush',
};
const RD = {
  username: '',
  maxPosts: 250,
  requestId: null,
  loading: false,
  posts: [],
  comments: [],
  all: [],
  sourceStats: null,
  sourceSummary: '',
  tab: 'all',
  sub: '',
  q: '',
  shown: 100,
};

function rdFiltered() {
  const q = RD.q.trim().toLowerCase();
  return RD.all.filter(x => {
    if (RD.tab === 'post' && x.isReply) return false;
    if (RD.tab === 'comment' && !x.isReply) return false;
    if (RD.tab === 'hidden' && !x.hiddenMeta?.hidden) return false;
    if (RD.tab === 'deleted' && !x.hiddenMeta?.deleted) return false;
    if (RD.tab === 'media' && !x.media?.length) return false;
    if (RD.sub && x.community !== RD.sub) return false;
    if (q) {
      const hay = `${x.community || ''} ${x.caption || ''} ${x.url || ''}`.toLowerCase();
      if (!q.split(/\s+/).every(w => hay.includes(w))) return false;
    }
    return true;
  });
}

function renderRedditBrowser() {
  $('#rdTitle').textContent = RD.username ? `u/${RD.username}` : 'Reddit history';
  $('#rdAction').textContent = RD.loading ? 'Stop' : 'Refresh';
  $('#rdProg').hidden = !RD.loading;

  const list = rdFiltered();
  const visibleMedia = list.filter(x => x.media?.length);
  const subs = [...new Set(RD.all.map(x => x.community).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const subSel = $('#rdSub');
  const prevSub = RD.sub;
  subSel.innerHTML = `<option value="">All subreddits (${subs.length})</option>` +
    subs.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  subSel.value = subs.includes(prevSub) ? prevSub : '';
  RD.sub = subSel.value;

  const counts = {
    all: RD.all.length,
    post: RD.posts.length,
    comment: RD.comments.length,
    hidden: RD.all.filter(x => x.hiddenMeta?.hidden).length,
    deleted: RD.all.filter(x => x.hiddenMeta?.deleted).length,
    media: RD.all.filter(x => x.media?.length).length,
  };
  for (const b of $$('#rdFilters button')) {
    const k = b.dataset.v;
    const base = { all: 'All', post: 'Posts', comment: 'Comments', hidden: 'Hidden', deleted: 'Deleted', media: 'Media' }[k];
    b.textContent = RD.all.length ? `${base} (${counts[k]})` : base;
    b.classList.toggle('on', k === RD.tab);
  }

  $('#rdCount').textContent = RD.all.length
    ? `Showing ${num(list.length)} of ${num(RD.all.length)} · ${num(visibleMedia.length)} with media`
    : (RD.loading ? 'Searching…' : '');

  const box = $('#rdList');
  if (!list.length) {
    box.innerHTML = '';
    $('#rdEmpty').hidden = RD.loading;
    $('#rdEmptyTitle').textContent = RD.all.length ? 'Nothing matches this filter' : 'No posts or comments found';
    $('#rdEmptyText').textContent = RD.all.length ? 'Try another tab, subreddit, or search term.' : (RD.sourceSummary || 'The user may have no indexed history across Reddit, Arctic Shift, or PullPush.');
  } else {
    $('#rdEmpty').hidden = true;
    box.innerHTML = list.slice(0, RD.shown).map(x => {
      const isPost = !x.isReply;
      const [title, ...rest] = isPost ? String(x.caption || '').split('\n\n') : ['', String(x.caption || '')];
      const body = rest.join('\n\n');
      const badges = [
        `<span class="rd-b ${isPost ? 'post' : 'com'}">${isPost ? 'Post' : 'Comment'}</span>`,
        x.community ? `<span class="rd-b">${esc(x.community)}</span>` : '',
        x.hiddenMeta?.hidden ? '<span class="rd-b hid">Hidden</span>' : '',
        x.hiddenMeta?.deleted ? '<span class="rd-b del">Deleted</span>' : '',
        x.sensitive ? '<span class="rd-b nsfw">NSFW</span>' : '',
        ...(x.hiddenMeta?.sources || []).slice(0, 3).map(s => `<span class="rd-b src">${esc(RD_SRC_LABEL[s] || s)}</span>`),
      ].filter(Boolean).join('');
      const mediaHtml = x.media?.length
        ? `<div class="rd-media">${x.media.map((m, i) => `<button class="rd-thumb" type="button" data-ra="view" data-idx="${i}" title="Preview">
            ${m.thumb || (m.kind !== 'video' && m.url) ? `<img data-src="${esc(m.thumb || m.url)}" alt="">` : ''}
            ${m.kind === 'video' ? '<span class="rd-vtag">▶ Video</span>' : m.kind === 'gif' ? '<span class="rd-vtag">GIF</span>' : ''}
          </button>`).join('')}</div>`
        : '';
      const longBody = body.length > 340;
      return `<article class="rd-card" data-id="${esc(x.id)}">
        <div class="rd-meta">${badges}<span class="rd-sp"></span><span class="rd-dt">${esc(ago(x.takenAt))}${x.likeCount != null ? ` · ▲ ${num(x.likeCount)}` : ''}</span></div>
        ${isPost && title ? `<h4 class="rd-title">${esc(title)}</h4>` : ''}
        ${body ? `<div class="rd-body">${esc(body)}</div>${longBody ? '<button class="link" type="button" data-ra="expand">Show more</button>' : ''}`
          : (!isPost ? '<div class="rd-body muted">(empty or deleted before archival)</div>' : '')}
        ${mediaHtml}
        <div class="rd-foot">
          ${x.media?.length ? `<button class="btn sm" type="button" data-ra="save">Save media (${x.media.length})</button>` : ''}
          <button class="link" type="button" data-ra="open">Open on Reddit ↗</button>
        </div>
      </article>`;
    }).join('') + (list.length > RD.shown ? `<button class="btn wide" id="rdMore" type="button">Show ${Math.min(100, list.length - RD.shown)} more</button>` : '');
    hydrate(box);
    $('#rdMore')?.addEventListener('click', () => { RD.shown += 100; renderRedditBrowser(); });
  }

  $('#rdBar').hidden = RD.loading || !RD.all.length;
  $('#rdSaveAll').hidden = !visibleMedia.length;
  $('#rdSaveAll').textContent = `Save visible media (${visibleMedia.length})`;
}

async function openRedditInspect(username, maxPosts = 250) {
  if (RD.loading && RD.requestId) msg('cancelRedditInspect', { requestId: RD.requestId });
  const requestId = 'ri_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  Object.assign(RD, {
    username, maxPosts, requestId, loading: true,
    posts: [], comments: [], all: [], sourceStats: null, sourceSummary: '',
    tab: 'all', sub: '', q: '', shown: 100,
  });
  $('#rdQ').value = '';
  $('#rdStatus').textContent = `Searching Reddit, Arctic Shift & PullPush for u/${username}…`;
  showTab('reddit');
  renderRedditBrowser();

  const r = await msg('inspectRedditUser', { username, maxPosts, requestId });
  if (RD.requestId !== requestId) return; // superseded by a newer lookup
  RD.loading = false;
  if (r?.error) {
    $('#rdStatus').textContent = r.error;
    renderRedditBrowser();
    return;
  }
  RD.posts = r.posts || [];
  RD.comments = r.comments || [];
  RD.all = [...RD.posts, ...RD.comments].sort((a, b) => (b.takenAt || 0) - (a.takenAt || 0));
  RD.sourceStats = r.sourceStats || null;
  RD.sourceSummary = r.sourceSummary || '';
  $('#rdStatus').textContent = (r.aborted ? 'Stopped early · ' : '') + (RD.sourceSummary || `${RD.posts.length} posts · ${RD.comments.length} comments`);
  renderRedditBrowser();
}

$('#rdAction').addEventListener('click', () => {
  if (RD.loading && RD.requestId) {
    msg('cancelRedditInspect', { requestId: RD.requestId });
    $('#rdStatus').textContent = 'Stopping…';
  } else if (RD.username) {
    openRedditInspect(RD.username, RD.maxPosts);
  }
});
$('#rdFilters').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  RD.tab = b.dataset.v; RD.shown = 100; renderRedditBrowser();
});
$('#rdSub').addEventListener('change', (e) => { RD.sub = e.target.value; RD.shown = 100; renderRedditBrowser(); });
let rdQT;
$('#rdQ').addEventListener('input', (e) => { clearTimeout(rdQT); rdQT = setTimeout(() => { RD.q = e.target.value; RD.shown = 100; renderRedditBrowser(); }, 150); });
$('#rdList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-ra]'); if (!btn) return;
  const cardEl = btn.closest('.rd-card'); if (!cardEl) return;
  const item = RD.all.find(x => x.id === cardEl.dataset.id); if (!item) return;
  const ra = btn.dataset.ra;
  if (ra === 'open') return chrome.tabs.create({ url: item.url });
  if (ra === 'view') return openViewer(libraryMedia(item), Number(btn.dataset.idx) || 0, 'library');
  if (ra === 'expand') {
    const body = cardEl.querySelector('.rd-body');
    const open = body.classList.toggle('open');
    btn.textContent = open ? 'Show less' : 'Show more';
    return;
  }
  if (ra === 'save') {
    btn.disabled = true;
    const r = await msg('downloadPost', { post: item });
    btn.disabled = false;
    toast(r?.error ? r.error : r?.queued ? `Queued ${r.queued} file${r.queued > 1 ? 's' : ''}${r.resumed ? ' · downloads resumed' : ''}` : 'Already saved (duplicate)');
  }
});
$('#rdExport').addEventListener('click', async () => {
  if (!RD.username || !RD.all.length) return;
  $('#rdExport').disabled = true;
  const r = await msg('exportRedditInspect', { username: RD.username, posts: RD.posts, comments: RD.comments, sourceStats: RD.sourceStats });
  $('#rdExport').disabled = false;
  toast(r?.error || `Saved HTML + JSON to Downloads/${r.path}`);
});
$('#rdSaveAll').addEventListener('click', async () => {
  const items = rdFiltered().filter(x => x.media?.length);
  if (!items.length) return toast('No media in the current filter');
  $('#rdSaveAll').disabled = true;
  let queued = 0, duplicate = 0;
  for (const item of items) {
    const r = await msg('downloadPost', { post: item });
    if (r?.queued) queued += r.queued;
    if (r?.duplicate) duplicate += r.duplicate;
  }
  $('#rdSaveAll').disabled = false;
  toast(queued ? `Queued ${num(queued)} file${queued > 1 ? 's' : ''}${duplicate ? ` · ${num(duplicate)} already saved` : ''}` : 'Already saved: every visible file is in your library');
});
chrome.runtime.onMessage.addListener((m) => {
  if (m?.type === 'openRedditUser' && m.username) { openRedditInspect(m.username, 250); return; }
  if (m?.type !== 'redditInspectProgress' || m.requestId !== RD.requestId || !RD.loading) return;
  const ph = PHASE_LABELS[m.phase] || m.phase || 'searching';
  $('#rdStatus').textContent = `Checking ${ph}… ${num(m.posts)} posts · ${num(m.comments)} comments${m.sourceSummary ? ` · ${m.sourceSummary}` : ''}`;
});
$('#syncAll').addEventListener('click', async () => {
  const r = await msg('syncCreators', {});
  toast(r.started ? `Checking ${r.started} creators for new posts, one after another` : 'No creators yet');
  refresh();
});

$('#dlWarnFix').addEventListener('click', () => msg('openDownloadSettings'));
$('#dlWarnHide').addEventListener('click', () => msg('dismissDownloadWarning').then(refresh));

// ------------------------------------------------------------------ settings shortcuts
$('#setFolder').addEventListener('click', () => chrome.downloads.showDefaultFolder());
$('#setCheck').addEventListener('click', () => openCheck());
function openCheck() {
  showTab('activity');
  $('[data-view="activity"] details.more').open = true;
  $('#qDiag').click();
}

// ------------------------------------------------------------------ status: one place that always says what's going on
let lastState = 'ready';
function renderStatus() {
  const q = A?.queueCounts || {};
  const waiting = (q.pending || 0) + (q.active || 0);
  const h = A?.hunt;
  const stale = A && !A.error && A.apiVersion !== API_VERSION;
  let state, text, tip;
  if (!A) { $('#brandSub').textContent = 'Starting…'; return; } // first load still in flight
  if (A.error) { state = 'bad'; text = 'Not responding'; tip = 'Click to restart SaveX'; lastState = 'restart'; }
  else if (stale) { state = 'bad'; text = 'Needs a restart'; tip = 'Click to restart SaveX'; lastState = 'restart'; }
  else if (A.downloadWarning?.kind === 'savePrompt') { state = 'warn'; text = `${A.browser || 'Browser'} is holding downloads`; tip = `A download is waiting for a Save dialog. Click to open ${A.browser || 'the browser'}'s download settings.`; lastState = 'savePrompt'; }
  else if (A.paused) { state = 'warn'; text = waiting ? `Paused · ${num(waiting)} waiting` : 'Paused'; tip = 'Click to resume downloads'; lastState = 'resume'; }
  else if (A.engine?.stalled) { state = 'warn'; text = 'Downloads stuck'; tip = 'Click to find and fix the problem'; lastState = 'stuck'; }
  else if (waiting) { state = 'busy'; text = `Saving ${num(waiting)} file${waiting > 1 ? 's' : ''}…`; tip = 'Click to see progress'; lastState = 'activity'; }
  else if (q.error) { state = 'warn'; text = `${num(q.error)} failed`; tip = 'Click to see why and retry'; lastState = 'activity'; }
  else if (S.hunt.enabled && h?.phase === 'scanning') { state = 'busy'; text = 'Finding new posts…'; tip = 'Click to see the search'; lastState = 'hunt'; }
  else if (S.hunt.enabled && h?.phase === 'resting') { state = ''; text = `Next search ${until(h.nextAt)}`; tip = 'Click to see the search'; lastState = 'hunt'; }
  else { state = ''; text = S.autoDownload ? 'Saving as you scroll' : 'Ready'; tip = 'Everything is working. Click to see downloads.'; lastState = 'activity'; }
  const el = $('#status');
  el.className = 'status ' + state;
  el.title = tip;
  $('#brandSub').textContent = text;
  $('#restartBanner').hidden = !(A.error || stale);
  $('#stuckBanner').hidden = !(A?.engine?.stalled) || !!A?.paused;
}
$('#status').addEventListener('click', () => {
  if (lastState === 'restart') return chrome.runtime.reload();
  if (lastState === 'savePrompt') return msg('openDownloadSettings');
  if (lastState === 'resume') return doFix('resume');
  if (lastState === 'stuck') return openCheck();
  showTab(lastState === 'hunt' ? 'rules' : 'activity');
});
$('#restartNow').addEventListener('click', () => chrome.runtime.reload());
$('#stuckFix').addEventListener('click', () => openCheck());

// ------------------------------------------------------------------ hunt
function until(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((ts - Date.now()) / 1000));
  if (s < 60) return `in ${s}s`;
  if (s < 3600) return `in ${Math.round(s / 60)} min`;
  return `at ${new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

const listOf = (names) => names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] || '';

function ruleSummary() {
  const kinds = Object.entries(S.kinds).filter(([, v]) => v).map(([k]) => ({ image: 'photos', video: 'videos', gif: 'GIFs' }[k]));
  const nsfw = { any: 'any content', only: 'NSFW only', exclude: 'no NSFW' }[S.nsfwMode];
  const who = S.userMode === 'allow' ? ` · ${S.allowUsers.length} allowed creators` : '';
  return `${kinds.join(', ') || 'nothing'} · ${nsfw}${who}${S.hunt.autoSave || S.autoDownload ? '' : ' · not saving'}`;
}

function renderHunt() {
  const h = A?.hunt || {};
  const on = !!S.hunt.enabled;
  const phase = on ? h.phase : 'off';
  const plan = h.plan || [];
  const title = {
    off: 'Find new posts',
    idle: h.note ? 'Waiting' : 'Starting…',
    scanning: 'Searching…',
    between: 'Searching…',
    resting: `Next search ${until(h.nextAt)}`,
    budget: `Done for today · resumes ${until(h.nextAt)}`,
  }[phase] || 'Find new posts';
  $('#huntTitle').textContent = title;
  $('#huntSub').textContent = h.note || (on && plan.length && (phase === 'scanning' || phase === 'between')
    ? `${h.step?.label || ''} · ${Math.min(h.stepIndex + 1, plan.length)} of ${plan.length}`
    : S.hunt.platforms.length
      ? `Searches ${listOf(S.hunt.platforms.map(id => platformOf(id).name))} for you and saves what matches.`
      : 'Pick sites below. SaveX searches them for you and saves what matches.');
  $('#radar').className = 'radar' + (phase === 'scanning' || phase === 'between' ? ' on' : phase === 'resting' ? ' rest' : '');
  $('#huntSteps').innerHTML = '';
  const rs = (phase === 'scanning' || phase === 'between') ? h.roundStats : h.lastRound;
  const t = h.totals || {};
  $('#huntStats').innerHTML = [
    ['Looked at', num(rs?.fresh)],
    ['Found', num(rs?.matches)],
    ['Searches', num(t.rounds)],
    ['Found in all', num(t.matches)],
  ].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${v}</b></div>`).join('');
  $('#huntStats').hidden = !on || !t.rounds; // nothing to show before the first search
  $('#huntRuleSummary').textContent = ruleSummary();
  $('#huntNow').disabled = phase === 'scanning' || phase === 'between';
  renderLeads();
}

function renderLeads() {
  const leads = A?.leads || [];
  $('#leadsGroup').hidden = !leads.length;
  const saved = new Set((S.savedCreators || []).map(c => `${c.platform}:${c.username.toLowerCase()}`));
  $('#leads').innerHTML = leads.length ? leads.map(l => {
    const rate = l.seen ? Math.round((l.hits / l.seen) * 100) : 0;
    const isSaved = saved.has(`${l.platform}:${l.username.toLowerCase()}`);
    return `<div class="row${isSaved ? ' saved' : ''}" data-u="${esc(l.username)}" data-p="${esc(l.platform)}">
      ${l.pic ? `<img class="av pic" data-src="${esc(l.pic)}" alt="">` : `<div class="av">${esc(l.username[0]?.toUpperCase())}</div>`}
      <div class="body"><b>@${esc(l.username)}</b>
        <small>${platformOf(l.platform).name} · ${num(l.hits)} match${l.hits === 1 ? '' : 'es'} of ${num(l.seen)} seen · ${rate}%${l.scannedAt ? ' · profile checked ' + ago(l.scannedAt) + ' ago' : ''}</small>
        <div class="lead-rate"><i style="width:${Math.min(100, rate)}%"></i></div>
      </div>
      <div class="acts">${isSaved ? '' : '<button data-a="save" title="Add to My creators">Keep</button>'}<button data-a="archive" title="Save their whole profile now">Save all</button><button data-a="ignore" title="Stop suggesting this creator">✕</button></div>
    </div>`;
  }).join('') : '<div class="list-empty">No leads yet. Creators whose posts keep matching your Rules during hunts show up here.</div>';
  hydrate($('#leads'));
}

$('#leads').addEventListener('click', async (e) => {
  const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
  const { u: username, p: platform } = e.target.closest('[data-u]').dataset;
  const r = await msg('leadAction', { username, platform, action: a });
  if (r?.error) return toast(r.error);
  toast({ save: `@${username} added to My creators`, archive: `Saving everything from @${username}…`, ignore: `@${username} won't be suggested again` }[a]);
  S = await loadSettings();
  refresh();
});
$('#huntNow').addEventListener('click', async () => {
  await msg('huntNow');
  toast('Searching now');
  setTimeout(refresh, 800);
});
$('#huntRules').addEventListener('click', () => showTab('rules'));
$('#leadsHelp').addEventListener('click', () => { $('#leadsHint').hidden = !$('#leadsHint').hidden; });
// Keep the countdown ticking while the Auto tab is open.
setInterval(() => {
  if (!document.hidden && A?.hunt && $('[data-view="rules"]').classList.contains('active') && A.hunt.nextAt) renderHunt();
}, 1000);

// ------------------------------------------------------------------ live download progress
// The offscreen page reports bytes as they arrive (dlProgress); once Chrome is writing the file, its own
// download entry is read. Each saving row shows a bar, the amount, the speed and the time left, and says
// so when nothing has arrived for a while, so it's never a guess whether SaveX is still working.
const BROWSER_NAME = /Edg\//.test(navigator.userAgent) ? 'Edge' : 'Chrome';
const PROG = new Map();   // queue key -> { got, total, phase, at, speed, chrome }
const sourceName = (i) => {
  if (i.platform === 'web') { try { return new URL(i.url).hostname.replace(/^www\./, ''); } catch {} }
  return platformOf(i.platform).name;
};
const dur = (s) => s < 60 ? `${Math.max(1, Math.round(s))}s` : s < 3600 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
function progressView(i) {
  const p = PROG.get(i.key);
  const quiet = p ? (Date.now() - p.at) / 1000 : 0;
  const stuck = p && quiet >= 10 && p.phase === 'fetch' ? ` · nothing new for ${dur(quiet)}, still trying` : '';
  if (i.downloadId) {
    const c = p?.chrome;
    if (c?.total > 0 && c.got < c.total) return { pct: (c.got / c.total) * 100, label: `${Math.floor((c.got / c.total) * 100)}%`, text: `Writing to your Downloads folder · ${bytes(c.got)} of ${bytes(c.total)}` };
    return { pct: 100, indet: !c, text: 'Writing to your Downloads folder…' };
  }
  if (!p) return { indet: true, text: `Connecting to ${sourceName(i)}…` };
  if (p.phase === 'chrome' && !i.downloadId) return { indet: true, text: `Handing it to ${BROWSER_NAME}'s downloader…` };
  if (p.phase === 'page') return { indet: true, text: `${sourceName(i)} refused a direct download · getting it through its page…` };
  if (p.phase === 'process') return { pct: 100, indet: true, text: `Got ${bytes(p.got)} · checking for duplicates and preparing the file…` };
  const speed = p.speed > 0 && quiet < 5 ? ` · ${bytes(p.speed)}/s` : '';
  if (p.total > 0) {
    const pct = Math.min(100, (p.got / p.total) * 100);
    const left = p.speed > 0 && quiet < 5 ? ` · ${dur((p.total - p.got) / p.speed)} left` : '';
    return { pct, label: `${Math.floor(pct)}%`, text: `${Math.floor(pct)}% · ${bytes(p.got)} of ${bytes(p.total)}${speed}${left}${stuck}` };
  }
  return { indet: true, label: p.got ? bytes(p.got) : '', text: p.got ? `Downloading · ${bytes(p.got)} so far${speed}${stuck}` : `Connecting to ${sourceName(i)}…${stuck}` };
}
const progressBar = (v) => `<div class="progress${v.indet ? ' indet' : ''}"><i style="width:${v.indet ? 100 : v.pct.toFixed(1)}%"></i></div>`;
function paintProgress(key) {
  const row = document.querySelector(`#queue .row[data-key="${CSS.escape(key)}"]`);
  const item = (A?.queue || []).find(i => i.key === key);
  if (!row || !item || item.state !== 'active') return;
  const v = progressView(item);
  const why = row.querySelector('.why');
  if (why) { why.textContent = v.text; why.title = v.text; }
  const bar = row.querySelector('.progress');
  if (bar) {
    bar.classList.toggle('indet', !!v.indet);
    bar.firstElementChild.style.width = (v.indet ? 100 : v.pct.toFixed(1)) + '%';
  }
  const st = row.querySelector('.st');
  if (st) st.textContent = v.label || 'saving';
}
chrome.runtime.onMessage.addListener((m) => {
  if (m?.type !== 'dlProgress' || !m.key) return;
  const now = Date.now();
  const p = PROG.get(m.key) || { got: 0, at: now, speed: 0 };
  const dt = (now - p.at) / 1000;
  if (m.phase === 'fetch' && m.got > p.got && dt > 0) {
    const inst = (m.got - p.got) / dt;
    p.speed = p.speed ? p.speed * 0.7 + inst * 0.3 : inst;   // smoothed, so the number doesn't jump around
  }
  if (m.got !== p.got || m.phase !== p.phase) p.at = now;
  Object.assign(p, { got: m.got, total: m.total || p.total || 0, phase: m.phase });
  PROG.set(m.key, p);
  paintProgress(m.key);
});
// Once a second while something is saving: the "nothing new" note and Chrome's own progress for the file.
setInterval(async () => {
  if (document.hidden) return;
  const active = (A?.queue || []).filter(i => i.state === 'active');
  for (const i of active) {
    if (i.downloadId) {
      try {
        const [dl] = await chrome.downloads.search({ id: i.downloadId });
        if (dl) PROG.set(i.key, { ...(PROG.get(i.key) || { at: Date.now() }), chrome: { got: dl.bytesReceived || 0, total: dl.totalBytes || 0 } });
      } catch {}
    }
    paintProgress(i.key);
  }
}, 1000);

// ------------------------------------------------------------------ activity
function renderActivity() {
  const st = A?.stats || {};
  const q = A?.queueCounts || {};
  $('#stats').innerHTML = [
    ['Saved', num(st.saved)],
    ['Size', bytes(st.bytes)],
    ['Skipped', num(st.dupes)],
    ['Failed', num(q.error), q.error ? 'hl' : ''],
  ].map(([k, v, c]) => `<div class="stat ${c || ''}"><small>${k}</small><b>${v}</b></div>`).join('');
  const active = (q.pending || 0) + (q.active || 0);
  $('#qCancelFailed').hidden = !q.error;
  $('#qRetry').hidden = !q.error;
  $('#qPause').textContent = A?.paused ? 'Resume' : 'Pause';
  $('#qPause').dataset.action = A?.paused ? 'resume' : 'pause';
  $('#qPause').classList.toggle('primary', !!A?.paused);
  const waiting = (q.pending || 0) + (q.active || 0);
  $('#pausedBanner').hidden = !A?.paused;
  $('#pausedText').textContent = waiting ? `${num(waiting)} file${waiting === 1 ? ' is' : 's are'} waiting. Nothing downloads until you resume.` : 'Nothing will download until you resume.';
  const items = A?.queue || [];
  for (const k of PROG.keys()) if (!items.some(i => i.key === k && (i.state === 'active' || i.state === 'pending'))) PROG.delete(k);
  const now = items.filter(i => i.state === 'active' || i.state === 'pending');
  const recent = items.filter(i => i.state !== 'active' && i.state !== 'pending');
  let place = 0;
  const label = { pending: 'waiting', active: 'saving', done: 'saved', dup: 'skipped', error: 'failed' };
  const row = (i) => {
    let why, acts = '';
    let bar = '';
    let stLabel = label[i.state] || i.state;
    if (i.state === 'active') { const v = progressView(i); why = v.text; bar = progressBar(v); stLabel = v.label || stLabel; }
    else if (i.state === 'pending') { why = A?.paused ? 'Paused. Press Resume to continue.' : (++place === 1 ? 'Next up' : `Waiting in line (#${place})`); acts += '<button data-a="cancel" title="Take it off the list">Cancel</button>'; }
    else if (i.state === 'done') { why = `Saved as ${i.note || i.filename}`; if (i.downloadId) acts += `<button data-a="show" title="Show the file in its folder">Show file</button>`; }
    else if (i.state === 'dup') why = `Skipped: you already have this (${(i.note || '').replace(/ as .*/, '')})`;
    else { why = `Failed: ${i.note || 'unknown error'}`; if (i.needsOrigins?.length) acts += '<button data-a="allow" class="go" title="Let SaveX read files from this site">Allow</button>'; acts += '<button data-a="retry">Retry</button><button data-a="cancel" title="Take it off the list">Cancel</button>'; }
    acts += `<button data-a="open" title="Open the post on ${esc(platformOf(i.platform).name)}">Post</button>`;
    return `<div class="row" data-key="${esc(i.key)}" data-dl="${i.downloadId || ''}" data-url="${esc(platformOf(i.platform).postUrl(i.username, i.code))}">
      ${i.thumb ? `<img class="av" data-src="${esc(i.thumb)}"${i.platform === 'web' ? ' data-web="1"' : ''} alt="">` : `<div class="av">${i.kind === 'video' ? '▶' : '◆'}</div>`}
      <div class="body"><b>@${esc(i.username)} · ${esc(i.kind)}${i.index ? ' ' + (i.index + 1) : ''}</b><small class="why${i.state === 'error' ? ' bad' : ''}" title="${esc(why)}">${esc(why)}</small>${bar}</div>
      <span class="st ${i.state}">${esc(stLabel)}</span>
      <div class="acts">${acts}</div>
    </div>`;
  };
  $('#queue').innerHTML = items.length
    ? (now.length ? `<div class="list-label">Now</div>${now.map(row).join('')}` : '') + (recent.length ? `<div class="list-label">Recent</div>${recent.map(row).join('')}` : '')
    : '<div class="list-empty">Nothing yet. Press Save on a post, or paste a link in the Library.</div>';
  hydrate($('#queue'));
  renderStatus();
}
$('#qPause').addEventListener('click', (e) => msg('queueAction', { action: e.currentTarget.dataset.action || 'pause' }).then(refresh));
$('#pausedResume').addEventListener('click', () => msg('queueAction', { action: 'resume' }).then(() => { toast('Downloads resumed'); refresh(); }));
$('#qRetry').addEventListener('click', async () => {
  const origins = [...new Set((A?.queue || []).filter(i => i.state === 'error').flatMap(i => i.needsOrigins || []))];
  if (origins.length) await chrome.permissions.request({ origins }).catch(() => false);
  await msg('queueAction', { action: 'retry' });
  refresh();
});
$('#qCancelFailed').addEventListener('click', async () => {
  const n = A?.queueCounts?.error || 0;
  if (!confirm(`Take ${n} failed file${n === 1 ? '' : 's'} off the list? You can still save ${n === 1 ? 'it' : 'them'} again later.`)) return;
  await msg('queueAction', { action: 'cancelFailed' });
  toast(`${num(n)} failed file${n === 1 ? '' : 's'} cancelled`);
  refresh(); loadPosts();
});
$('#qClear').addEventListener('click', () => msg('queueAction', { action: 'clearFinished' }).then(refresh));
$('#qClearHistory').addEventListener('click', clearAllHistory);
$('#qCancel').addEventListener('click', () => msg('queueAction', { action: 'cancelPending' }).then(refresh));
const FIX_LABEL = { resume: 'Resume downloads', savePrompt: 'Open download settings', restart: 'Restart SaveX' };
function renderChecks(el, checks) {
  el.innerHTML = checks.map(c => `<div class="chk ${c.ok === true ? 'ok' : c.ok === false ? 'bad' : ''}">
    <span class="ic">${c.ok === true ? '✓' : c.ok === false ? '!' : 'i'}</span>
    <div><b>${esc(c.title)}</b>${c.explain ? `<small>${esc(c.explain)}</small>` : ''}</div>
    ${c.fix ? `<button class="btn sm primary" data-fix="${c.fix}">${FIX_LABEL[c.fix]}</button>` : ''}
  </div>`).join('');
}
async function doFix(fix) {
  if (fix === 'resume') { await msg('queueAction', { action: 'resume' }); toast('Downloads resumed'); }
  if (fix === 'savePrompt') await msg('openDownloadSettings');
  if (fix === 'restart') { chrome.runtime.reload(); return; }
  refresh();
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-fix]');
  if (b) doFix(b.dataset.fix);
});

async function runCheck(el, btn) {
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Checking…';
  el.innerHTML = '<div class="chk"><span class="ic">…</span><div><b>Testing each step of downloading</b><small>This takes up to a minute.</small></div></div>';
  const r = await msg('diagnose');
  if (r?.checks) {
    renderChecks(el, r.checks);
    const bad = r.checks.filter(c => c.ok === false).length;
    toast(bad ? `Found ${bad} problem${bad > 1 ? 's' : ''}` : 'Everything works');
  } else {
    renderChecks(el, [{ ok: false, title: "SaveX's background part didn't answer", explain: 'Restarting SaveX usually fixes this.', fix: 'restart' }]);
  }
  $('#diagOut').textContent = r?.report || r?.error || 'No report';
  btn.disabled = false; btn.textContent = label;
  refresh();
}
$('#qDiag').addEventListener('click', () => { $('#diag').hidden = false; runCheck($('#diagChecks'), $('#qDiag')); });
$('#qFolder').addEventListener('click', () => chrome.downloads.showDefaultFolder());
$('#queue').addEventListener('click', async (e) => {
  const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
  const row = e.target.closest('.row');
  if (a === 'show') {
    const id = Number(row.dataset.dl);
    const [dl] = id ? await chrome.downloads.search({ id }).catch(() => []) : [];
    if (dl) chrome.downloads.show(id);
    else chrome.downloads.showDefaultFolder();
  }
  if (a === 'open') chrome.tabs.create({ url: row.dataset.url });
  if (a === 'retry' || a === 'allow') {
    // A file that needs SaveX allowed on another host of the site: Retry asks too, while the click still counts.
    const item = (A?.queue || []).find(i => i.key === row.dataset.key);
    if (item?.needsOrigins?.length) {
      const ok = await chrome.permissions.request({ origins: item.needsOrigins }).catch(() => false);
      if (!ok) return toast('SaveX needs your OK to read files from this site');
    }
    await msg('retryItem', { key: row.dataset.key }); toast('Trying again'); refresh();
  }
  if (a === 'cancel') { await msg('cancelItem', { key: row.dataset.key }); toast('Cancelled'); refresh(); loadPosts(); }
});
$('#diagCopy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#diagOut').textContent); $('#diagNote').textContent = 'Copied'; }
  catch { $('#diagNote').textContent = 'Select the text and copy it'; }
});

// ------------------------------------------------------------------ settings actions

$('#seedBtn').addEventListener('click', async () => {
  let dir;
  try { dir = await window.showDirectoryPicker({ mode: 'read' }); }
  catch (e) {
    if (e.name === 'AbortError') return;
    toast('Folder picking is unavailable here. Opening a full tab…');
    return chrome.tabs.create({ url: chrome.runtime.getURL('src/app/app.html#settings') });
  }
  const status = $('#seedStatus');
  const btn = $('#seedBtn'); btn.disabled = true;
  const RX = /\.(jpe?g|png|webp|gif|heic|avif|mp4|mov|webm|m4v)$/i;
  let seen = 0, added = 0, batch = [];
  const flush = async () => { if (!batch.length) return; const r = await msg('seedHashes', { records: batch }); added += r.added || 0; batch = []; };
  async function walk(handle, prefix) {
    for await (const [name, h] of handle.entries()) {
      if (h.kind === 'directory') { await walk(h, `${prefix}/${name}`); continue; }
      if (!RX.test(name)) continue;
      try {
        const file = await h.getFile();
        const isVideo = /\.(mp4|mov|webm|m4v)$/i.test(name);
        const sha256 = await sha256Hex(await file.arrayBuffer());
        const phash = isVideo ? null : await dHash(file);
        batch.push({ sha256, phash, kind: isVideo ? 'video' : 'image', path: `${prefix}/${name}`, size: file.size, username: '' });
      } catch { /* unreadable file */ }
      seen++;
      if (seen % 10 === 0) status.textContent = `Hashing… ${num(seen)} files`;
      if (batch.length >= 40) await flush();
    }
  }
  try {
    await walk(dir, dir.name);
    await flush();
    status.textContent = `Indexed ${num(seen)} files from "${dir.name}" · ${num(added)} new hashes. These won't be downloaded again.`;
  } catch (e) { status.textContent = 'Indexing stopped: ' + e.message; }
  btn.disabled = false;
  refresh();
});

// ------------------------------------------------------------------ encryption (lib/sxe.js)

async function renderEncKey() {
  const key = await keyStore.get().catch(() => null);
  $('#encKeyNote').textContent = key ? `Set ${new Date(key.setAt).toLocaleDateString()}. Kept on this computer only as a key that can lock files, not read back.`
                                     : 'Not set. Nothing can be encrypted until you set one.';
  $('#encSetPw').textContent = key ? 'Change…' : 'Set…';
  $('#encForget').hidden = !key;
}
renderEncKey();
$('#encSetPw').addEventListener('click', () => { $('#encPwForm').hidden = false; $('#encPw1').focus(); });
$('#encPwCancel').addEventListener('click', () => { $('#encPwForm').hidden = true; $('#encPw1').value = $('#encPw2').value = ''; });
$('#encPw1').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#encPw2').focus(); });
$('#encPw2').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#encPwSave').click(); });
$('#encPwSave').addEventListener('click', async () => {
  const a = $('#encPw1').value, b = $('#encPw2').value;
  if (a.length < 8) return toast('Use at least 8 characters');
  if (a !== b) return toast('The two passwords are different');
  const had = await keyStore.get().catch(() => null);
  if (had && !confirm('Files you already encrypted keep the old password: you\'ll need it to open them. Use the new password from now on?')) return;
  const btn = $('#encPwSave'); btn.disabled = true; btn.textContent = 'Saving…';
  try { await keyStore.set(a); toast('Password saved'); $('#encPwCancel').click(); }
  catch (e) { toast('Could not save the password: ' + e.message); }
  btn.disabled = false; btn.textContent = 'Save password';
  renderEncKey();
});
$('#encForget').addEventListener('click', async () => {
  if (!confirm('Forget the password on this computer? Files already encrypted stay encrypted and still open with it. New downloads that should be encrypted will fail until you set a password again.')) return;
  await keyStore.clear(); renderEncKey(); toast('Password forgotten');
});
$('#encOpenNode').addEventListener('click', () => {
  let url = ($('[data-s="ddriveNode"]').value || S.ddriveNode || DEFAULTS.ddriveNode).trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  chrome.tabs.create({ url });
});

// Files already on disk: pick a folder, tick files and folders (a folder means everything under it),
// and each one is written again as <name>.sxe next to it. The original is removed only after its
// encrypted copy has been read back and opened.
const MEDIA_RX = /\.(jpe?g|png|webp|gif|heic|avif|mp4|mov|webm|m4v)$/i;
let encRun = null;
$('#encDiskBtn').addEventListener('click', async () => {
  if (encRun) { encRun.stop = true; return; }
  if (!await keyStore.get().catch(() => null)) { toast('Set a password first'); $('#encSetPw').click(); return; }
  let dir;
  try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }); }
  catch (e) {
    if (e.name === 'AbortError') return;
    toast('Folder picking is unavailable here. Opening a full tab…');
    return chrome.tabs.create({ url: chrome.runtime.getURL('src/app/app.html#settings') });
  }
  const status = $('#encDiskStatus');
  status.textContent = 'Reading the folder…';
  const files = [];                       // { path, dir, name, size }
  async function walk(handle, prefix) {
    for await (const [name, h] of handle.entries()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (h.kind === 'directory') await walk(h, path);
      else if (!name.toLowerCase().endsWith(SXE_EXT)) files.push({ path, dir: handle, name, size: (await h.getFile()).size });
    }
  }
  try { await walk(dir, ''); } catch (e) { status.textContent = 'Could not read the folder: ' + e.message; return; }
  files.sort((a, b) => a.path.localeCompare(b.path));
  status.textContent = files.length ? `${num(files.length)} files in "${dir.name}" that aren't encrypted` : `Everything in "${dir.name}" is already encrypted`;
  if (files.length) showEncPicker(dir.name, files);
});

function showEncPicker(root, files) {
  const box = $('#encDisk');
  const folders = [...new Set(files.flatMap(f => f.path.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))))];
  const rows = [...folders.map(p => ({ p, folder: true })), ...files.map(f => ({ p: f.path, f }))]
    .sort((a, b) => a.p.localeCompare(b.p) || (a.folder ? -1 : 1));
  const SHOWN = 3000;
  const count = (folder) => files.filter(f => f.path.startsWith(folder + '/')).length;
  box.hidden = false;
  box.innerHTML = `
    <label class="set"><span class="txt"><b>Everything in "${esc(root)}"</b><small>${num(files.length)} files, ${bytes(files.reduce((n, f) => n + f.size, 0))}</small></span><input type="checkbox" data-all checked></label>
    <div class="enc-list">${rows.slice(0, SHOWN).map(r => {
      const depth = r.p.split('/').length - 1, name = r.p.split('/').pop();
      return `<label class="enc-row" style="padding-left:${depth * 14}px"><input type="checkbox" data-p="${esc(r.p)}" ${r.folder ? 'data-folder' : ''} checked>
        <span>${r.folder ? '📁 ' : ''}${esc(name)}</span><small>${r.folder ? num(count(r.p)) + (count(r.p) === 1 ? ' file' : ' files') : bytes(r.f.size)}</small></label>`;
    }).join('')}${rows.length > SHOWN ? `<small>…and ${num(rows.length - SHOWN)} more (included when their folder is ticked)</small>` : ''}</div>
    <span class="txt"><small>Each file is replaced by an encrypted copy named <code>name${SXE_EXT}</code>. The original is deleted only after its copy has been checked.</small></span>
    <div class="field-row"><button class="btn" id="encGo" type="button"></button><button class="link" id="encCancel" type="button">Cancel</button></div>`;
  const boxes = () => $$('input[data-p]', box);
  const chosen = () => {
    if ($('[data-all]', box).checked) return files;
    const on = new Set(boxes().filter(b => b.checked && !b.hasAttribute('data-folder')).map(b => b.dataset.p));
    const dirs = boxes().filter(b => b.checked && b.hasAttribute('data-folder')).map(b => b.dataset.p);
    // A ticked folder also takes in files past the end of the shown list.
    return files.filter(f => on.has(f.path) || dirs.some(d => f.path.startsWith(d + '/')));
  };
  const label = () => { const c = chosen(); $('#encGo').textContent = `Encrypt ${num(c.length)} file${c.length === 1 ? '' : 's'}`; $('#encGo').disabled = !c.length; };
  box.onchange = (e) => {
    const t = e.target;
    if (t.matches('[data-all]')) boxes().forEach(b => { b.checked = t.checked; });
    else {
      if (t.matches('[data-folder]')) boxes().forEach(b => { if (b.dataset.p.startsWith(t.dataset.p + '/')) b.checked = t.checked; });
      if (!t.checked) boxes().forEach(b => { if (b.hasAttribute('data-folder') && t.dataset.p.startsWith(b.dataset.p + '/')) b.checked = false; });
      $('[data-all]', box).checked = boxes().every(b => b.checked) && rows.length <= SHOWN;
    }
    label();
  };
  $('#encCancel').addEventListener('click', () => { box.hidden = true; box.innerHTML = ''; $('#encDiskStatus').textContent = 'Pick a folder, then choose what to encrypt'; });
  $('#encGo').addEventListener('click', () => encryptOnDisk(chosen()));
  label();
}

async function encryptOnDisk(list) {
  const key = await keyStore.get().catch(() => null);
  if (!key) return toast('Set a password first');
  const status = $('#encDiskStatus'), btn = $('#encDiskBtn');
  $('#encDisk').hidden = true;
  encRun = { stop: false };
  btn.textContent = 'Stop';
  let done = 0, failed = 0, seeds = [];
  for (const f of list) {
    if (encRun.stop) break;
    status.textContent = `Encrypting ${num(done + failed + 1)} of ${num(list.length)}: ${f.path}`;
    try {
      const file = await (await f.dir.getFileHandle(f.name)).getFile();
      const sealed = await encryptBlob(file, key, f.name, file.type);
      let target = f.name + SXE_EXT;
      for (let n = 2; await f.dir.getFileHandle(target).then(() => true, () => false); n++) target = `${f.name} (${n})${SXE_EXT}`;
      const out = await f.dir.getFileHandle(target, { create: true });
      const w = await out.createWritable();
      try { await w.write(sealed); await w.close(); } catch (e) { await w.abort().catch(() => {}); throw e; }
      const back = await out.getFile();
      const { blob } = await decryptBlob(back, key.base);    // it opens with this password, to the same size
      if (back.size !== sealed.size || blob.size !== file.size) throw new Error('the encrypted copy did not check out');
      if (MEDIA_RX.test(f.name)) {           // so SaveX still knows it has this file
        const isVideo = /\.(mp4|mov|webm|m4v)$/i.test(f.name);
        seeds.push({ sha256: await sha256Hex(await file.arrayBuffer()), phash: isVideo ? null : await dHash(file).catch(() => null),
                     kind: isVideo ? 'video' : 'image', path: f.path.replace(/[^/]+$/, target), size: file.size, username: '' });
      }
      await f.dir.removeEntry(f.name);
      done++;
    } catch (e) { failed++; console.warn('SaveX: encrypting', f.path, e); }
    if (seeds.length >= 40) { await msg('seedHashes', { records: seeds }); seeds = []; }
  }
  if (seeds.length) await msg('seedHashes', { records: seeds });
  status.textContent = `${encRun.stop ? 'Stopped. ' : ''}Encrypted ${num(done)} file${done === 1 ? '' : 's'}` + (failed ? `; ${num(failed)} couldn't be (left as they were)` : '');
  encRun = null;
  btn.textContent = 'Choose…';
  refresh();
}

// ------------------------------------------------------------------ this page (any site)
// The media on the tab you're looking at, found by src/web/scan.js. SaveX may only look at a page you ask it to
// (Chrome's "active tab"), or at every site when Settings > Any site is on.
const PG = { tab: null, found: null, chosen: new Set(), filter: 'all', pasted: null };
const ANY = { origins: ['<all_urls>'] };

async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

// A pasted page (the paste box): Chrome asks first, while the click to Save still counts, then the page is opened
// out of sight, read and closed by the service worker (scanUrl).
async function openPastedPage(url) {
  let origin;
  try { origin = new URL(url).origin; } catch { return toast("That isn't a link to a web page"); }
  const ok = await chrome.permissions.request({ origins: siteOrigins(url) }).catch(() => false);
  if (!ok) return toast('SaveX needs your OK to look at that site');
  PG.pasted = url; PG.chosen.clear(); PG.found = null;
  showTab('page');
  return scanPage();
}

async function scanPage({ ask = false } = {}) {
  if (PG.pasted) {
    $('#pgWhere').innerHTML = `<b>Pasted link</b> · ${esc(new URL(PG.pasted).hostname)}`;
    pgEmpty('Opening the page out of sight…', 'It closes again once SaveX has read it.');
    const r = await msg('scanUrl', { url: PG.pasted });
    if (r?.error) { PG.found = null; renderPage(); return pgEmpty(r.youtube ? 'Not on YouTube' : "Couldn't read that page", r.error); }
    PG.found = r;
    $('#pgWhere').innerHTML = `<b>${esc(r.title || 'Pasted link')}</b> · ${esc(new URL(r.page).hostname)}`;
    return renderPage();
  }
  const tab = await currentTab();
  PG.tab = tab;
  if (!tab) return;
  $('#pgWhere').innerHTML = tab.url ? `<b>${esc(tab.title || '')}</b> · ${esc(new URL(tab.url).hostname)}` : '';
  pgEmpty('Looking…', '');
  let r = await msg('scanTab', { tabId: tab.id });
  // Not allowed in yet: Chrome asks you once for this site (the click on "Find" still counts as asking).
  if (r?.needsPermission && ask && r.origin) {
    const ok = await chrome.permissions.request({ origins: siteOrigins(r.origin) }).catch(() => false);
    if (ok) r = await msg('scanTab', { tabId: tab.id });
  }
  if (r?.error) {
    PG.found = null;
    renderPage();
    return pgEmpty(r.youtube ? 'Not on YouTube' : r.needsPermission ? 'SaveX needs your OK for this site' : "Couldn't look at this page",
      r.youtube ? "SaveX doesn't save YouTube videos." : r.needsPermission ? 'Press Look again and allow SaveX on this site, or turn on Settings > Any site.' : r.error);
  }
  PG.found = r;
  PG.chosen = new Set([...PG.chosen].filter(u => r.items.some(i => i.url === u)));
  renderPage();
}

function pgEmpty(title, text) {
  $('#pgEmpty').hidden = false; $('#pgGrid').innerHTML = '';
  $('#pgEmptyTitle').textContent = title; $('#pgEmptyText').textContent = text;
}

const pgKind = (i) => i.kind === 'hls' || i.kind === 'dash' ? 'video' : i.kind;
const SMALL = 300;
function pgVisible() {
  const items = PG.found?.items || [];
  const small = $('#pgSmall').checked;
  return items.filter(i => (PG.filter === 'all' || pgKind(i) === PG.filter) && (small || i.kind !== 'image' || !i.w || Math.max(i.w, i.h) >= SMALL))
    .sort((a, b) => (pgKind(a) === 'image') - (pgKind(b) === 'image') || (b.w * b.h) - (a.w * a.h));
}

function renderPage() {
  const f = PG.found;
  const note = $('#pgNote');
  const tg = /(^|\.)telegram\.org$/.test((() => { try { return new URL(f?.page || PG.tab?.url || '').hostname; } catch { return ''; } })());
  const notes = [];
  if (tg) notes.push('Telegram only has the messages near what you see, and loads a photo when it comes into view. Look through the whole page scrolls back through the chat and gathers everything. Photos are the size Telegram showed them in the chat; open one first for its full size. A video that hasn\'t played yet isn\'t loaded: play it for a moment. Keep this tab open until saving finishes.');
  if (f?.hiddenVideos) notes.push(`A video on this page plays from a stream SaveX hasn't seen yet. Play it for a few seconds, then press Look again.`);
  if (f?.pageOnly) notes.push(`${f.pageOnly} more can only be saved with the page open: open it, then use Find photos and videos on this page.`);
  note.hidden = !notes.length;
  note.textContent = notes.join(' ');
  if (!f) { $('#pgBar').hidden = true; return; }
  const list = pgVisible();
  $('#pgEmpty').hidden = !!list.length;
  if (!list.length) pgEmpty(f.items.length ? 'Nothing of this kind' : 'No photos or videos found',
    f.items.length ? 'Try another filter, or show small pictures too.' : "Scroll the page so it loads its pictures, or start the video, then press Look again.");
  $('#pgGrid').innerHTML = list.map(i => {
    const k = pgKind(i), stream = i.kind === 'hls' || i.kind === 'dash';
    const pic = i.preview || (i.url.startsWith('blob:') ? null : k === 'image' ? (i.fallbackUrl || i.url) : i.poster);
    const label = stream ? 'Stream' : k === 'image' ? (i.w ? `${i.w}×${i.h}` : 'Photo') : k === 'audio' ? 'Sound' : 'Video';
    return `<div class="pg-item${PG.chosen.has(i.url) ? ' on' : ''}" data-url="${esc(i.url)}" title="${esc(i.alt || i.url)}">
      ${pic ? `<img src="${esc(pic)}" referrerpolicy="no-referrer" loading="lazy" alt="">` : `<div class="ph">${k === 'audio' ? '♪' : '▶'}</div>`}
      <span class="tick"></span>
      <button class="pg-zoom" data-zoom title="View">${I.expand}</button>
      <div class="meta"><span class="kind${stream ? ' stream' : ''}">${esc(label)}${i.upgraded ? ' · HD' : ''}</span>${i.duration ? `<span>${Math.floor(i.duration / 60)}:${String(Math.round(i.duration % 60)).padStart(2, '0')}</span>` : ''}</div>
    </div>`;
  }).join('');
  for (const img of $$('#pgGrid img')) img.addEventListener('error', () => { img.remove(); }, { once: true });
  pgBar();
}
function pgBar() {
  const n = PG.chosen.size;
  $('#pgBar').hidden = !n;
  $('#pgCount').textContent = `${n} selected`;
}

$('#findPage').addEventListener('click', () => { PG.pasted = null; showTab('page'); scanPage({ ask: true }); });
// Look through the whole page: SaveX scrolls it (a chat back to its start, a feed down) and gathers on the way.
let deepRunning = false;
$('#pgDeep').addEventListener('click', async () => {
  const btn = $('#pgDeep');
  if (deepRunning) { btn.textContent = 'Stopping…'; return msg('scanStop', { tabId: PG.tab?.id }); }
  if (PG.pasted) return toast('Open the page itself to look through all of it');
  const tab = PG.tab || await currentTab();
  if (!tab) return;
  PG.tab = tab;
  deepRunning = true;
  btn.textContent = 'Stop';
  const keep = PG.found;
  if (!keep) pgEmpty('Looking through the page…', 'SaveX scrolls it for you. Leave this tab on screen.');
  const followNext = $('#pgFollowNext').checked;
  const r = await msg('scanDeep', { tabId: tab.id, followNext });
  deepRunning = false;
  btn.textContent = 'Look through the whole page';
  if (r?.error) return toast(r.error);
  PG.found = r;
  renderPage();
  const pgText = r.pages > 1 ? ` across ${num(r.pages)} pages` : '';
  toast(`Found ${num(r.items.length)} after ${num(r.steps || 0)} screen${r.steps === 1 ? '' : 's'}${pgText}`);
});
chrome.runtime.onMessage.addListener((m) => {
  if (m?.type !== 'scanProgress' || m.tabId !== PG.tab?.id || !deepRunning) return;
  const pg = m.pages > 1 ? `, page ${num(m.pages)}` : '';
  $('#pgDeep').textContent = `Stop · ${num(m.found)} found, ${num(m.step)} screen${m.step === 1 ? '' : 's'}${pg}`;
});
$('#pgRefresh').addEventListener('click', () => scanPage({ ask: true }));
$('#pgSmall').addEventListener('change', renderPage);
$('#pgFilters').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  PG.filter = b.dataset.v;
  $$('#pgFilters button').forEach(x => x.classList.toggle('on', x === b));
  renderPage();
});
$('#pgGrid').addEventListener('click', (e) => {
  const el = e.target.closest('.pg-item'); if (!el) return;
  if (e.target.closest('[data-zoom]')) return viewPageItem(el.dataset.url);
  const u = el.dataset.url;
  PG.chosen.has(u) ? PG.chosen.delete(u) : PG.chosen.add(u);
  el.classList.toggle('on', PG.chosen.has(u));
  pgBar();
});
$('#pgGrid').addEventListener('dblclick', (e) => { const el = e.target.closest('.pg-item'); if (el) viewPageItem(el.dataset.url); });
$('#pgAll').addEventListener('click', () => { for (const i of pgVisible()) PG.chosen.add(i.url); renderPage(); });
$('#pgClear').addEventListener('click', () => { PG.chosen.clear(); renderPage(); });
$('#pgSave').addEventListener('click', async () => {
  const f = PG.found; if (!f) return;
  const r = await savePageItems(f.items.filter(i => PG.chosen.has(i.url)));
  if (r) { PG.chosen.clear(); renderPage(); }
});
async function savePageItems(items) {
  const f = PG.found;
  if (!f || !items.length) return null;
  // SaveX reads each file before saving it (to check for copies, tell what it is, and encrypt it). Chrome asks
  // once for the servers they're on, unless Any site is on; without that, photos and videos are still saved
  // as Chrome saves a link, and streams can't be.
  const origins = [...new Set(items.flatMap(i => [i.url, i.poster]).filter(Boolean).map(u => { try { return new URL(u).origin + '/*'; } catch { return null; } }).filter(Boolean))];
  if (!await chrome.permissions.contains(ANY).catch(() => false)) await chrome.permissions.request({ origins }).catch(() => false);
  const r = await msg('saveWebMedia', { page: f.page, title: f.title, published: f.published, items });
  if (r.error) { toast(r.error); return null; }
  toast(r.queued ? `Saving ${r.queued} file${r.queued > 1 ? 's' : ''} from ${r.site}${r.resumed ? ' · downloads resumed' : ''}` : 'Already saved');
  refresh();
  return r;
}
// The tab you look at changes: so does the list, when this view is open.
let pgTimer = null;
const pgFollow = () => {
  if (!$('[data-view="page"]').classList.contains('active') || PG.pasted) return;
  clearTimeout(pgTimer); pgTimer = setTimeout(() => scanPage(), 400);
};
chrome.tabs.onActivated.addListener(pgFollow);
chrome.tabs.onUpdated.addListener((id, info) => { if (info.status === 'complete' && id === PG.tab?.id) pgFollow(); });
chrome.runtime.onMessage.addListener((m) => { if (m?.type === 'showPage') { PG.pasted = null; showTab('page'); scanPage(); } });
chrome.storage.session.get('openView').then(({ openView }) => {
  if (openView === 'page') { chrome.storage.session.remove('openView'); showTab('page'); scanPage(); }
}).catch(() => {});

if ($('[data-view="page"]').classList.contains('active')) scanPage();     // (the panel reopened on it)

// Settings > Any site: Chrome's permission for every site (asked for here; turned off here or in Chrome).
async function renderAnySite() { $('#anySite').checked = await chrome.permissions.contains(ANY).catch(() => false); }
renderAnySite();
$('#anySite').addEventListener('change', async (e) => {
  const on = e.target.checked;
  const ok = on ? await chrome.permissions.request(ANY).catch(() => false) : await chrome.permissions.remove(ANY).catch(() => false);
  if (!ok && on) toast('Chrome didn\'t allow it');
  await msg('anySite');
  renderAnySite();
});

// ------------------------------------------------------------------ viewer
// Photos and videos big, in the panel: what "This page" found (before saving), and a Library post's media.
// A picture fits the panel; click it for full size. Videos play, with picture-in-picture for a bigger player.
// HLS streams play through hls.js (vendor/hlsjs, loaded when first needed). What only its page can read
// (Telegram's blob: media) is read there and sent here, like saving (background.js, previewPull).
const V = { list: [], i: 0, mode: 'page', urls: new Map(), hls: null, token: 0 };

function viewPageItem(url) {
  const list = pgVisible();
  const i = list.findIndex(x => x.url === url);
  if (i >= 0) openViewer(list.map(x => ({ ...x, kind: pgKind(x), stream: x.kind === 'hls' || x.kind === 'dash' ? x.kind : null })), i, 'page');
}
function libraryMedia(p) {
  const web = p.platform === 'web';
  return (p.media || []).map(m => ({
    url: m.url, stream: m.stream || null, pull: m.pull || null, preview: m.thumb?.startsWith('data:') ? m.thumb : null,
    kind: m.kind === 'gif' ? (/\.gif(?:$|[?#])/i.test(m.url) ? 'image' : 'video') : m.kind,
    poster: m.poster || (m.kind === 'video' ? m.thumb : null), web, platform: p.platform,
    postId: p.id, post: p, username: p.user?.username || '',
    title: web ? (p.caption || p.user?.username) : '@' + (p.user?.username || ''), page: p.url,
  }));
}

function openViewer(list, i, mode) {
  if (!list.length) return;
  Object.assign(V, { list, i, mode });
  $('#viewer').hidden = false;
  document.addEventListener('keydown', viewerKeys, true);
  const page = mode === 'page' ? PG.found?.page : list[0].page;
  const urls = list.filter(x => !x.pull && /^https?:/.test(x.url)).flatMap(x => [x.url, x.poster]).filter(Boolean);
  if (page && (mode === 'page' || list.some(x => x.web))) msg('previewPrepare', { urls, page }).catch(() => {});
  showViewer();
}
function closeViewer() {
  stopMedia();
  for (const u of V.urls.values()) URL.revokeObjectURL(u);
  V.urls.clear();
  $('#viewer').hidden = true;
  $('#vwStage').replaceChildren();
  document.removeEventListener('keydown', viewerKeys, true);
  if (V.mode === 'page') renderPage();
}
function stopMedia() {
  V.token++;
  if (V.hls) { try { V.hls.destroy(); } catch { /* gone */ } V.hls = null; }
  for (const m of $$('#vwStage video, #vwStage audio')) { m.pause(); m.removeAttribute('src'); m.load(); }
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
}
function viewerKeys(e) {
  if (e.target && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName))) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeViewer(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); stepViewer(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); stepViewer(1); }
  else if (V.mode === 'library' && V.list[V.i]?.postId) {
    const k = e.key.toLowerCase();
    if (k === 's') { e.preventDefault(); triageAction('save'); }
    else if (k === 'x') { e.preventDefault(); triageAction('dismiss'); }
    else if (k === 'n') { e.preventDefault(); triageAction('nsfw'); }
    else if (k === 'b') { e.preventDefault(); triageAction('block'); }
    else if (/^[1-5]$/.test(k)) {
      const folder = (S.quickFolders || DEFAULTS.quickFolders)[Number(k) - 1];
      if (folder) { e.preventDefault(); triageAction('folder', folder); }
    }
  }
}

async function triageAction(act, folder = null) {
  const it = V.list[V.i];
  if (!it?.postId) return;
  const u = it.username;
  if (act === 'save' || act === 'folder') {
    const r = await msg('downloadPosts', { ids: [it.postId], ...(folder ? { folder } : {}) });
    const label = folder ? folder.split('/').pop() : 'Downloads';
    toast(r?.queued ? `Saving to ${label}${r.resumed ? ' · resumed' : ''}` : 'Already saved');
    refresh();
    if (V.i < V.list.length - 1) stepViewer(1);
    return;
  }
  if (act === 'dismiss') {
    await msg('dismissPost', { id: it.postId, dismissed: true });
    posts = posts.filter(p => p.id !== it.postId);
    V.list = V.list.filter(x => x.postId !== it.postId);
    toast('Dismissed from Library');
    renderLibrary();
    if (!V.list.length) return closeViewer();
    if (V.i >= V.list.length) V.i = V.list.length - 1;
    return showViewer();
  }
  if (act === 'nsfw' && u) {
    const on = !S.nsfwUsers.includes(u);
    await patchSetting('nsfwUsers', on ? [...S.nsfwUsers, u] : S.nsfwUsers.filter(x => x !== u));
    fillSettings(); renderLibrary();
    toast(on ? `@${u} tagged NSFW` : `@${u} untagged`);
    return;
  }
  if (act === 'block' && u) {
    if (!S.blockUsers.includes(u)) await patchSetting('blockUsers', [...S.blockUsers, u]);
    fillSettings();
    toast(`@${u} blocked from auto-saving`);
    if (V.i < V.list.length - 1) stepViewer(1);
  }
}
function stepViewer(d) {
  const n = V.i + d;
  if (n < 0 || n >= V.list.length) return;
  V.i = n; showViewer();
}

function vwMessage(title, text, pic) {
  const box = document.createElement('div');
  box.className = 'vw-msg';
  box.innerHTML = `${pic ? `<img src="${esc(pic)}" alt="">` : ''}<b>${esc(title)}</b>${text ? `<span>${esc(text)}</span>` : ''}`;
  return box;
}

async function showViewer() {
  stopMedia();
  const token = V.token;
  const it = V.list[V.i];
  const stage = $('#vwStage');
  stage.classList.remove('zoom');
  const host = (() => { try { return new URL(it.url.replace(/^blob:/, '')).hostname; } catch { return ''; } })();
  const kindName = it.stream ? 'Stream' : it.kind === 'image' ? 'Photo' : it.kind === 'audio' ? 'Sound' : 'Video';
  $('#vwTitle').textContent = it.title || (V.mode === 'page' ? PG.found?.title : '') || host || kindName;
  $('#vwSub').textContent = [`${V.i + 1} of ${V.list.length}`, kindName, it.w ? `${it.w}×${it.h}` : '', host].filter(Boolean).join(' · ');
  $('#vwPrev').hidden = V.i === 0;
  $('#vwNext').hidden = V.i >= V.list.length - 1;
  $('#vwTab').hidden = !/^https?:/.test(it.url) || !!it.stream;
  $('#vwPip').hidden = true;
  $('#vwBar').hidden = V.mode !== 'page';
  const showTriage = V.mode === 'library' && !!it.postId;
  $('#vwTriage').hidden = !showTriage;
  if (showTriage) {
    const folders = (S.quickFolders || DEFAULTS.quickFolders).slice(0, 5);
    $('#vwFolders').innerHTML = folders.map((f, idx) =>
      `<button type="button" data-f="${esc(f)}" title="Save to ${esc(f)} (key ${idx + 1})"><span class="kbd">${idx + 1}</span>${esc(f.split('/').pop())}</button>`
    ).join('');
  }
  if (V.mode === 'page') $('#vwPick').textContent = PG.chosen.has(it.url) ? '✓ Selected' : 'Select';
  stage.replaceChildren(vwMessage('Loading…', '', it.preview));

  let src = it.url;
  try {
    if (it.pull) src = await pulledPreview(it, (f) => { if (token === V.token) stage.replaceChildren(vwMessage(`Getting it from the page… ${Math.round(f * 100)}%`, '', it.preview)); });
    else if (it.kind === 'image' && !it.web && V.mode === 'library') src = await platformImage(it.url);
  } catch (e) {
    if (token === V.token) stage.replaceChildren(vwMessage("Can't show this here", e.message, it.preview));
    return;
  }
  if (token !== V.token) return;

  if (it.kind === 'image') {
    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    img.alt = it.alt || '';
    img.onerror = () => { if (token === V.token) stage.replaceChildren(vwMessage("This picture didn't load", 'The site may only show it on its own page.', it.preview)); };
    img.onclick = () => stage.classList.toggle('zoom');
    img.src = src;
    stage.replaceChildren(img);
    return;
  }
  const media = document.createElement(it.kind === 'audio' ? 'audio' : 'video');
  Object.assign(media, { controls: true, autoplay: true, playsInline: true });
  if (it.poster && /^(https?|data):/.test(it.poster)) media.poster = it.poster;
  media.onerror = () => { if (token === V.token && !V.hls) stage.replaceChildren(vwMessage("This can't play here", it.stream ? '' : 'The site may only play it on its own page, or the link has expired.', it.preview || it.poster)); };
  stage.replaceChildren(media);
  if (it.kind === 'video' && document.pictureInPictureEnabled) {
    $('#vwPip').hidden = false;
  }
  if (it.stream === 'dash') {
    if (media.canPlayType('application/dash+xml')) media.src = src;
    else stage.replaceChildren(vwMessage("This kind of stream can't play here", 'Save it: SaveX joins its pieces into one MP4 you can watch.', it.preview || it.poster));
    return;
  }
  if (it.stream === 'hls' && !media.canPlayType('application/vnd.apple.mpegurl')) {
    const Hls = await loadHls().catch(() => null);
    if (token !== V.token) return;
    if (!Hls?.isSupported()) return stage.replaceChildren(vwMessage("This stream can't play here", 'Save it to watch it.', it.preview || it.poster));
    const hls = V.hls = new Hls({ enableWorker: false, maxBufferLength: 30 });
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (!data.fatal || token !== V.token) return;
      stage.replaceChildren(vwMessage("This stream didn't play", /key|drm|emeKeySystem/i.test(data.details || '') ? 'It is protected.' : 'Its server may only let its own page play it. Saving may still work.', it.preview || it.poster));
    });
    hls.loadSource(src);
    hls.attachMedia(media);
    return;
  }
  media.src = src;
}

let hlsLoading = null;
function loadHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  hlsLoading ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '../../vendor/hlsjs/hls.min.js';
    s.onload = () => resolve(window.Hls);
    s.onerror = () => { hlsLoading = null; reject(new Error('The player did not load')); };
    document.head.append(s);
  });
  return hlsLoading;
}

// A picture from one of the platforms: their servers only hand it to SaveX itself (as for the Library's thumbnails).
async function platformImage(url) {
  if (!allowedMediaUrl(url)) throw new Error('Not from a site SaveX saves from');
  const r = await fetch(url, { credentials: 'omit' });
  if (!r.ok) throw new Error(r.status === 403 || r.status === 410 ? 'The link expired: open the post again to see it' : `The site answered ${r.status}`);
  const u = URL.createObjectURL(await r.blob());
  V.urls.set('img:' + url, u);
  return u;
}

// What only its page can read, read there and sent here over a port named "savex-preview".
const previewPulls = new Map();     // id -> { parts, size, total, resolve, reject, heard }
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'savex-preview') return;
  port.onMessage.addListener((m) => {
    const e = previewPulls.get(m?.id);
    if (!e) return;                    // another panel's
    if (m.error) { previewPulls.delete(m.id); return e.reject(new Error(m.error)); }
    if (m.b64) {
      const bin = atob(m.b64), b = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
      e.parts.push(b); e.size += b.length;
      e.heard(Math.min(0.99, e.size / Math.max(e.size, e.total || 0, 1)));
    }
    if (m.done) { previewPulls.delete(m.id); e.resolve(new Blob(e.parts, { type: m.type || '' })); }
  });
});
async function pulledPreview(it, heard) {
  const have = V.urls.get(it.url);
  if (have) return have;
  const id = crypto.randomUUID();
  const done = new Promise((resolve, reject) => previewPulls.set(id, { parts: [], size: 0, total: 0, resolve, reject, heard }));
  const r = await msg('previewPull', { pull: it.pull, url: it.url, id });
  if (r?.error) { previewPulls.delete(id); throw new Error(r.error); }
  const blob = await done;
  // A few at a time are kept, so going back and forth doesn't read them again.
  if (V.urls.size >= 6) { const [k, old] = V.urls.entries().next().value; URL.revokeObjectURL(old); V.urls.delete(k); }
  const u = URL.createObjectURL(blob);
  V.urls.set(it.url, u);
  return u;
}

$('#vwClose').addEventListener('click', closeViewer);
$('#vwPrev').addEventListener('click', () => stepViewer(-1));
$('#vwNext').addEventListener('click', () => stepViewer(1));
$('#vwStage').addEventListener('click', (e) => { if (e.target === e.currentTarget && !e.currentTarget.classList.contains('zoom')) closeViewer(); });
$('#vwTab').addEventListener('click', () => { const it = V.list[V.i]; if (/^https?:/.test(it?.url || '')) chrome.tabs.create({ url: it.url }); });
$('#vwPip').addEventListener('click', () => { const v = $('#vwStage video'); if (v) v.requestPictureInPicture().catch(e => toast(e.message)); });
$('#vwPick').addEventListener('click', () => {
  const it = V.list[V.i];
  PG.chosen.has(it.url) ? PG.chosen.delete(it.url) : PG.chosen.add(it.url);
  $('#vwPick').textContent = PG.chosen.has(it.url) ? '✓ Selected' : 'Select';
  pgBar();
});
$('#vwSave').addEventListener('click', async () => {
  const it = V.list[V.i];
  const found = PG.found?.items.find(x => x.url === it.url);
  if (found && await savePageItems([found])) { PG.chosen.delete(it.url); $('#vwPick').textContent = 'Select'; pgBar(); }
});
$('#vwTrSave').addEventListener('click', () => triageAction('save'));
$('#vwTrDismiss').addEventListener('click', () => triageAction('dismiss'));
$('#vwTrNsfw').addEventListener('click', () => triageAction('nsfw'));
$('#vwTrBlock').addEventListener('click', () => triageAction('block'));
$('#vwFolders').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-f]');
  if (b) triageAction('folder', b.dataset.f);
});

// ------------------------------------------------------------------ local duplicate folder cleaner
let dedupePreviewUrls = [];
function clearDedupeUrls() { for (const u of dedupePreviewUrls) URL.revokeObjectURL(u); dedupePreviewUrls = []; }
async function imageDims(file) {
  try {
    const bmp = await createImageBitmap(file);
    const out = { w: bmp.width, h: bmp.height };
    bmp.close();
    return out;
  } catch { return { w: 0, h: 0 }; }
}
$('#dedupeBtn').addEventListener('click', async () => {
  let dir;
  try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }); }
  catch (e) {
    if (e.name === 'AbortError') return;
    toast('Folder picking is unavailable here. Opening a full tab…');
    return chrome.tabs.create({ url: chrome.runtime.getURL('src/app/app.html#settings') });
  }
  clearDedupeUrls();
  const status = $('#dedupeStatus'), btn = $('#dedupeBtn'), box = $('#dedupeBox');
  btn.disabled = true; box.hidden = true; box.innerHTML = '';
  const RX = /\.(jpe?g|png|webp|gif|heic|avif|mp4|mov|webm|m4v)$/i;
  const records = [];
  async function walk(handle, prefix) {
    for await (const [name, h] of handle.entries()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (h.kind === 'directory') { await walk(h, path); continue; }
      if (!RX.test(name)) continue;
      try {
        const file = await h.getFile();
        const isVideo = /\.(mp4|mov|webm|m4v)$/i.test(name);
        const sha256 = await sha256Hex(await file.arrayBuffer());
        const phash = isVideo ? null : await dHash(file).catch(() => null);
        const dims = isVideo ? { w: 0, h: 0 } : await imageDims(file);
        records.push({ path, name, dir: handle, file, size: file.size, kind: isVideo ? 'video' : 'image', sha256, phash, w: dims.w, h: dims.h });
      } catch { /* unreadable */ }
      if (records.length % 10 === 0) status.textContent = `Scanning… ${num(records.length)} files`;
    }
  }
  try {
    await walk(dir, '');
    const groups = groupDuplicates(records, S.perceptualThreshold ?? 6);
    if (!groups.length) {
      status.textContent = `Scanned ${num(records.length)} files in "${dir.name}" · no duplicates found.`;
    } else {
      const totalDupes = groups.reduce((n, g) => n + g.dupes.length, 0);
      const reclaim = groups.reduce((n, g) => n + g.reclaimBytes, 0);
      status.textContent = `Found ${num(groups.length)} duplicate group${groups.length === 1 ? '' : 's'} (${num(totalDupes)} extra files, ${bytes(reclaim)} reclaimable).`;
      showDedupeGroups(groups);
    }
  } catch (e) { status.textContent = 'Scan stopped: ' + e.message; }
  btn.disabled = false;
});

function showDedupeGroups(groups) {
  const box = $('#dedupeBox');
  const flatMap = new Map();
  let seq = 0;
  box.hidden = false;
  box.innerHTML = `<div class="enc-list">${groups.slice(0, 120).map((g, gi) => {
    const rows = g.items.map((it) => {
      const id = 'dd_' + (++seq);
      flatMap.set(id, it);
      const isKeep = it === g.keep;
      let thumb = '';
      if (it.kind === 'image' && dedupePreviewUrls.length < 180) {
        const u = URL.createObjectURL(it.file);
        dedupePreviewUrls.push(u);
        thumb = `<img src="${u}" alt="">`;
      }
      return `<label class="dd-row"><input type="checkbox" data-dd="${id}" ${isKeep ? '' : 'checked'}>${thumb}<span class="dd-info"><b>${esc(it.path)}</b><small>${[it.w ? `${it.w}×${it.h}` : '', bytes(it.size)].filter(Boolean).join(' · ')}</small></span>${isKeep ? '<span class="dd-keep">Best</span>' : ''}</label>`;
    }).join('');
    return `<div class="dd-group"><div class="dd-head"><b>Group #${gi + 1} · ${g.reason === 'exact' ? 'Exact match' : 'Visual match'}</b><span>${g.items.length} files</span></div>${rows}</div>`;
  }).join('')}</div>
  <div class="field-row"><button class="btn primary" id="dedupeDel" type="button"></button><button class="link" id="dedupeCancel" type="button">Close</button></div>`;
  const chosen = () => $$('input[data-dd]:checked', box).map(i => flatMap.get(i.dataset.dd)).filter(Boolean);
  const syncLabel = () => {
    const list = chosen();
    const sum = list.reduce((n, f) => n + f.size, 0);
    $('#dedupeDel').textContent = `Delete ${num(list.length)} selected (${bytes(sum)})`;
    $('#dedupeDel').disabled = !list.length;
  };
  box.onchange = syncLabel;
  syncLabel();
  $('#dedupeCancel').addEventListener('click', () => { clearDedupeUrls(); box.hidden = true; box.innerHTML = ''; });
  $('#dedupeDel').addEventListener('click', async () => {
    const list = chosen();
    if (!list.length) return;
    if (!confirm(`Permanently delete ${list.length} duplicate file${list.length === 1 ? '' : 's'} from disk?`)) return;
    let deleted = 0, failed = 0;
    for (const it of list) {
      try { await it.dir.removeEntry(it.name); deleted++; } catch { failed++; }
    }
    clearDedupeUrls();
    box.hidden = true; box.innerHTML = '';
    $('#dedupeStatus').textContent = `Deleted ${num(deleted)} duplicate file${deleted === 1 ? '' : 's'}${failed ? ` (${failed} failed)` : ''}.`;
    toast(`Deleted ${num(deleted)} duplicate files`);
  });
}

function saveFile(name, text, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
$('#exportIndex').addEventListener('click', async () => {
  const r = await msg('exportIndex');
  saveFile(`savex-index-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(r.files || [], null, 1));
});
$('#resetIndex').addEventListener('click', async () => {
  if (!confirm('Forget every file hash? Previously saved media could then be downloaded again.')) return;
  await msg('resetIndex'); toast('SaveX forgot all saved files'); refresh(); loadPosts();
});
$('#galBuild').addEventListener('click', async () => {
  const r = await msg('buildGallery', { username: $('#galUser').value.trim().replace(/^@/, '') });
  toast(r.error || `Gallery with ${num(r.count)} files saved to Downloads/${r.path}`);
});
$('#exportSettings').addEventListener('click', () => {
  const { savedCreators, ...rest } = S;
  saveFile('savex-settings.json', JSON.stringify({ ...rest, savedCreators }, null, 2));
});
$('#importSettings').addEventListener('click', () => $('#importFile').click());
$('#importFile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    const clean = Object.fromEntries(Object.entries(data).filter(([k]) => k in DEFAULTS));
    S = await saveSettings(clean); fillSettings(); renderCreators(); toast('Settings imported');
  } catch { toast('That file is not a SaveX settings export'); }
  e.target.value = '';
});
$('#exportBackup').addEventListener('click', async () => {
  const r = await msg('exportBackup');
  if (r?.error) return toast(r.error);
  saveFile(`savex-backup-${new Date().toISOString().slice(0, 10)}.savex`, JSON.stringify(r), 'application/json');
  toast(`Exported backup (${num((r.files || []).length)} hashes)`);
});
$('#importBackup').addEventListener('click', () => $('#importBackupFile').click());
$('#importBackupFile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const backup = JSON.parse(await f.text());
    const r = await msg('importBackup', { backup });
    if (r?.error) toast(r.error);
    else {
      S = await loadSettings(); fillSettings(); renderCreators(); refresh();
      toast(`Backup restored · ${num(r.hashesAdded || 0)} new file hashes imported`);
    }
  } catch { toast('That file is not a valid SaveX backup (.savex)'); }
  e.target.value = '';
});
$('#clearLibrary').addEventListener('click', async () => {
  if (!confirm('Remove all captured posts from the Library? Your files and hash index stay.')) return;
  await msg('clearLibrary'); selected.clear(); loadPosts();
});
async function clearAllHistory() {
  if (!confirm('Clear all history (Library, downloads log, stats, archive jobs, suggested creators, and error log)? Your downloaded files and duplicate index stay.')) return;
  const r = await msg('clearHistory');
  if (r?.error) return toast(r.error);
  selected.clear();
  $('#diag').hidden = true;
  $('#diagOut').textContent = '';
  await Promise.all([refresh(), loadPosts()]);
  toast('History cleared · your downloaded files stay');
}
$('#clearHistory').addEventListener('click', clearAllHistory);

// ------------------------------------------------------------------ live updates
let refreshing = false, again = false;
async function refresh() {
  if (refreshing) { again = true; return; }
  refreshing = true;
  try {
    A = await msg('getState');
    if (!A || A.error) { A = A || { error: 'no answer' }; renderStatus(); return; }
    if (A?.settings) S = mergeDefaults(A.settings);
    // One broken view must not take the others down with it.
    for (const render of [renderActivity, renderJobs, renderCreators, renderHunt]) {
      try { render(); } catch (e) { console.error('SaveX render', render.name, e); }
    }
    $('#dlWarn').hidden = A?.downloadWarning?.kind !== 'savePrompt';
    if (A?.browser) {
      $('#dlWarnTitle').textContent = `${A.browser} is holding downloads`;
      $('#dlWarnText').textContent = `A file waited a long time for a Save dialog. Turn off ${A.askSetting} in ${A.browser}'s download settings, then retry. Already off? Dismiss this: it clears by itself once files save.`;
    }
    if ($('[data-view="rules"]').classList.contains('active')) renderAiStatus();
  } finally {
    refreshing = false;
    if (again) { again = false; refresh(); }
  }
}

let libT = null;
chrome.runtime.onMessage.addListener((m) => {
  if (m?.type !== 'ui:update') return;
  refresh();
  if ($('[data-view="library"]').classList.contains('active')) {
    clearTimeout(libT); libT = setTimeout(loadPosts, 600);
  }
});
chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'local' && c.settings) { S = mergeDefaults({ ...S, ...c.settings.newValue }); loadSettings().then(s => { S = s; fillSettings(); renderCreators(); }); }
});
setInterval(() => { if (!document.hidden) refresh(); }, 15000);

// ------------------------------------------------------------------ boot
(async () => {
  S = await loadSettings();
  bindSettings();
  fillSettings();
  showTab(store.get('tab', 'library'));
  await Promise.all([refresh(), loadPosts()]);
  const { openRedditUser } = await chrome.storage.session.get('openRedditUser').catch(() => ({}));
  if (openRedditUser) {
    chrome.storage.session.remove('openRedditUser').catch(() => {});
    openRedditInspect(openRedditUser, 250);
  }
})();
