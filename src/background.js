// SaveX service worker: library, rules, download queue, hash index, hunt mode, archive jobs
// and creator sync. Platform-specific knowledge lives in src/platforms/; this file is shared.
import * as db from './lib/db.js';
import { DEFAULTS, loadSettings, saveSettings, evaluate, isNsfw, needsAi, renderFilename, extFor } from './lib/settings.js';
import { splitHash, hamming } from './lib/hash.js';
import { wantsEncryption, EXT as SXE_EXT } from './lib/sxe.js';
import { allowedMediaUrl, allowedWebMediaUrl, isYouTube, siteOrigins } from './lib/hosts.js';
import { buildGalleryHtml } from './lib/gallery.js';
import { orderThreadPosts, buildThreadHtml, buildThreadMarkdown } from './lib/thread.js';
import { upgradeImageUrl } from './lib/url-upgrade.js';
import { clearAllHistory } from './lib/history.js';
import { PLATFORMS, platformOf, platformForUrl, ALL_MATCHES, DEFAULT_PLATFORM, findPostLink, parsePostLink, isLoginWall } from './platforms/registry.js';
import { fetchHiddenRedditProfile, buildRedditTranscriptHtml, buildRedditTranscriptJson, resolveExternalRedditMedia, formatSourceSummary } from './platforms/reddit/archive.js';

// Bumped whenever the panel <-> background message format changes, so an out-of-date
// background (extension updated but not restarted) is detected instead of misbehaving.
const API_VERSION = 5;
let settings = { ...DEFAULTS };
// Edge words its download settings differently and has its own settings pages.
const EDGE = !!navigator.userAgentData?.brands?.some(b => /edge/i.test(b.brand));
const BROWSER = EDGE ? 'Edge' : 'Chrome';
const ASK_SETTING = EDGE ? '"Ask me where to save each file before downloading"' : '"Ask where to save each file before downloading"';
const ready = (async () => {
  await mediaHeaderRules().catch(e => console.warn('SaveX: media header rules', e));
  settings = await loadSettings();
  await recoverQueue();
  runNextJob(); // clears ghost archives left by a closed window or browser restart
})();

// Some sites' media servers only answer requests that come "from" the site (TikTok checks the
// Referer). Session rules add it to SaveX's own requests for those hosts, nothing else.
async function mediaHeaderRules() {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;
  const rules = Object.values(PLATFORMS).filter(p => p.mediaFetch?.referer && p.mediaFetch?.hosts?.length).map((p, i) => ({
    id: 9000 + i,
    priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Referer', operation: 'set', value: p.mediaFetch.referer }] },
    condition: { requestDomains: p.mediaFetch.hosts, initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest', 'other', 'media', 'image'] },
  }));
  const old = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: old.map(r => r.id).filter(id => id >= 9000 && id < 9100), addRules: rules });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    // Compare stored values: `settings` may already have been updated by the code that saved.
    const was = !!changes.settings.oldValue?.hunt?.enabled;
    const now = !!changes.settings.newValue?.hunt?.enabled;
    loadSettings().then(s => {
      settings = s;
      armAlarms(); pump();
      if (now && !was) startRound({ force: true });
      if (!now && was) stopHunt();
    });
  }
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  setupContextMenu();
  await armAlarms();
  await ready;
  if (reason === 'install') chrome.tabs.create({ url: 'https://xo.st/savex-extension' }).catch(() => {});
  if (reason === 'update') chrome.storage.local.remove('downloadWarning');
});

chrome.runtime.onStartup.addListener(async () => {
  await ready;
  armAlarms();
  // Windows from the last session are gone; resume hunting shortly after launch.
  if (settings.hunt.enabled) {
    await setHunt({ phase: 'resting', tabId: null, windowId: null, step: null, nextAt: Date.now() + 60e3 });
    chrome.alarms.create('hunt', { when: Date.now() + 60e3 });
  }
});

// ---------------------------------------------------------------- broadcast helpers
let uiTimer = null;
function notifyUI() {
  if (uiTimer) return;
  uiTimer = setTimeout(() => {
    uiTimer = null;
    chrome.runtime.sendMessage({ type: 'ui:update' }).catch(() => {});
  }, 400);
}

async function pushPostStatus(postIds) {
  const posts = (await db.getMany('posts', [...new Set(postIds)])).filter(Boolean);
  const statuses = Object.fromEntries(posts.map(p => [p.code, statusOf(p)]));
  const tabs = await chrome.tabs.query({ url: ALL_MATCHES });
  for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: 'postStatus', statuses }).catch(() => {});
}

function notify(id, title, message) {
  if (!settings.notifications) return;
  chrome.notifications.create(id + ':' + Date.now(), {
    type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title, message, priority: 0,
  }).catch(() => {});
}

async function bumpStats(patch) {
  const { stats = {} } = await chrome.storage.local.get('stats');
  for (const [k, v] of Object.entries(patch)) stats[k] = (stats[k] || 0) + v;
  await chrome.storage.local.set({ stats });
}

// ---------------------------------------------------------------- hash index
// In-memory view of the `files` store, loaded lazily once per worker lifetime.
const index = { loaded: null, sha: new Map(), asset: new Map(), phash: [], savedPosts: new Set() };

function indexAdd(rec) {
  index.sha.set(rec.sha256, rec);
  if (rec.assetId) index.asset.set(rec.assetId, rec.sha256);
  if (rec.phash) index.phash.push({ h: splitHash(rec.phash), sha: rec.sha256, kind: rec.kind === 'video' ? 'video' : 'image' });
  if (rec.postId) index.savedPosts.add(rec.postId);
}
function indexRemove(sha) {
  const rec = index.sha.get(sha);
  if (!rec) return;
  index.sha.delete(sha);
  if (rec.assetId && index.asset.get(rec.assetId) === sha) index.asset.delete(rec.assetId);
  index.phash = index.phash.filter(p => p.sha !== sha);
}
function loadIndex() {
  if (!index.loaded) {
    index.loaded = db.getAll('files').then(all => { for (const r of all) indexAdd(r); });
  }
  return index.loaded;
}
function nearestPhash(phash, kind) {
  if (!phash) return null;
  const h = splitHash(phash);
  let best = null;
  for (const p of index.phash) {
    if (p.kind !== kind) continue;
    const d = hamming(h, p.h);
    if (d <= settings.perceptualThreshold && (!best || d < best.d)) { best = { d, sha: p.sha }; if (d === 0) break; }
  }
  return best;
}

// ---------------------------------------------------------------- posts / library
function statusOf(p) {
  if (activeByPost.get(p.id)) return 'queued';
  if (p.errorCount && !p.savedCount) return 'error';
  if (p.savedCount && p.savedCount >= (p.media?.length || 0)) return 'done';
  if (p.savedCount) return 'partial';
  return 'idle';
}

async function upsertPosts(posts, source) {
  const existing = await db.getMany('posts', posts.map(p => p.id));
  const now = Date.now();
  const records = [];
  const fresh = [];
  posts.forEach((p, i) => {
    const old = existing[i];
    const rec = {
      ...(old || {}),
      ...p,
      platform: p.platform || old?.platform || DEFAULT_PLATFORM,
      username: (p.user?.username || '').toLowerCase(),
      firstSeen: old?.firstSeen || now,
      lastSeen: now,
      source: old?.source || source,
      nsfw: isNsfw(p, settings),
      savedCount: old?.savedCount || 0,
      dupCount: old?.dupCount || 0,
      errorCount: old?.errorCount || 0,
    };
    records.push(rec);
    // Also "fresh" once its media first arrives (Facebook sends a post's parts separately).
    if (!old || (!old.media?.length && p.media?.length)) fresh.push(rec);
  });
  await db.putMany('posts', records);
  if (fresh.length && Math.random() < 0.05) db.prunePosts().catch(() => {});
  return { records, fresh };
}

// ---------------------------------------------------------------- on-device image classifier
// Posts are scanned in the offscreen document. 'high' = a rule decision is waiting on it,
// 'low' = background scan so the Library's NSFW filter works.
const ai = { high: [], low: [], waiting: new Map(), running: false };

function classifyPost(post, priority = 'low') {
  if (!settings.ai.enabled || !post.media?.length || post.ai) return Promise.resolve(post);
  const w = ai.waiting.get(post.id);
  if (w) {
    if (priority === 'high' && !w.high) {
      ai.low = ai.low.filter(id => id !== post.id);
      ai.high.push(post.id);
      w.high = true;
    }
    return w.promise;
  }
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  ai.waiting.set(post.id, { promise, resolve, high: priority === 'high' });
  (priority === 'high' ? ai.high : ai.low).push(post.id);
  runClassifier();
  return promise;
}

async function runClassifier() {
  if (ai.running) return;
  ai.running = true;
  try {
    while (ai.high.length || ai.low.length) {
      const id = ai.high.length ? ai.high.shift() : ai.low.shift();
      const w = ai.waiting.get(id);
      let post = await db.get('posts', id);
      try {
        if (post && !post.ai && post.media?.length && settings.ai.enabled) {
          // Thumbnails are plenty for a 224px model and are usually already in the HTTP cache.
          const urls = post.media.slice(0, 10).map(m => m.thumb || m.poster || (m.kind === 'image' ? m.url : null));
          const res = await offscreen({ op: 'classify', urls });
          if (res?.ok) {
            post = (await db.get('posts', id)) || post;
            post.ai = { items: res.results, at: Date.now() };
            post.nsfw = isNsfw(post, settings);
            await db.put('posts', post);
            await chrome.storage.session.set({ aiBackend: res.backend });
            notifyUI();
          } else if (res?.error) {
            await chrome.storage.session.set({ aiError: res.error });
          }
        }
      } catch (e) {
        await chrome.storage.session.set({ aiError: e.message });
      }
      ai.waiting.delete(id);
      w?.resolve(post);
    }
  } finally {
    ai.running = false;
  }
}

// Serializes post routing so job counters and hunt stats never race.
let routeChain = Promise.resolve();
function serial(fn) {
  routeChain = routeChain.then(fn).catch(e => console.warn('SaveX route', e));
  return routeChain;
}

// ---------------------------------------------------------------- queue
const activeByPost = new Map(); // postId -> pending/active item count
let running = 0;
let lastProgress = Date.now(); // last time the queue moved; used to spot a stuck queue
let paused = false;
const claimed = new Set(); // queue keys currently being processed

// Recent problems, kept so the Diagnose report can show what went wrong.
const problems = [];
function logProblem(where, err) {
  const text = `${new Date().toISOString().slice(11, 19)} ${where}: ${err?.message || err}`;
  problems.push(text);
  if (problems.length > 40) problems.shift();
  console.warn('SaveX', text);
  chrome.storage.local.set({ problems }).catch(() => {});
}
chrome.storage.local.get('problems').then(r => { problems.unshift(...(r.problems || []).slice(-30)); }).catch(() => {});
self.addEventListener('unhandledrejection', (e) => logProblem('unhandled', e.reason));
self.addEventListener('error', (e) => logProblem('error', e.message));

function trackActive(postId, delta) {
  const n = (activeByPost.get(postId) || 0) + delta;
  if (n <= 0) activeByPost.delete(postId); else activeByPost.set(postId, n);
}

async function recoverQueue() {
  const items = await db.getAll('queue');
  const fix = [];
  for (const it of items) {
    if (it.state === 'active' && !it.downloadId) { it.state = 'pending'; fix.push(it); }
    if (it.state === 'pending' || it.state === 'active') trackActive(it.postId, 1);
  }
  await db.putMany('queue', fix);
  ({ paused = false } = await chrome.storage.local.get('paused'));
  await reconcileDownloads(0);
  pump();
}

// Settles queue items whose download finished (or vanished) without us hearing about it.
async function reconcileDownloads(minAgeMs = 30e3) {
  const active = (await db.byIndex('queue', 'state', 'active')).filter(it => it.downloadId && Date.now() - (it.startedAt || 0) >= minAgeMs);
  for (const it of active) {
    await chrome.storage.session.set({ ['dl:' + it.downloadId]: it.key });
    const [dl] = await chrome.downloads.search({ id: it.downloadId });
    if (!dl) {
      // Chrome forgot it (e.g. history cleared): try again from scratch.
      it.state = 'pending'; delete it.downloadId;
      await db.put('queue', it);
      continue;
    }
    if (dl.state !== 'in_progress') await handleDownloadDone(dl.id, dl.state, dl.error);
    else if (!dl.filename) flagSavePrompt();
  }
  if (active.length) pump();
}

// Adds media of a post to the queue. Returns { queued, duplicate }.
async function enqueue(post, media, { source, template, jobId = null }) {
  const allowed = post.platform === 'web' ? allowedWebMediaUrl : allowedMediaUrl;
  media = media.filter(m => !!m.url && allowed(m.url) && allowed(m.fallbackUrl) && allowed(m.poster) && allowed(m.audioUrl));
  await loadIndex();
  const keys = media.map(m => `${post.id}_${m.index}`);
  const existing = await db.getMany('queue', keys);
  const items = [];
  let duplicate = 0;
  media.forEach((m, i) => {
    const old = existing[i];
    if (old && old.state !== 'error') { if (old.state === 'done' || old.state === 'dup') duplicate++; return; }
    if (settings.dedupeAsset && m.assetId && index.asset.has(m.assetId)) { duplicate++; return; }
    items.push({
      key: keys[i], postId: post.id, platform: post.platform || DEFAULT_PLATFORM, code: post.code, username: post.user?.username || '',
      index: m.index, kind: m.kind, url: m.url, fallbackUrl: m.fallbackUrl || null, poster: m.poster || null, thumb: m.thumb || null, audioUrl: m.audioUrl || null,
      assetId: m.assetId || null, nsfw: isNsfw(post, settings), stream: m.stream || null, pull: m.pull || null,
      post: { id: post.id, platform: post.platform || DEFAULT_PLATFORM, code: post.code, takenAt: post.takenAt, caption: post.caption, isReply: !!post.isReply, user: { username: post.user?.username }, url: post.url },
      template, source, jobId, state: 'pending', addedAt: Date.now() + i,
    });
  });
  if (duplicate) {
    bumpStats({ dupes: duplicate });
    const rec = await db.get('posts', post.id);
    if (rec) { rec.dupCount = (rec.dupCount || 0) + duplicate; if (!items.length) rec.savedCount = Math.max(rec.savedCount, rec.media?.length || 0); await db.put('posts', rec); }
  }
  if (!items.length) return { queued: 0, duplicate };
  for (const it of items) trackActive(it.postId, 1);
  await db.putMany('queue', items);
  if (settings.sidecarJson) writeSidecar(post, template).catch(() => {});
  pump();
  notifyUI();
  return { queued: items.length, duplicate };
}

async function pump() {
  await ready;
  if (paused) return;
  const limit = Math.max(1, Math.min(6, Number(settings.concurrency) || 3));
  if (running >= limit) return;
  let pending;
  try { pending = (await db.byIndex('queue', 'state', 'pending')).sort((a, b) => a.addedAt - b.addedAt); }
  catch (e) { return logProblem('pump', e); }
  for (const item of pending) {
    if (running >= limit) break;
    if (claimed.has(item.key)) continue;
    claimed.add(item.key);
    running++;
    const release = () => { running--; claimed.delete(item.key); pump(); };
    try {
      item.state = 'active';
      lastProgress = Date.now();
      await db.put('queue', item);
      notifyUI();     // the side panel switches the row to its live progress bar
    } catch (e) {
      logProblem('pump/claim', e);
      release();
      continue;
    }
    processItem(item)
      .catch(e => { logProblem(`download @${item.username}`, e); return fail(item, e.message); })
      .catch(e => logProblem('fail', e))
      .finally(release);
  }
}

let offscreenReady = null;
async function ensureOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctx.length) return;
  if (!offscreenReady) {
    offscreenReady = chrome.offscreen.createDocument({
      url: 'src/offscreen/offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Hash downloaded media for de-duplication and create blob URLs for chrome.downloads.',
    }).catch(e => { if (!/single offscreen/i.test(e.message)) throw e; }).finally(() => { offscreenReady = null; });
  }
  await offscreenReady;
}
const OFFSCREEN_TIMEOUT = { fetchHash: 180e3, classify: 120e3 };
async function offscreen(msg) {
  await ensureOffscreen();
  const ms = msg.timeout || OFFSCREEN_TIMEOUT[msg.op] || 30e3;
  let timer, res;
  try {
    res = await Promise.race([
      chrome.runtime.sendMessage({ target: 'offscreen', ...msg }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${msg.op} timed out`)), ms); }),
    ]);
  } catch (e) {
    if (/receiving end does not exist|could not establish/i.test(e.message)) res = undefined;
    else throw e;
  } finally {
    clearTimeout(timer);
  }
  // No answer: the offscreen page is there but its code isn't running (it failed to load). It is closed, so the
  // next file makes a fresh one, and the file says why instead of a bare "fetch failed".
  if (res === undefined && msg.op !== 'revoke') {
    logProblem('offscreen', `no answer to ${msg.op}`);
    chrome.offscreen.closeDocument().catch(() => {});
    throw new Error("SaveX's downloader didn't answer. Press Retry; if it keeps happening, use Settings > Check for problems.");
  }
  return res;
}

async function processItem(item) {
  await loadIndex();
  const web = item.platform === 'web';
  let pullId = null;
  if (item.pull) {
    pullId = crypto.randomUUID();
    await ensureOffscreen();
    pullFromTab(item.pull, item.url, pullId).catch(e => offscreen({ op: 'pullFail', id: pullId, error: e.message }).catch(() => {}));
  }
  let res = await offscreen({
    op: 'fetchHash', url: item.url, fallbackUrl: item.fallbackUrl, kind: item.kind, poster: item.poster, audioUrl: item.audioUrl, convertJpg: settings.webpToJpg,
    withCookies: !!platformOf(item.platform).mediaFetch?.cookies, // e.g. TikTok's video links need its cookies
    stream: item.stream, web, pull: pullId, key: item.key, timeout: item.stream || pullId ? 45 * 60e3 : undefined,
  }).catch(e => ({ ok: false, error: e.message }));
  // Refused (Cloudflare's bot check, a link that only works from its own page): the page itself reads the file,
  // the way its video player does, with the site's cookies and its own address as the Referer.
  // (A stream that is locked, live or too long is left alone: no page can change that.)
  const refused = res?.status || (item.stream && !/protected|live stream|too long|YouTube|converter/i.test(res?.error || ''));
  if (!res?.ok && web && !item.pull && refused) {
    const viaPage = await fetchViaPage(item).catch(e => ({ ok: false, error: e.message }));
    if (viaPage?.ok) res = viaPage;
    else if (item.stream) return fail(item, `Couldn't get the stream: ${res?.status ? 'HTTP ' + res.status : res?.error}. Then: ${viaPage?.error || 'no answer'}. Open the page, play the video for a moment, then press Retry.`);
    else if (viaPage?.needsOrigins) {
      item.needsOrigins = viaPage.needsOrigins;
      // Not allowed on the file server: the browser's downloader needs no permission, and the file server's link
      // (good for a few seconds) is fresh. No duplicate check, and never for a file that should be encrypted.
      if (viaPage.directUrl && !wantsEncryption(renderFilename(item.template, item.post, item, extFor('', item.kind, item.url)), settings.encryption)) {
        item.trail = `SaveX isn't allowed on ${new URL(viaPage.directUrl).hostname}, so it tried ${BROWSER}'s downloader instead. Press Allow (or Retry) and say yes so SaveX can get it itself`;
        chrome.runtime.sendMessage({ type: 'dlProgress', key: item.key, got: 0, total: 0, phase: 'chrome' }).catch(() => {});
        return plainDownload(item, viaPage.directUrl);
      }
      return fail(item, viaPage.error);
    }
    else if (viaPage?.redirected) {
      // The file server refused SaveX too (its own bot check): the browser's downloader asks like a tab would, with
      // the pass the player got there. The token in the link is only seconds old.
      if (viaPage.directUrl && !wantsEncryption(renderFilename(item.template, item.post, item, extFor('', item.kind, item.url)), settings.encryption)) {
        item.trail = viaPage.error;
        chrome.runtime.sendMessage({ type: 'dlProgress', key: item.key, got: 0, total: 0, phase: 'chrome' }).catch(() => {});
        return plainDownload(item, viaPage.directUrl);
      }
      return fail(item, `Couldn't get it: ${viaPage.error}`);
    }
    else if (!wantsEncryption(renderFilename(item.template, item.post, item, extFor('', item.kind, item.url)), settings.encryption)) {
      // Last: Chrome's own downloader, as if the link were clicked on its page. It sends the site's cookies (and
      // Cloudflare's pass) like a tab does, follows the link to another server like the video player does, and
      // the Referer rule adds the page. No duplicate check, as SaveX can't read the bytes.
      const stored = await db.get('posts', item.postId).catch(() => null);
      await webReferer([item.url], stored?.url || item.post?.url || new URL(item.url).origin + '/');
      chrome.runtime.sendMessage({ type: 'dlProgress', key: item.key, got: 0, total: 0, phase: 'chrome' }).catch(() => {});
      item.trail = viaPage?.error || '';
      return plainDownload(item);
    } else {
      const host = (() => { try { return new URL(item.url).hostname.replace(/^www\./, ''); } catch { return 'The site'; } })();
      return fail(item, `${host} refused the file (HTTP ${res.status})${viaPage?.error ? '. Then: ' + viaPage.error : ''}. Open the page, play the video for a moment, then press Retry.`);
    }
  }
  // A site whose server doesn't let SaveX read the file (no permission for that server): Chrome can still save
  // it as it would a link, only without the duplicate checks, and never when it should be encrypted.
  if (!res?.ok && web && !item.stream && !item.pull && !res?.status && /failed to fetch|network|cors/i.test(res?.error || '')) return plainDownload(item);
  if (!res?.ok) {
    const reason = res?.status === 403 || res?.status === 410 ? 'Link expired: open the post again to refresh it' : (res?.error || "Couldn't get the file");
    return fail(item, reason);
  }

  // De-duplication. Check and reserve with no await in between, so concurrent
  // workers can't both claim the same content.
  let dupOf = null;
  if (settings.dedupeSha && index.sha.has(res.sha256)) dupOf = { sha: res.sha256, how: 'identical bytes' };
  else if (settings.dedupePerceptual) {
    const near = nearestPhash(res.phash, item.kind === 'video' ? 'video' : 'image');
    if (near) dupOf = { sha: near.sha, how: near.d === 0 ? 'visually identical' : `near-identical (${near.d}/64 bits differ)` };
  }
  item.size = res.size;
  if (res.kind && web) item.kind = res.kind;      // what the file turned out to be
  if (dupOf) {
    offscreen({ op: 'revoke', blobUrl: res.blobUrl });
    const other = index.sha.get(dupOf.sha);
    return finish(item, 'dup', `${dupOf.how}${other?.path ? ' as ' + other.path : ''}`);
  }
  const record = {
    sha256: res.sha256, phash: res.phash, assetId: item.assetId, postId: item.postId, platform: item.platform || DEFAULT_PLATFORM, code: item.code,
    username: (item.username || '').toLowerCase(), kind: item.kind, size: res.size, source: item.source,
    nsfw: item.nsfw, savedAt: Date.now(), path: null,
  };
  indexAdd(record);

  let filename = renderFilename(item.template, item.post, item, extFor(res.mime, item.kind, item.url));
  if (wantsEncryption(filename, settings.encryption)) {
    // Sealed with the password (lib/sxe.js) before it reaches the disk; DDrive's dashboard opens it.
    const sealed = await offscreen({ op: 'seal', blobUrl: res.blobUrl, name: filename.split('/').pop(), mime: res.mime }).catch(e => ({ ok: false, error: e.message }));
    if (!sealed?.ok) {
      indexRemove(res.sha256);
      offscreen({ op: 'revoke', blobUrl: res.blobUrl });
      return fail(item, sealed?.error || 'Encrypting failed');
    }
    res.blobUrl = sealed.blobUrl;
    filename += SXE_EXT;
  }
  let downloadId;
  try {
    downloadId = await chrome.downloads.download({ url: res.blobUrl, filename, conflictAction: 'uniquify', saveAs: false });
  } catch (e) {
    indexRemove(res.sha256);
    offscreen({ op: 'revoke', blobUrl: res.blobUrl });
    return fail(item, e.message);
  }
  // A blob download can finish before we get here, so register the waiter and the
  // id -> item mapping first, then replay any completion we missed.
  const done = waitForDownload(downloadId);
  Object.assign(item, { downloadId, filename, blobUrl: res.blobUrl, record, size: res.size, startedAt: Date.now() });
  await db.put('queue', item);
  await chrome.storage.session.set({ ['dl:' + downloadId]: item.key });
  const early = earlyDone.get(downloadId);
  if (early) {
    earlyDone.delete(downloadId);
    handleDownloadDone(downloadId, early.state, early.error);
  } else {
    const [dl] = await chrome.downloads.search({ id: downloadId });
    if (dl && dl.state !== 'in_progress') handleDownloadDone(downloadId, dl.state, dl.error);
    else checkForSavePrompt(downloadId);
  }
  // Keep this worker slot busy until the file is written.
  await done;
}

/** Reads a web file through its page: an open tab of the page (or of its site), else the page opened out of
 *  sight for as long as it takes. Answers like fetchHash. Steps, each tried when the one before fails:
 *  - a fresh link: signed links expire, so the page is looked at again for the same file's current address;
 *  - streams (HLS/DASH): every piece is asked for by the page, as its player does (the server lets it);
 *  - files: where the link redirects to (a file server, with a short-lived token), then the page reading it. */
async function fetchViaPage(item) {
  // The queue keeps a trimmed copy of the post; the page address is in the stored post (and in newer copies).
  const stored = await db.get('posts', item.postId).catch(() => null);
  const fileOrigin = new URL(item.url).origin;
  // Not known (saved from a bare file link): the file's own site works too, as the request is then same-site.
  const page = [stored?.url, item.post?.url].find(u => /^https?:/.test(u || '')) || fileOrigin + '/';
  const pageOrigin = new URL(page).origin;
  chrome.runtime.sendMessage({ type: 'dlProgress', key: item.key, got: 0, total: 0, phase: 'page' }).catch(() => {});
  const tabs = (await chrome.tabs.query({})).filter(t => t.id && t.url && !t.discarded);
  const origin = (u) => { try { return new URL(u).origin; } catch { return ''; } };
  let tab = tabs.find(t => t.url.split('#')[0] === page.split('#')[0]) || tabs.find(t => origin(t.url) === fileOrigin) || tabs.find(t => origin(t.url) === pageOrigin);
  let windowId = null, openedTab = null;
  const trail = [];   // what each step did, so a failure says where it stopped
  const own = (url, extra = {}) => offscreen({
    op: 'fetchHash', url, kind: item.kind, poster: item.poster, audioUrl: item.audioUrl, convertJpg: settings.webpToJpg,
    withCookies: true, web: true, stream: item.stream, key: item.key, timeout: 45 * 60e3, ...extra,
  }).catch(e => ({ ok: false, error: e.message }));
  try {
    if (!tab) {
      try { const win = await chrome.windows.create({ url: page, focused: false, state: 'minimized' }); windowId = win.id; openedTab = win.tabs[0].id; }
      catch { openedTab = (await chrome.tabs.create({ url: page, active: false })).id; }
      await waitForPage(openedTab);
      // A player that only gets its address once it starts: muted, for a moment.
      await chrome.scripting.executeScript({ target: { tabId: openedTab, allFrames: true }, world: 'MAIN', func: async () => {
        for (const v of document.querySelectorAll('video')) { v.muted = true; v.play?.().catch(() => {}); }
        await new Promise(r => setTimeout(r, 3000));
        for (const v of document.querySelectorAll('video')) v.pause?.();
      } }).catch(() => {});
      tab = { id: openedTab };
    }

    // A fresh link for the same file, if the page now gives it another address.
    const fresh = await freshLink(tab.id, item).catch(() => null);
    if (fresh) {
      await useLink(item, fresh);
      await webReferer([fresh], page);
      trail.push('the page gave a newer link');
      const r = await own(fresh);
      if (r?.ok) return r;
    }

    if (item.stream) {
      // The player asks for the playlist and pieces with the page's cookies, and the servers let the page read
      // them (a script player can only play what it can read), so the page asks for each one for SaveX.
      const frameId = await playerFrame(tab.id, item.url);
      const r = await own(item.url, { viaTab: { tabId: tab.id, frameId } });
      if (r?.ok) return r;
      trail.push(`reading the stream through the page: ${r?.status ? 'HTTP ' + r.status : r?.error || 'no answer'}`);
      return { ok: false, stream: true, error: trail.join('; ') };
    }

    // A signed link that sends the player on to a file server (example.com/video/... -> files.example.com, with a token
    // good for a few seconds): the page asks for it, which gets past the site's bot check, and SaveX reads where
    // it leads. The file server itself doesn't check, so SaveX fetches from there as it would any file.
    const hop = await redirectFromPage(tab.id, item.url).catch(e => ({ url: null, why: e.message }));
    const direct = hop.url;
    trail.push(direct ? `the link leads to ${new URL(direct).hostname}` : `finding where the link leads: ${hop.why}`);
    if (direct && !await chrome.permissions.contains({ origins: [new URL(direct).origin + '/*'] }).catch(() => false)) {
      // Allowed on the page's host only (asked before SaveX asked for whole sites): the panel's Allow button asks.
      return { ok: false, needsOrigins: siteOrigins(direct), directUrl: direct, error: `SaveX needs your OK for ${new URL(direct).hostname}, where this site keeps its files. Press Allow (or Retry) and say yes` };
    }
    if (direct) {
      await webReferer([direct], page);
      const r = await own(direct);
      if (r?.ok) return r;
      trail.push(`reading it from ${new URL(direct).hostname}: ${r?.status ? 'HTTP ' + r.status : r?.error || 'no answer'}`);
    }
    const pullId = crypto.randomUUID();
    await ensureOffscreen();
    pullFromTab({ tabId: tab.id, frameId: 0 }, item.url, pullId).catch(e => offscreen({ op: 'pullFail', id: pullId, error: e.message }).catch(() => {}));
    const pulled = await own(item.url, { pull: pullId, stream: null, audioUrl: null });
    if (pulled?.ok) return pulled;
    trail.push(`reading it through the page: ${pulled?.error || 'no answer'}`);
    return { ok: false, redirected: !!direct, directUrl: direct, error: trail.join('; ') };
  } finally {
    if (windowId) chrome.windows.remove(windowId).catch(() => {});
    else if (openedTab) chrome.tabs.remove(openedTab).catch(() => {});
  }
}

/** Waits for a tab SaveX opened: loaded (30 s at most), then past Cloudflare's "Just a moment…" check, which
 *  finishes by itself in a real tab and reloads the page. */
async function waitForPage(tabId) {
  await new Promise((resolve) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(on); clearTimeout(timer); resolve(); };
    const on = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const timer = setTimeout(done, 30e3);
    chrome.tabs.onUpdated.addListener(on);
    chrome.tabs.get(tabId).then(t => { if (t.status === 'complete') done(); }, done);
  });
  for (let i = 0; i < 20; i++) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error('The page was closed');
    if (t.status === 'complete' && !/just a moment|attention required|checking your browser/i.test(t.title || '')) break;
    await new Promise(r => setTimeout(r, 1000));
  }
}

/** The page's current address for the same file, when it differs (a signed link signed again, a new token).
 *  Matched by its path, else its file name (when that names the file, not "index.m3u8"), else the only one of
 *  its kind on the page. null when there's nothing newer. */
async function freshLink(tabId, item) {
  const r = await scanTab(tabId);
  if (!r?.items?.length) return null;
  const want = item.stream || item.kind;
  const same = r.items.filter(i => i.kind === want && !i.url.startsWith('blob:'));
  if (same.some(i => i.url === item.url)) return null;              // still the same link: nothing newer
  const path = (u) => { try { return new URL(u).pathname; } catch { return ''; } };
  const name = (u) => path(u).split('/').pop();
  const generic = /^(index|master|playlist|manifest|chunklist|media|video|stream|main)[^/]*\.(m3u8|mpd)$|^$/i;
  const byPath = same.filter(i => path(i.url) === path(item.url));
  if (byPath.length === 1) return byPath[0].url;
  const n = name(item.url);
  if (!generic.test(n)) { const byName = same.filter(i => name(i.url) === n); if (byName.length === 1) return byName[0].url; }
  return same.length === 1 ? same[0].url : null;
}

/** Switches a queued file to a new address, and its post too, so later retries start from it. */
async function useLink(item, url) {
  item.url = url;
  const post = await db.get('posts', item.postId).catch(() => null);
  if (post?.media?.[item.index]) { post.media[item.index].url = url; await db.put('posts', post).catch(() => {}); }
}

/** The frame whose player loaded this address (a player is often in a frame of its own site), else the page. */
async function playerFrame(tabId, url) {
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', args: [url],
    func: (url) => performance.getEntriesByType('resource').some(e => e.name === url) }).catch(() => []);
  return results.find(r => r.result)?.frameId ?? 0;
}

/** Where a link redirects to, asked by the page in tab tabId (its cookies, its Referer, past Cloudflare). The
 *  page doesn't follow it (it couldn't read the answer from another server anyway); SaveX reads the Location
 *  header as the answer arrives. null if it doesn't redirect. */
function redirectFromPage(tabId, url) {
  if (!chrome.webRequest?.onHeadersReceived) return Promise.resolve({ url: null, why: 'webRequest is not available (reload SaveX)' });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return; settled = true;
      chrome.webRequest.onHeadersReceived.removeListener(on);
      clearTimeout(timer);
      resolve(v);
    };
    const on = (d) => {
      if (d.url !== url) return;
      if (d.statusCode < 300 || d.statusCode >= 400) return finish({ url: null, why: `the site answered HTTP ${d.statusCode}, not a redirect` });
      const loc = d.responseHeaders?.find(h => h.name.toLowerCase() === 'location')?.value;
      finish(loc ? { url: new URL(loc, url).href } : { url: null, why: `HTTP ${d.statusCode} with no address to go to` });
    };
    const timer = setTimeout(() => finish({ url: null, why: 'SaveX saw no answer to the page\'s request' }), 20e3);
    try { chrome.webRequest.onHeadersReceived.addListener(on, { urls: ['<all_urls>'], tabId }, ['responseHeaders']); }
    catch (e) { return finish({ url: null, why: 'webRequest: ' + e.message }); }
    chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', args: [url], func: (url) => {
      fetch(url, { redirect: 'manual', credentials: 'include', cache: 'no-store' }).catch(() => {});
    } }).catch(e => finish({ url: null, why: 'running in the page: ' + e.message }));
  });
}

// Saved by Chrome straight from its address: for a file on a server that doesn't let SaveX read it.
async function plainDownload(item, from = item.url) {
  let filename = renderFilename(item.template, item.post, item, extFor('', item.kind, item.url));
  if (wantsEncryption(filename, settings.encryption)) {
    return fail(item, "This site's server doesn't let SaveX read the file, so it can't be encrypted. Turn on Settings > Any site, then try again.");
  }
  const record = {
    sha256: 'url:' + item.url, phash: null, assetId: null, postId: item.postId, platform: item.platform, code: item.code,
    username: (item.username || '').toLowerCase(), kind: item.kind, size: 0, source: item.source, nsfw: item.nsfw, savedAt: Date.now(), path: null,
  };
  let downloadId;
  try { downloadId = await chrome.downloads.download({ url: from, filename, conflictAction: 'uniquify', saveAs: false }); }
  catch (e) { return fail(item, e.message); }
  const done = waitForDownload(downloadId);
  Object.assign(item, { downloadId, filename, record, size: 0, startedAt: Date.now() });
  await db.put('queue', item);
  await chrome.storage.session.set({ ['dl:' + downloadId]: item.key });
  const early = earlyDone.get(downloadId);
  if (early) { earlyDone.delete(downloadId); handleDownloadDone(downloadId, early.state, early.error); }
  else {
    const [dl] = await chrome.downloads.search({ id: downloadId });
    if (dl && dl.state !== 'in_progress') handleDownloadDone(downloadId, dl.state, dl.error);
  }
  await done;
}

const downloadWaiters = new Map();
// Resolves when the download finishes, or after 45 s so a download stuck on a Save dialog
// (or a huge video) can't starve the queue. The item keeps its state either way and is
// settled later by onChanged or reconcileDownloads().
function waitForDownload(id) {
  return new Promise(resolve => {
    downloadWaiters.set(id, resolve);
    setTimeout(() => { if (downloadWaiters.delete(id)) resolve(); }, 45e3);
  });
}

const earlyDone = new Map();        // completions that arrived before we knew the id
const handledDownloads = new Set();

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state || delta.state.current === 'in_progress') return;
  ready.then(() => handleDownloadDone(delta.id, delta.state.current, delta.error?.current));
});

// Must not await `ready`: startup (recoverQueue) calls this while `ready` is still pending.
async function handleDownloadDone(id, state, error) {
  if (handledDownloads.has(id)) return;
  const k = 'dl:' + id;
  const { [k]: key } = await chrome.storage.session.get(k);
  if (!key) {
    earlyDone.set(id, { state, error });
    setTimeout(() => earlyDone.delete(id), 120e3);
    return;
  }
  if (handledDownloads.has(id)) return;
  handledDownloads.add(id);
  await chrome.storage.session.remove(k);
  await loadIndex();
  const item = await db.get('queue', key);
  const wake = downloadWaiters.get(id);
  downloadWaiters.delete(id);
  if (!item || item.state !== 'active') return wake?.();
  if (item.blobUrl) offscreen({ op: 'revoke', blobUrl: item.blobUrl }).catch(() => {});

  if (state === 'complete') {
    const [dl] = await chrome.downloads.search({ id });
    const base = (dl?.filename || '').split(/[\\/]/).pop();
    const dir = item.filename.split('/').slice(0, -1).join('/');
    const record = { ...item.record, path: base ? (dir ? dir + '/' : '') + base : item.filename };
    indexAdd(record);
    await db.put('files', record);
    await bumpStats({ saved: 1, bytes: item.size || 0 });
    // Finished by itself, so no Save dialog is in the way (a browser that asks holds every file until you answer).
    cancelStreak = 0;
    if (Date.now() - (item.startedAt || 0) < SAVE_PROMPT_AFTER) clearSavePrompt();
    await finish(item, 'done', record.path);
    if (settings.cleanDownloadList) chrome.downloads.erase({ id }).catch(() => {}); // the list entry only; the file stays
  } else {
    if (item.record) indexRemove(item.record.sha256);
    if (error === 'USER_CANCELED') {
      // Cancelled in the browser's downloads list, or a Save dialog closed. Only several in a row, with nothing
      // saved in between, point at the setting.
      if (++cancelStreak >= 3) flagSavePrompt();
      await fail(item, `Cancelled in ${BROWSER}. If it asks where to save each file, turn off ${ASK_SETTING} in its download settings.`);
    } else {
      const why = {
        SERVER_FORBIDDEN: 'the site refused the file (403)', SERVER_BAD_CONTENT: "the site said the file isn't there (404)",
        SERVER_UNAUTHORIZED: 'the site wants you signed in', SERVER_FAILED: "the site's server failed", NETWORK_FAILED: 'the connection dropped',
        NETWORK_TIMEOUT: 'the site stopped answering', FILE_NO_SPACE: 'the disk is full', FILE_ACCESS_DENIED: "Windows wouldn't let it write the file",
      }[error];
      await fail(item, (why ? `Download failed: ${why}.` : (error || 'download interrupted') + '.') + (item.trail ? ` Before that: ${item.trail}.` : ' Open the page, play the video for a moment, then press Retry.'));
    }
  }
  wake?.();
}

// The browser's "Ask where to save each file" setting overrides saveAs:false and opens a dialog per file. A
// download waiting on that dialog has no file name yet, and keeps none until it's answered. A file can also be
// nameless for a few seconds while the browser checks it (Edge's SmartScreen), so only a long wait counts.
const SAVE_PROMPT_AFTER = 25e3;
let cancelStreak = 0;
async function checkForSavePrompt(id) {
  await new Promise(r => setTimeout(r, SAVE_PROMPT_AFTER));
  const [dl] = await chrome.downloads.search({ id });
  if (dl?.state === 'in_progress' && !dl.filename) flagSavePrompt();
}

let promptNotified = false;
async function flagSavePrompt() {
  await chrome.storage.local.set({ downloadWarning: { kind: 'savePrompt', at: Date.now() } });
  notifyUI();
  if (!promptNotified) {
    promptNotified = true;
    notify('prompt', `Downloads are waiting on ${BROWSER}`, `${BROWSER} is asking where to save each file. Turn off ${ASK_SETTING} in its download settings.`);
  }
}
async function clearSavePrompt() {
  const { downloadWarning } = await chrome.storage.local.get('downloadWarning');
  if (!downloadWarning) return;
  await chrome.storage.local.remove('downloadWarning');
  promptNotified = false;
  notifyUI();
}

// Failed or waiting files taken off the list. A failed one's post stops counting it as an error, so the Library
// doesn't keep showing that post as failed.
async function cancelItems(list) {
  const errorsByPost = new Map();
  for (const i of list) {
    await db.del('queue', i.key);
    if (i.state === 'pending') trackActive(i.postId, -1);
    if (i.state === 'error') errorsByPost.set(i.postId, (errorsByPost.get(i.postId) || 0) + 1);
  }
  for (const [postId, n] of errorsByPost) {
    const post = await db.get('posts', postId);
    if (post?.errorCount) { post.errorCount = Math.max(0, post.errorCount - n); await db.put('posts', post); }
  }
  if (errorsByPost.size) pushPostStatus([...errorsByPost.keys()]);
}

async function finish(item, state, note) {
  lastProgress = Date.now();
  item.state = state;
  item.note = note;
  item.doneAt = Date.now();
  delete item.blobUrl; delete item.record;
  await db.put('queue', item);
  trackActive(item.postId, -1);
  const post = await db.get('posts', item.postId);
  if (post) {
    if (state === 'done' || state === 'dup') post.savedCount = (post.savedCount || 0) + 1;
    if (state === 'dup') post.dupCount = (post.dupCount || 0) + 1;
    await db.put('posts', post);
  }
  if (state === 'dup') bumpStats({ dupes: 1, bytesSkipped: item.size || 0 });
  bumpJob(item, state);
  pushPostStatus([item.postId]);
  notifyUI();
}

async function fail(item, reason) {
  logProblem(`failed @${item.username} ${item.kind} ${item.index + 1}`, reason);
  lastProgress = Date.now();
  item.state = 'error';
  item.note = reason;
  item.attempts = (item.attempts || 0) + 1;
  delete item.blobUrl; delete item.record;
  await db.put('queue', item);
  trackActive(item.postId, -1);
  const post = await db.get('posts', item.postId);
  if (post) { post.errorCount = (post.errorCount || 0) + 1; await db.put('posts', post); }
  bumpStats({ errors: 1 });
  pushPostStatus([item.postId]);
  notifyUI();
}

async function writeSidecar(post, template) {
  const meta = {
    url: post.url, code: post.code, id: post.id, author: post.user, caption: post.caption,
    takenAt: new Date(post.takenAt).toISOString(), likes: post.likeCount, replies: post.replyCount,
    reposts: post.repostCount, sensitive: post.sensitive, spoiler: post.spoiler, altText: post.altText,
    media: post.media.map(m => ({ kind: m.kind, width: m.w, height: m.h, assetId: m.assetId })),
    platform: platformOf(post.platform).name,
    savedAt: new Date().toISOString(), savedBy: 'SaveX',
  };
  await saveText(renderFilename(template, post, { index: 'meta', kind: 'meta' }, 'json'), JSON.stringify(meta, null, 2), 'application/json');
}

async function saveText(filename, text, mime) {
  let { blobUrl } = await offscreen({ op: 'makeBlob', text, mime });
  if (wantsEncryption(filename, settings.encryption)) {
    const sealed = await offscreen({ op: 'seal', blobUrl, name: filename.split('/').pop(), mime });
    if (!sealed?.ok) { offscreen({ op: 'revoke', blobUrl }).catch(() => {}); throw new Error(sealed?.error || 'Encrypting failed'); }
    blobUrl = sealed.blobUrl;
    filename += SXE_EXT;
  }
  const id = await chrome.downloads.download({ url: blobUrl, filename, conflictAction: 'overwrite', saveAs: false });
  setTimeout(() => {
    offscreen({ op: 'revoke', blobUrl }).catch(() => {});
    if (settings.cleanDownloadList) chrome.downloads.search({ id }).then(([d]) => { if (d?.state === 'complete') return chrome.downloads.erase({ id }); }).catch(() => {});
  }, 60000);
  return id;
}

// ---------------------------------------------------------------- save from a link
// Like sharing a post to the Android app: the link opens out of sight (a minimized window), the
// capture code reads the post as usual, and its media is queued whatever the Rules say. Share
// links (fb.watch, vm.tiktok.com, reddit.com/r/…/s/…) are followed to the post they lead to.
const linkTabs = new Map(); // tabId -> { link, want: Set(codes), seen: Map(code -> post), finish }
let linkChain = Promise.resolve();

const matchesCode = (p, codes) => codes.has(p.code) || (p.keys || []).some(k => codes.has(k));

async function saveLink(text, { notifyDone = false } = {}) {
  const link = findPostLink(text);
  if (!link) return { error: "That isn't a link to a post on Threads, Instagram, Facebook, X, Reddit or TikTok." };
  // Seen recently while scrolling: its media links are still fresh, no need to open it.
  if (link.code) {
    const known = (await db.byIndex('posts', 'code', link.code)).find(p => p.platform === link.platform && p.media?.length);
    if (known && Date.now() - (known.lastSeen || 0) < 20 * 60e3) return queueLinkPost(known, notifyDone);
  }
  // One at a time, so a pasted list doesn't open a window per link at once.
  const run = linkChain.then(() => resolveLink(link));
  linkChain = run.catch(() => {});
  const res = await run;
  if (res.error) {
    if (notifyDone) notify('link', "Couldn't save that post", res.error);
    return res;
  }
  return queueLinkPost(res.post, notifyDone);
}

async function queueLinkPost(post, notifyDone) {
  const { records } = await upsertPosts([post], 'manual');
  const p = records[0];
  if (!p.media?.length) return { error: 'That post has no photos or videos.' };
  const resumed = await resumeForManual();
  const r = await enqueue(p, p.media.map((m, index) => ({ ...m, index })), { source: 'manual', template: settings.feedTemplate });
  if (notifyDone) {
    notify('link', r.queued ? `Saving ${r.queued} item${r.queued > 1 ? 's' : ''} from @${p.user?.username}` : 'Already saved',
      r.queued ? platformOf(p.platform).name : 'Every file in that post is already in your library.');
  }
  return { ...r, resumed, username: p.user?.username || '', platform: p.platform };
}

async function resolveLink(link) {
  let tabId = null, windowId = null;
  try {
    const win = await chrome.windows.create({ url: link.url, focused: false, state: 'minimized' });
    windowId = win.id; tabId = win.tabs[0].id;
  } catch {
    try { tabId = (await chrome.tabs.create({ url: link.url, active: false })).id; }
    catch (e) { return { error: `Couldn't open the link: ${e.message}` }; }
  }
  const result = await new Promise((resolve) => {
    const entry = { link, want: new Set(link.code ? [link.code] : []), seen: new Map(), grace: null };
    entry.finish = (r) => {
      if (linkTabs.get(tabId) !== entry) return;
      linkTabs.delete(tabId); clearTimeout(entry.timer); clearTimeout(entry.grace);
      resolve(r);
    };
    entry.timer = setTimeout(() => {
      const any = [...entry.seen.values()].find(p => matchesCode(p, entry.want));
      entry.finish(any ? { post: any } : { error: "The post didn't load in time. Open it and use the Save button on the page instead." });
    }, 35e3);
    linkTabs.set(tabId, entry);
  });
  if (windowId) chrome.windows.remove(windowId).catch(() => {}); else chrome.tabs.remove(tabId).catch(() => {});
  return result;
}

// A captured post from a link tab: done once it's the linked post and has its media.
function linkTabSaw(tabId, records) {
  const entry = linkTabs.get(tabId);
  if (!entry) return;
  for (const p of records) entry.seen.set(p.code, p);
  checkLinkTab(entry);
}
function checkLinkTab(entry) {
  const mine = [...entry.seen.values()].filter(p => matchesCode(p, entry.want));
  const post = mine.sort((a, b) => (b.media?.length || 0) - (a.media?.length || 0))[0];
  if (!post) return;
  if (post.media?.length) return entry.finish({ post });
  // No media yet: Facebook may still be sending it. A text-only post is final after a moment.
  if (!entry.grace) entry.grace = setTimeout(() => entry.finish({ post }), 4000);
}

// Share links don't show the post's code: learn it from where the page ends up.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  const entry = linkTabs.get(tabId);
  if (!entry || !info.url) return;
  if (isLoginWall(entry.link.platform, info.url)) {
    entry.finish({ error: `${platformOf(entry.link.platform).name} wants you to log in to see that post. Log in there in Chrome, then try again.` });
    return;
  }
  const p = parsePostLink(info.url);
  if (p?.code && !entry.want.has(p.code)) { entry.want.add(p.code); checkLinkTab(entry); }
});
chrome.tabs.onRemoved.addListener((tabId) => linkTabs.get(tabId)?.finish({ error: 'The window was closed.' }));

// Right-click a post link (or anywhere on a post's page) > Save with SaveX.
const LINK_PATTERNS = [...ALL_MATCHES, 'https://fb.watch/*', 'https://vm.tiktok.com/*', 'https://vt.tiktok.com/*', 'https://redd.it/*',
  'https://v.redd.it/*', 'https://m.instagram.com/*', 'https://mbasic.facebook.com/*'];
const ANY_PAGE = ['http://*/*', 'https://*/*'];
function setupContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'savex-link', title: 'Save with SaveX', contexts: ['link'], targetUrlPatterns: LINK_PATTERNS });
    chrome.contextMenus.create({ id: 'savex-page', title: 'Save this post with SaveX', contexts: ['page'], documentUrlPatterns: ALL_MATCHES });
    // Any site: the photo, video or sound right-clicked (on the platforms, the post it is in).
    chrome.contextMenus.create({ id: 'savex-media', title: 'Save with SaveX', contexts: ['image', 'video', 'audio'], documentUrlPatterns: ANY_PAGE });
    chrome.contextMenus.create({ id: 'savex-scan', title: 'Find photos and videos on this page', contexts: ['page'], documentUrlPatterns: ANY_PAGE });
  });
}
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  // Opened before anything is waited for: Chrome lets the panel open only right after the click.
  if (info.menuItemId === 'savex-scan' && tab?.windowId != null) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  await ready;
  const pageUrl = tab?.url || info.pageUrl;
  if (info.menuItemId === 'savex-scan') {
    // The panel opens on "This page" (a click on the menu may open it).
    await chrome.storage.session.set({ openView: 'page' });
    chrome.runtime.sendMessage({ type: 'showPage' }).catch(() => {});
    return;
  }
  if (info.menuItemId === 'savex-media' && !(platformForUrl(pageUrl) && findPostLink(pageUrl))) {
    const r = await saveRightClicked(info, tab);
    if (r.error) return notify('link', "Couldn't save that", r.error);
    // (Most sites have no SaveX script in them to show a message: then a notification says it.)
    const text = r.queued ? `Saving ${r.queued} item${r.queued > 1 ? 's' : ''} from ${r.site}` : 'Already saved';
    chrome.tabs.sendMessage(tab.id, { type: 'toast', tone: 'ok', text }).catch(() => notify('link', text, 'Find it in Downloads/SaveX/Web.'));
    return;
  }
  const target = info.menuItemId === 'savex-link' ? info.linkUrl : pageUrl;
  if (info.menuItemId !== 'savex-link' && !findPostLink(target)) {
    notify('link', 'Not a post page', 'Right-click a link to a post, or open the post first.');
    return;
  }
  const r = await saveLink(target, { notifyDone: true });
  if (tab?.id && !r.error) {
    chrome.tabs.sendMessage(tab.id, { type: 'toast', tone: 'ok', text: r.queued ? `Saving ${r.queued} item${r.queued > 1 ? 's' : ''} from @${r.username}` : 'Already saved' }).catch(() => {});
  }
});

// ---------------------------------------------------------------- any site ("This page")
// Media on any page: found by src/web/scan.js, run in the page when asked (the panel's "This page", or the
// right-click menu, both of which let SaveX into that tab), and saved as a post of the "web" platform: one
// post per page, whose media grows as more of the page is saved.

const SCAN_KINDS = new Set(['image', 'video', 'audio', 'hls', 'dash']);

/** Looks for media in a tab (every frame SaveX may enter). { page, title, published, items } or { error }. */
async function scanTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.url || !/^https?:/.test(tab.url)) return { error: 'SaveX can only look at web pages.' };
  if (isYouTube(tab.url)) return { error: "SaveX doesn't save from YouTube.", youtube: true };
  let results;
  try {
    results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['src/web/scan.js'], world: 'MAIN' });
  } catch (e) {
    return { error: e.message, needsPermission: /permission|cannot access|must request/i.test(e.message), origin: new URL(tab.url).origin };
  }
  const items = new Map();
  let top = null, blobVideos = 0;
  for (const r of results || []) {
    const v = r.result;
    if (!v || !Array.isArray(v.items)) continue;
    let frameOrigin = null;
    try { frameOrigin = new URL(v.page).origin; } catch { /* about:blank and the like */ }
    if (v.top) top = v;
    if (isYouTube(v.page)) continue;                      // an embedded YouTube player
    blobVideos += v.blobVideos || 0;
    for (const it of v.items) {
      if (!it?.url || !SCAN_KINDS.has(it.kind) || !allowedWebMediaUrl(it.url) || items.has(it.url)) continue;
      // Only the page can read it: a blob: address, or a video or sound file from the page's own site with no
      // file type in its address (a site's service worker making it, like Telegram Web's /stream/ and /progressive/).
      const sameSite = (() => { try { return new URL(it.url).origin === frameOrigin; } catch { return false; } })();
      const pull = it.url.startsWith('blob:') || (sameSite && (it.kind === 'video' || it.kind === 'audio') && !/\.(mp4|m4v|mov|webm|mkv|mp3|m4a|aac|ogg|opus|wav|flac)(?:$|[?#])/i.test(it.url));
      const up = !pull && it.kind === 'image' ? upgradeImageUrl(it.url) : { url: it.url, upgraded: false, fallbackUrl: null };
      const finalUrl = up.upgraded && allowedWebMediaUrl(up.url) ? up.url : it.url;
      const fallbackUrl = up.upgraded && finalUrl !== it.url ? up.fallbackUrl : null;
      if (items.has(finalUrl)) continue;
      items.set(finalUrl, {
        url: finalUrl, fallbackUrl, upgraded: !!fallbackUrl,
        kind: it.kind, w: Number(it.w) || 0, h: Number(it.h) || 0, from: String(it.from || ''), alt: String(it.alt || '').slice(0, 200),
        poster: it.poster && allowedWebMediaUrl(it.poster) && !it.poster.startsWith('blob:') ? it.poster : null, duration: Number(it.duration) || 0,
        preview: typeof it.preview === 'string' && it.preview.startsWith('data:image/') && it.preview.length < 200e3 ? it.preview : null,
        pull: pull ? { tabId, frameId: r.frameId ?? 0 } : null,
      });
    }
  }
  await dropVariants(items);
  // A player whose <video> has a blob: address and no stream was seen: its stream may not have started yet.
  const streams = [...items.values()].filter(i => i.kind === 'hls' || i.kind === 'dash').length;
  return {
    page: top?.page || tab.url, title: top?.title || tab.title || '', published: top?.published || 0,
    nextUrl: top?.nextUrl || null,
    items: [...items.values()], hiddenVideos: blobVideos && !streams ? blobVideos : 0,
  };
}

// A player loads a stream's main playlist and then the playlists of the quality and sound it plays: only the
// main one is offered (saving it takes the best quality and its sound). Read here, a few at most.
async function dropVariants(items) {
  const hls = [...items.values()].filter(i => i.kind === 'hls').slice(0, 12);
  if (hls.length < 2) return;
  const named = new Set();
  await Promise.all(hls.map(async (i) => {
    try {
      const text = await (await fetch(i.url, { credentials: 'omit', cache: 'force-cache' })).text();
      if (!/#EXT-X-STREAM-INF/.test(text)) return;
      for (const line of text.split(/\r?\n/)) {
        const uri = line.startsWith('#') ? (line.match(/URI="([^"]+)"/) || [])[1] : line.trim();
        if (uri) try { named.add(new URL(uri, i.url).href); } catch { /* not an address */ }
      }
    } catch { /* not readable from here: all are offered */ }
  }));
  for (const u of named) items.delete(u);
}

/** A page pasted into the panel: opened out of sight (like a post link), helped to load its media, scanned, closed. */
async function scanUrl(url) {
  let page;
  try { page = new URL(String(url || '').trim()); } catch { return { error: "That isn't a link to a web page." }; }
  if (isYouTube(page.href)) return { error: "SaveX doesn't save from YouTube.", youtube: true };
  if (!/^https?:$/.test(page.protocol) || !allowedWebMediaUrl(page.href)) return { error: 'SaveX can only open public web pages.' };
  let tabId = null, windowId = null;
  try {
    const win = await chrome.windows.create({ url: page.href, focused: false, state: 'minimized' });
    windowId = win.id; tabId = win.tabs[0].id;
  } catch {
    try { tabId = (await chrome.tabs.create({ url: page.href, active: false })).id; }
    catch (e) { return { error: `Couldn't open the page: ${e.message}` }; }
  }
  try {
    await new Promise((resolve) => {                       // loaded, or 25 seconds, whichever is first
      const done = () => { chrome.tabs.onUpdated.removeListener(on); clearTimeout(timer); resolve(); };
      const on = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
      const timer = setTimeout(done, 25e3);
      chrome.tabs.onUpdated.addListener(on);
      chrome.tabs.get(tabId).then(t => { if (t.status === 'complete') done(); }, done);
    });
    // Pictures that load as you scroll, and players that load their stream once they start: a few screens down
    // and back, and muted videos started, then a moment for what that asked for.
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      for (let i = 1; i <= 6; i++) { window.scrollTo(0, (document.body.scrollHeight * i) / 6); await wait(250); }
      window.scrollTo(0, 0);
      for (const v of document.querySelectorAll('video')) { v.muted = true; v.play?.().catch(() => {}); }
      await wait(3000);
      for (const v of document.querySelectorAll('video')) v.pause?.();
    } }).catch(() => {});
    const r = await scanTab(tabId);
    if (r.needsPermission) r.error = 'SaveX needs your OK to look at that site. Press Save again and allow it.';
    if (r.items) {
      const only = r.items.filter(i => i.pull).length;
      r.items = r.items.filter(i => !i.pull);
      if (only) r.pageOnly = only;
    }
    return r;
  } finally {
    if (windowId) chrome.windows.remove(windowId).catch(() => {}); else chrome.tabs.remove(tabId).catch(() => {});
  }
}

/** Reads a file only its page can read (see scanTab) and sends it to the offscreen page, in pieces. Two scripts:
 *  one in the page itself, where blob: addresses and the site's service worker answer, and SaveX's own next to it
 *  (the page can't talk to the extension), which passes the pieces on over a port. The tab must still be open. */
async function pullFromTab({ tabId, frameId }, url, id, portName = 'savex-pull', range = null) {
  const target = { tabId, frameIds: [frameId || 0] };
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error('The tab this came from was closed: open the page again and save it from there');
  await chrome.scripting.executeScript({ target, world: 'ISOLATED', args: [id, portName], func: (id, portName) => {
    const port = chrome.runtime.connect({ name: portName });
    const b64 = (buf) => { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); };
    const on = (e) => {
      const m = e.data;
      if (e.source !== window || !m || m.savexPull !== id) return;
      if (m.chunk) port.postMessage({ id, b64: b64(m.chunk), total: m.total || 0 });
      if (m.error || m.done) { port.postMessage({ id, error: m.error, done: m.done, type: m.type }); window.removeEventListener('message', on); setTimeout(() => port.disconnect(), 1000); }
    };
    window.addEventListener('message', on);
  } });
  await chrome.scripting.executeScript({ target, world: 'MAIN', args: [url, id, range], func: async (url, id, range) => {
    // Runs in the page. A blob: address is read in one go. Anything else is asked for in byte ranges, the way a
    // video player asks: a site's service worker that streams video (Telegram Web's /stream/ and /progressive/)
    // answers only ranged requests, and only a part at a time, so the parts are asked for until the file is whole.
    const send = (m, t) => window.postMessage({ savexPull: id, ...m }, '*', t);
    let parts = [], size = 0, sent = 0, type = '', whole = 0;
    const flush = () => {
      if (!size) return;
      const b = new Uint8Array(size); let at = 0;
      for (const p of parts) { b.set(p, at); at += p.length; }
      send({ chunk: b.buffer, total: whole }, [b.buffer]); sent += size; parts = []; size = 0;
    };
    const take = async (res) => {
      const reader = res.body.getReader();
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value); size += value.length; got += value.length;
        if (size >= 1 << 20) flush();
      }
      return got;
    };
    const fetchOnce = async (headers) => {
      // A part that fails once (the app is busy fetching it from its servers) is asked for again.
      for (let n = 0; ; n++) {
        try { return await fetch(url, { headers, cache: 'no-store' }); }
        catch (e) { if (n >= 3) throw e; await new Promise(r => setTimeout(r, 800 * (n + 1))); }
      }
    };
    try {
      if (range) {
        // One piece of a stream, as its player asks for it.
        const res = await fetchOnce({ Range: `bytes=${range[0]}-${range[1]}` });
        if (!res.ok) throw new Error(`The page couldn't read it (HTTP ${res.status})`);
        type = res.headers.get('Content-Type') || '';
        await take(res);
      } else if (url.startsWith('blob:')) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`The page couldn't read it (HTTP ${res.status})`);
        type = res.headers.get('Content-Type') || '';
        await take(res);
      } else {
        let pos = 0, total = null;
        for (let guard = 0; guard < 100000; guard++) {
          const res = await fetchOnce({ Range: `bytes=${pos}-` });
          if (res.status === 416) break;                                        // asked past the end: done
          if (!res.ok) throw new Error(`The page couldn't read it (HTTP ${res.status})`);
          type ||= res.headers.get('Content-Type') || '';
          if (res.status === 200) { if (pos === 0) { whole = Number(res.headers.get('Content-Length')) || 0; await take(res); break; } throw new Error('The page sent the whole file again instead of the rest'); }
          const cr = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(res.headers.get('Content-Range') || '');
          if (cr && Number(cr[1]) !== pos) throw new Error('The page sent the wrong part of the file');
          if (cr && cr[3] !== '*') whole = total = Number(cr[3]);
          const got = await take(res);
          if (!got) break;
          pos += got;
          if (total != null && pos >= total) break;
          if (pos > 2 * 1024 ** 3) throw new Error('This file is too big to save (over 2 GB)');
        }
        if (total != null && pos < total) throw new Error(`The page stopped sending the video after ${Math.round(pos / 1048576)} of ${Math.round(total / 1048576)} MB. Try again`);
      }
      flush();
      send({ done: true, type });
    } catch (e) {
      send({ error: e.message === 'Failed to fetch'
        ? 'The page wouldn\'t hand over this video. Play it for a moment so the app starts loading it, then try again.'
        : e.message });
    }
  } });
}

/** Scrolls through a page (a chat upwards, a feed downwards) and gathers what it finds on the way: an app like
 *  Telegram only has the messages near what's on screen, and loads photos as they come into view. Reports
 *  progress to the panel ("scanProgress"); a "scanStop" message ends it early. */
const deepStops = new Set();
async function scanDeep(tabId, maxSteps = 80, { followNext = false, maxPages = 20 } = {}) {
  deepStops.delete(tabId);
  const first = await scanTab(tabId);
  if (first.error) return first;
  const items = new Map(first.items.map(i => [i.url, i]));
  const visitedPages = new Set([first.page]);
  let curNext = first.nextUrl || null;
  let pages = 1, still = 0, step = 0;
  for (; step < maxSteps && !deepStops.has(tabId); step++) {
    const [{ result: moved } = {}] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: () => {
      // The thing that scrolls: the biggest visible scrolling box (a chat's message list), else the page.
      let el = window.__savexScroller;
      if (!el || !el.isConnected) {
        const boxes = [...document.querySelectorAll('*')].filter(e => e.scrollHeight > e.clientHeight + 80 && /auto|scroll/.test(getComputedStyle(e).overflowY));
        el = boxes.sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth)[0] || document.scrollingElement;
        window.__savexScroller = el;
        // A chat starts at its newest message, at the bottom: then it is read upwards.
        window.__savexUp = el.scrollTop + el.clientHeight >= el.scrollHeight - 40 && el.scrollTop > 0;
      }
      const before = el.scrollTop, height = el.scrollHeight;
      el.scrollBy({ top: (window.__savexUp ? -1 : 1) * el.clientHeight * 0.8, behavior: 'instant' });
      return { moved: el.scrollTop !== before, grew: el.scrollHeight !== height };
    } }).catch(() => []);
    await new Promise(r => setTimeout(r, 1300));                 // for what that brought into view to load
    const r = await scanTab(tabId);
    if (r.error) break;
    if (r.nextUrl) curNext = r.nextUrl;
    let added = 0;
    for (const i of r.items) {
      const old = items.get(i.url);
      if (!old) { items.set(i.url, i); added++; }
      else if (!old.preview && i.preview) old.preview = i.preview;
    }
    // At the end (top of a chat, bottom of a page) twice in a row with nothing new: follow Next page or stop.
    still = !moved?.moved && !moved?.grew && !added ? still + 1 : 0;
    chrome.runtime.sendMessage({ type: 'scanProgress', tabId, step: step + 1, found: items.size, pages }).catch(() => {});
    if (still >= 2) {
      if (followNext && curNext && pages < maxPages && !visitedPages.has(curNext) && allowedWebMediaUrl(curNext)) {
        visitedPages.add(curNext);
        pages++;
        still = 0;
        const nextTarget = curNext;
        curNext = null;
        try {
          await chrome.tabs.update(tabId, { url: nextTarget });
          await waitForPage(tabId);
          await new Promise(res => setTimeout(res, 1000));
          const nr = await scanTab(tabId);
          if (nr.error) break;
          curNext = nr.nextUrl || null;
          for (const i of nr.items) if (!items.has(i.url)) items.set(i.url, i);
          chrome.runtime.sendMessage({ type: 'scanProgress', tabId, step: step + 1, found: items.size, pages }).catch(() => {});
          continue;
        } catch { break; }
      }
      break;
    }
  }
  deepStops.delete(tabId);
  await dropVariants(items);
  return { ...first, items: [...items.values()], steps: step, pages };
}

const slug = (t) => String(t || '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/** Saves chosen media of a page: { page, title, published, items: [{url, kind, poster, pull, preview}] }. */
async function saveWebMedia({ page, title, published, items }) {
  let pageUrl;
  try { pageUrl = new URL(page); } catch { return { error: 'Not a web page' }; }
  if (isYouTube(pageUrl.href)) return { error: "SaveX doesn't save from YouTube." };
  // An app that says where you are after # (Telegram's #@channel, #/inbox) keeps it: each chat is its own page.
  if (!/^#[!/@-]/.test(pageUrl.hash)) pageUrl.hash = '';
  const id = 'web:' + (await sha256Text(pageUrl.href)).slice(0, 20);
  const host = pageUrl.hostname.replace(/^www\./, '');
  const old = await db.get('posts', id);
  const media = (old?.media || []).map(m => ({ ...m }));
  const want = [];
  for (const it of items || []) {
    if (!it?.url || !allowedWebMediaUrl(it.url) || !SCAN_KINDS.has(it.kind)) continue;
    const stream = it.kind === 'hls' || it.kind === 'dash' ? it.kind : null;
    const pull = it.pull && Number.isInteger(it.pull.tabId) ? { tabId: it.pull.tabId, frameId: Number(it.pull.frameId) || 0 } : null;
    const preview = typeof it.preview === 'string' && it.preview.startsWith('data:image/') && it.preview.length < 200e3 ? it.preview : null;
    let index = media.findIndex(m => m.url === it.url);
    if (index < 0) {
      const poster = it.poster && allowedWebMediaUrl(it.poster) && !it.poster.startsWith('blob:') ? it.poster : null;
      const fallbackUrl = it.fallbackUrl && allowedWebMediaUrl(it.fallbackUrl) && !it.fallbackUrl.startsWith('blob:') ? it.fallbackUrl : null;
      media.push({ kind: stream ? 'video' : it.kind, url: it.url, fallbackUrl, stream, poster, thumb: preview || (pull ? null : it.kind === 'image' ? (fallbackUrl || it.url) : poster),
                   w: Number(it.w) || 0, h: Number(it.h) || 0, pull });
      index = media.length - 1;
    } else if (pull) media[index].pull = pull;      // (the tab it's in now)
    want.push(index);
  }
  if (!want.length) return { error: 'Nothing to save' };
  const post = {
    id, platform: 'web', code: slug(title) || host, url: pageUrl.href, caption: String(title || '').slice(0, 500),
    takenAt: Number(published) || old?.takenAt || Date.now(), user: { username: host }, media,
  };
  await webReferer(media.map(m => m.url), pageUrl.href);
  const { records } = await upsertPosts([post], 'manual');
  const resumed = await resumeForManual();
  const r = await enqueue(records[0], want.map(index => ({ ...media[index], index })), { source: 'manual', template: settings.feedTemplate });
  return { ...r, resumed, site: host };
}

async function sha256Text(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(d, x => x.toString(16).padStart(2, '0')).join('');
}

// Some servers only hand over a file to a request that comes "from" its page (a Referer). Like the platforms'
// rules (mediaHeaderRules), but for the servers of the page being saved, for SaveX's own requests only.
let webRuleId = 9100;
async function webReferer(urls, page) {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;
  const hosts = [...new Set(urls.map(u => { try { return new URL(u).hostname; } catch { return null; } }).filter(Boolean))];
  if (!hosts.length) return;
  const id = webRuleId = webRuleId >= 9199 ? 9100 : webRuleId + 1;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [{ id, priority: 1, action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Referer', operation: 'set', value: page }] },
                 condition: { requestDomains: hosts, initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest', 'other', 'media', 'image', 'main_frame'] } }],
  }).catch(e => logProblem('webReferer', e));
}

/** Right-click > Save with SaveX on a photo, video or sound on any site. */
async function saveRightClicked(info, tab) {
  const page = tab?.url || info.pageUrl;
  if (isYouTube(page)) return { error: "SaveX doesn't save from YouTube." };
  const src = info.srcUrl;
  const kind = info.mediaType === 'image' ? 'image' : info.mediaType === 'audio' ? 'audio' : 'video';
  if (src && /^https?:/.test(src)) return saveWebMedia({ page, title: tab?.title, items: [{ url: src, kind }] });
  // A player playing from a blob: address: what it streams is in the page's list of downloads.
  const found = tab?.id != null ? await scanTab(tab.id) : { error: 'No tab' };
  if (found.error) return found;
  const streams = found.items.filter(i => i.kind === 'hls' || i.kind === 'dash');
  const files = found.items.filter(i => i.kind === kind);
  const pick = streams.length ? streams : files.sort((a, b) => b.w * b.h - a.w * a.h).slice(0, 1);
  if (!pick.length) return { error: "SaveX couldn't find where this video comes from. Let it play for a moment, then try again." };
  return saveWebMedia({ page: found.page, title: found.title, published: found.published, items: pick.slice(0, 1) });
}

// "Any site" (optional permission for every site): early.js runs first on every page, so a player's stream
// is always found, and the toolbar button shows how many photos and videos the page has.
async function syncAnySite() {
  const on = await chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => false);
  const have = await chrome.scripting.getRegisteredContentScripts({ ids: ['savex-early'] }).catch(() => []);
  if (on && !have.length) {
    await chrome.scripting.registerContentScripts([{
      id: 'savex-early', js: ['src/web/early.js'], matches: ['http://*/*', 'https://*/*'], excludeMatches: [...ALL_MATCHES, '*://*.youtube.com/*'],
      runAt: 'document_start', world: 'MAIN', allFrames: true, persistAcrossSessions: true,
    }]).catch(e => logProblem('anySite', e));
  } else if (!on && have.length) {
    await chrome.scripting.unregisterContentScripts({ ids: ['savex-early'] }).catch(() => {});
  }
  return on;
}
chrome.permissions.onAdded.addListener(() => syncAnySite());
chrome.permissions.onRemoved.addListener(() => syncAnySite());
syncAnySite();

const badgeTimers = new Map();
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status !== 'complete' || !/^https?:/.test(tab.url || '') || platformForUrl(tab.url)) return;
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.set(tabId, setTimeout(async () => {
    badgeTimers.delete(tabId);
    if (!await chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => false)) return;
    const r = await scanTab(tabId).catch(() => null);
    const n = r?.items ? r.items.filter(i => i.kind !== 'image' || Math.max(i.w, i.h) >= 300).length : 0;
    chrome.action.setBadgeText({ tabId, text: n ? String(Math.min(n, 99)) : '' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#e0245e' }).catch(() => {});
  }, 1500));
});

// ---------------------------------------------------------------- archive jobs
async function getJobs() { return (await chrome.storage.local.get('jobs')).jobs || []; }
async function setJobs(jobs) { await chrome.storage.local.set({ jobs: jobs.slice(-60) }); notifyUI(); }
async function updateJob(id, fn) {
  const jobs = await getJobs();
  const j = jobs.find(x => x.id === id);
  if (j) { fn(j); await setJobs(jobs); }
  return j;
}
const jobSeen = new Map(); // jobId -> Map(post id -> item count) (in memory)
const jobAborts = new Map(); // jobId -> AbortController (headless Reddit hidden archives)

async function startArchive(opts) {
  // A pasted profile link decides the platform by itself.
  const plat = platformForUrl(opts.username) || platformOf(opts.platform);
  const username = plat.parseUsername(opts.username);
  if (!username) return { error: 'Enter a username' };
  const jobs = await getJobs();
  if (jobs.some(j => (j.platform || DEFAULT_PLATFORM) === plat.id && j.username.toLowerCase() === username.toLowerCase() && (j.state === 'queued' || j.state === 'running'))) {
    return { error: `@${username} is already being archived` };
  }
  const includeHidden = plat.id === 'reddit' && !!opts.includeHidden;
  const exportLog = includeHidden && !!opts.exportLog;
  const job = {
    id: 'job_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    platform: plat.id,
    username,
    kinds: { image: true, video: true, gif: true, ...(opts.kinds || {}) },
    nsfwMode: opts.nsfwMode || 'any',
    includeReplies: !!opts.includeReplies,
    includeHidden,
    exportLog,
    headless: includeHidden,
    incremental: !!opts.incremental,
    maxPosts: Number(opts.maxPosts) || 0,
    auto: !!opts.auto,
    state: 'queued', phase: 'posts', found: 0, postsFound: 0, commentsFound: 0, queued: 0, saved: 0, dupes: 0, errors: 0, knownStreak: 0,
    createdAt: Date.now(),
  };
  jobs.push(job);
  await setJobs(jobs);
  if (opts.save) await addCreator(username, job.kinds, plat.id, { includeHidden, exportLog });
  await runNextJob();
  // Tell the caller whether it started or is waiting behind another archive.
  const now = (await getJobs()).find(j => j.id === job.id) || job;
  const blocker = now.state === 'queued' ? (await getJobs()).find(j => j.state === 'running') : null;
  return { job: now, waitingFor: blocker?.username || null };
}

// When each running archive's page last reported in (in memory; reset on worker restart).
const jobActivity = new Map();
const touchJob = (id) => jobActivity.set(id, Date.now());

// Clears "running" archives that can't be running any more: their window was closed (maybe
// while SaveX was asleep, or by a browser restart) or their page stopped reporting.
// Otherwise one ghost job would hold the queue forever.
async function reconcileJobs() {
  const jobs = await getJobs();
  let changed = false;
  for (const j of jobs.filter(x => x.state === 'running')) {
    if (j.headless) {
      if (!jobAborts.has(j.id)) {
        Object.assign(j, { state: 'error', result: 'interrupted by restart', endedAt: Date.now() });
        changed = true; jobSeen.delete(j.id); jobActivity.delete(j.id);
        logProblem(`archive @${j.username}`, j.result);
      }
      continue;
    }
    const tab = j.tabId ? await chrome.tabs.get(j.tabId).catch(() => null) : null;
    if (!jobActivity.has(j.id)) touchJob(j.id); // grace period after a worker restart
    let dead = false;
    if (!tab) {
      Object.assign(j, { state: 'cancelled', result: 'window was closed', endedAt: Date.now() });
      dead = true;
    } else if (Date.now() - jobActivity.get(j.id) > 4 * 60e3) {
      Object.assign(j, { state: 'error', result: 'stopped responding', endedAt: Date.now() });
      dead = true;
      if (j.windowId) chrome.windows.remove(j.windowId).catch(() => {});
      else chrome.tabs.remove(j.tabId).catch(() => {});
    }
    if (dead) { changed = true; jobSeen.delete(j.id); jobActivity.delete(j.id); logProblem(`archive @${j.username}`, j.result); }
  }
  if (changed) await setJobs(jobs);
}

let jobStarting = false;
async function runNextJob() {
  if (jobStarting) return;
  jobStarting = true;
  try {
    await reconcileJobs();
    const jobs = await getJobs();
    if (jobs.some(j => j.state === 'running')) return;
    const next = jobs.find(j => j.state === 'queued');
    if (!next) return;
    if (next.headless) {
      Object.assign(next, { state: 'running', phase: 'reddit', startedAt: Date.now() });
      touchJob(next.id);
      await setJobs(jobs);
      runRedditHiddenArchive(next.id);
      return;
    }
    const url = platformOf(next.platform).profileUrl(next.username);
    let tabId = null, windowId = null;
    try {
      if (settings.archiveForeground) {
        tabId = (await chrome.tabs.create({ url, active: true })).id;
      } else {
        // A separate unfocused window keeps rendering (background tabs may stop lazy-loading).
        const win = await chrome.windows.create({ url, focused: false, width: 520, height: 900, type: 'normal' });
        tabId = win.tabs[0].id; windowId = win.id;
      }
    } catch (e) {
      logProblem(`archive @${next.username} window`, e);
      try { tabId = (await chrome.tabs.create({ url, active: false })).id; } // fall back to a tab
      catch (e2) {
        Object.assign(next, { state: 'error', result: `couldn't open a window: ${e2.message}`, endedAt: Date.now() });
        await setJobs(jobs);
        return;
      }
    }
    Object.assign(next, { state: 'running', tabId, windowId, startedAt: Date.now() });
    touchJob(next.id);
    await setJobs(jobs);
  } finally {
    jobStarting = false;
  }
}

async function jobForTab(tabId) {
  return (await getJobs()).find(j => j.state === 'running' && j.tabId === tabId) || null;
}

function bumpJob(item, state) {
  if (item.source !== 'archive' || !item.jobId) return;
  updateJob(item.jobId, j => {
    if (state === 'done') j.saved++;
    else if (state === 'dup') j.dupes++;
    else j.errors++;
  });
}

async function onArchivePosts(job, records) {
  touchJob(job.id);
  const target = job.username.toLowerCase();
  const platform = job.platform || DEFAULT_PLATFORM;
  let seen = jobSeen.get(job.id); // post id -> how many items it had
  if (!seen) jobSeen.set(job.id, seen = new Map());
  await loadIndex();
  let found = 0, queued = 0, streak = job.knownStreak;
  const rules = {
    ...DEFAULTS, kinds: job.kinds, nsfwMode: job.nsfwMode, skipTextOnly: true,
    nsfwUsers: settings.nsfwUsers, nsfwKeywords: settings.nsfwKeywords, spoilerIsNsfw: settings.spoilerIsNsfw,
    minSidePx: settings.minSidePx, ai: settings.ai,
  };
  for (let p of records.sort((a, b) => b.takenAt - a.takenAt)) {
    if (p.platform !== platform || p.username !== target) continue;
    // A post can come again with more items (Facebook sends a video's address after its photos):
    // look at it again then. Files already saved are skipped as duplicates.
    const n = p.media?.length || 0;
    if (seen.has(p.id) && seen.get(p.id) >= n) continue;
    if (!seen.has(p.id)) found++;
    seen.set(p.id, n);
    const saved = index.savedPosts.has(p.id) || p.savedCount > 0;
    streak = saved ? streak + 1 : 0;
    if (saved && (p.savedCount || 0) >= n) continue;
    if (needsAi(p, rules)) p = await classifyPost(p, 'high');
    const verdict = evaluate(p, rules, { ignoreUserLists: true });
    if (!verdict.ok || !verdict.media?.length) continue;
    const r = await enqueue(p, verdict.media, { source: 'archive', template: settings.archiveTemplate, jobId: job.id });
    queued += r.queued;
  }
  if (found || queued) await updateJob(job.id, j => { j.found += found; j.queued += queued; j.knownStreak = streak; });
}

async function archivePhaseDone(jobId, phase, result) {
  const jobs = await getJobs();
  const job = jobs.find(j => j.id === jobId);
  if (!job || job.state !== 'running') return;
  if (phase === 'posts' && job.includeReplies && platformOf(job.platform).repliesUrl && result !== 'cancelled') {
    job.phase = 'replies';
    job.knownStreak = 0;
    await setJobs(jobs);
    chrome.tabs.update(job.tabId, { url: platformOf(job.platform).repliesUrl(job.username) }).catch(() => {});
    return;
  }
  job.state = result === 'cancelled' ? 'cancelled' : 'done';
  job.result = result;
  job.endedAt = Date.now();
  await setJobs(jobs);
  jobSeen.delete(job.id);
  if (settings.closeArchiveTab) {
    if (job.windowId) chrome.windows.remove(job.windowId).catch(() => {});
    else chrome.tabs.remove(job.tabId).catch(() => {});
  }
  await touchCreator(job.username, job.platform);
  if (job.state === 'done' && (!job.auto || job.queued)) {
    notify('archive', `@${job.username} archived`, `${job.found} posts scanned · ${job.queued} new files queued${result === 'caught-up' ? ' · caught up' : ''}`);
  }
  runNextJob();
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const job = await jobForTab(tabId);
  if (job) { await updateJob(job.id, j => { j.state = 'cancelled'; j.result = 'tab closed'; j.endedAt = Date.now(); }); runNextJob(); }
  const h = await getHunt();
  if (h.tabId === tabId) {
    await setHunt({ tabId: null, windowId: null });
    // Closing the hunt window is how you'd naturally stop it.
    if (settings.hunt.enabled) settings = await saveSettings({ hunt: { ...settings.hunt, enabled: false } });
  }
});

// Relative URI path from a Downloads subdirectory (e.g. "SaveX/Reddit/user") to another file in Downloads.
function relativeDownloadPath(fromDir, toPath) {
  if (!toPath || toPath.endsWith(SXE_EXT)) return null;
  const from = String(fromDir || '').split('/').filter(Boolean);
  const to = String(toPath || '').split('/').filter(Boolean);
  if (!to.length) return null;
  let i = 0;
  while (i < from.length && i < to.length && from[i].toLowerCase() === to[i].toLowerCase()) i++;
  const ups = Array(from.length - i).fill('..');
  const rest = to.slice(i).map(encodeURIComponent);
  const joined = [...ups, ...rest].join('/');
  return ups.length ? joined : './' + joined;
}

// Builds Map<postId, string[]> of relative paths from `exportDir` to locally saved (or freshly queued) media files.
async function buildLocalMediaMap(username, items, exportDir, queuedPaths = null) {
  const map = new Map();
  const savedFiles = (await db.getAll('files')).filter(f => f.path && f.platform === 'reddit' && f.username === username.toLowerCase() && !f.path.endsWith(SXE_EXT));
  const byPost = new Map();
  const byAsset = new Map();
  for (const f of savedFiles) {
    if (f.assetId) byAsset.set(f.assetId, f.path);
    if (f.postId) {
      if (!byPost.has(f.postId)) byPost.set(f.postId, []);
      byPost.get(f.postId).push(f.path);
    }
  }
  for (const item of items || []) {
    if (!item?.media?.length) continue;
    const savedForPost = byPost.get(item.id) || [];
    const expected = queuedPaths?.get(item.id) || [];
    const paths = item.media.map((m, idx) => {
      const full = (m.assetId && byAsset.get(m.assetId)) || savedForPost[idx] || expected[idx] || null;
      return full ? relativeDownloadPath(exportDir, full) : null;
    });
    if (paths.some(Boolean)) map.set(item.id, paths);
  }
  return map;
}

// Headless Reddit hidden-content archive: queries Reddit profile + author: search + Arctic Shift + PullPush,
// feeds discovered media from posts and comments into SaveX's queue, and optionally saves HTML + JSON logs.
async function runRedditHiddenArchive(jobId) {
  const ac = new AbortController();
  jobAborts.set(jobId, ac);
  try {
    const job = (await getJobs()).find(j => j.id === jobId);
    if (!job || job.state !== 'running') return;
    await loadIndex();
    const knownIds = new Set(index.savedPosts);
    for (const p of await db.byIndex('posts', 'username', job.username.toLowerCase())) {
      if (p.platform === 'reddit' && p.savedCount > 0) knownIds.add(p.id);
    }
    let lastProg = 0;
    const res = await fetchHiddenRedditProfile(job.username, {
      maxPosts: job.maxPosts,
      incremental: job.incremental,
      knownIds,
      signal: ac.signal,
      onProgress: (p) => {
        touchJob(jobId);
        const now = Date.now();
        if (now - lastProg < 650 && p.phase === job.phase) return;
        lastProg = now;
        job.phase = p.phase;
        updateJob(jobId, j => {
          j.phase = p.phase;
          j.postsFound = p.posts;
          j.commentsFound = p.comments;
          j.found = p.posts + p.comments;
          j.sourceSummary = formatSourceSummary(p.sourceStats);
        });
      },
    });
    if (ac.signal.aborted) return;

    const allItems = [...res.normalizedPosts, ...res.normalizedComments];
    const withMedia = allItems.filter(p => p.media?.length);
    const queuedPaths = new Map();
    let queued = 0;
    if (withMedia.length) {
      await updateJob(jobId, j => { j.phase = 'queuing'; j.postsFound = res.normalizedPosts.length; j.commentsFound = res.normalizedComments.length; j.found = allItems.length; j.sourceSummary = formatSourceSummary(res.sourceStats); });
      const { records } = await upsertPosts(withMedia, 'archive');
      const rules = {
        ...DEFAULTS, kinds: job.kinds, nsfwMode: job.nsfwMode, skipTextOnly: true, skipReplies: false,
        nsfwUsers: settings.nsfwUsers, nsfwKeywords: settings.nsfwKeywords, spoilerIsNsfw: settings.spoilerIsNsfw,
        minSidePx: settings.minSidePx, ai: settings.ai,
      };
      for (let p of records.sort((a, b) => (b.takenAt || 0) - (a.takenAt || 0))) {
        if (ac.signal.aborted) return;
        touchJob(jobId);
        const n = p.media?.length || 0;
        const saved = index.savedPosts.has(p.id) || p.savedCount > 0;
        if (saved && (p.savedCount || 0) >= n) continue;
        if (needsAi(p, rules)) p = await classifyPost(p, 'high');
        const verdict = evaluate(p, rules, { ignoreUserLists: true });
        if (!verdict.ok || !verdict.media?.length) continue;
        const r = await enqueue(p, verdict.media, { source: 'archive', template: settings.archiveTemplate, jobId });
        queued += r.queued;
        if (r.queued > 0) {
          const arr = [];
          for (const m of verdict.media) {
            const ext = extFor(settings.webpToJpg && m.kind === 'image' && /\.webp(?:$|\?)/i.test(m.url) ? 'image/jpeg' : '', m.kind, m.url);
            const path = renderFilename(settings.archiveTemplate, p, { index: m.index, kind: m.kind, nsfw: verdict.nsfw }, ext);
            if (!wantsEncryption(path, settings.encryption)) arr[m.index] = path;
          }
          if (arr.length) queuedPaths.set(p.id, arr);
        }
      }
    }

    let logSaved = false;
    if (job.exportLog && !ac.signal.aborted && (res.normalizedPosts.length || res.normalizedComments.length)) {
      await updateJob(jobId, j => { j.phase = 'exporting'; j.queued = queued; });
      const safeUser = String(job.username).replace(/[^\w.-]+/g, '_') || 'unknown';
      const date = new Date().toISOString().slice(0, 10);
      const exportDir = `SaveX/Reddit/${safeUser}`;
      const base = `${exportDir}/_archive_${date}`;
      const localPaths = await buildLocalMediaMap(job.username, allItems, exportDir, queuedPaths);
      const html = buildRedditTranscriptHtml(job.username, res.normalizedPosts, res.normalizedComments, res.sourceStats, localPaths);
      const json = buildRedditTranscriptJson(job.username, res.normalizedPosts, res.normalizedComments, res.sourceStats);
      try {
        await saveText(`${base}.html`, html, 'text/html');
        await saveText(`${base}.json`, json, 'application/json');
        logSaved = true;
      } catch (e) {
        logProblem(`reddit export @${job.username}`, e);
      }
    }

    if (ac.signal.aborted) return;
    const sourceSummary = formatSourceSummary(res.sourceStats);
    const allErrors = Object.values(res.sourceStats).every(s => s.error && !s.posts && !s.comments);
    await updateJob(jobId, j => {
      if (j.state !== 'running') return;
      j.postsFound = res.normalizedPosts.length;
      j.commentsFound = res.normalizedComments.length;
      j.found = allItems.length;
      j.queued = queued;
      j.logSaved = logSaved;
      j.sourceSummary = sourceSummary;
      j.state = allErrors ? 'error' : 'done';
      j.result = allErrors ? 'all sources unavailable' : logSaved ? 'log saved' : 'end';
      j.endedAt = Date.now();
    });
    await touchCreator(job.username, 'reddit');
    if (!allErrors && (!job.auto || queued || logSaved)) {
      notify('archive', `u/${job.username} archived`,
        `${res.normalizedPosts.length} posts · ${res.normalizedComments.length} comments · ${queued} files queued${logSaved ? ' · log saved' : ''}`);
    }
  } catch (e) {
    if (!ac.signal.aborted) {
      logProblem(`reddit hidden archive`, e);
      await updateJob(jobId, j => {
        if (j.state === 'running') { j.state = 'error'; j.result = e.message; j.endedAt = Date.now(); }
      });
    }
  } finally {
    jobAborts.delete(jobId);
    jobActivity.delete(jobId);
    runNextJob();
  }
}

const inspectAborts = new Map(); // requestId -> AbortController

async function resolveLiveRedditExternal(records, tabId) {
  const candidates = records.filter(p => p.platform === 'reddit' && !p.media?.length && p.externalLinks?.length);
  if (!candidates.length) return;
  const clones = candidates.map(p => ({ ...p, media: [] }));
  const resolved = await resolveExternalRedditMedia(clones, { limit: 20 });
  if (!resolved.length) return;
  const { records: updated, fresh } = await upsertPosts(resolved, 'feed');
  linkTabSaw(tabId, updated);
  serial(() => routePosts(updated, fresh, tabId));
  notifyUI();
  if (tabId) {
    chrome.tabs.sendMessage(tabId, {
      type: 'postMedia',
      posts: updated.map(p => ({ ...p, _status: statusOf(p) })),
    }).catch(() => {});
  }
}

// ---------------------------------------------------------------- saved creators
const sameCreator = (c, username, platform) =>
  (c.platform || DEFAULT_PLATFORM) === (platform || DEFAULT_PLATFORM) && c.username.toLowerCase() === username.toLowerCase();

async function addCreator(username, kinds, platform = DEFAULT_PLATFORM, extra = {}) {
  const list = settings.savedCreators.filter(c => !sameCreator(c, username, platform));
  const rec = { platform, username, kinds: kinds || { image: true, video: true, gif: true }, addedAt: Date.now(), lastSync: 0 };
  if (platform === 'reddit' && extra.includeHidden) {
    rec.includeHidden = true;
    rec.exportLog = !!extra.exportLog;
  }
  list.push(rec);
  settings = await saveSettings({ savedCreators: list });
}
async function touchCreator(username, platform) {
  if (!settings.savedCreators.some(c => sameCreator(c, username, platform))) return;
  settings = await saveSettings({ savedCreators: settings.savedCreators.map(c => sameCreator(c, username, platform) ? { ...c, lastSync: Date.now() } : c) });
}
// `only`: optional [{ username, platform }] to sync just those.
async function syncCreators(only) {
  const targets = only?.length ? settings.savedCreators.filter(c => only.some(o => sameCreator(c, o.username, o.platform))) : settings.savedCreators;
  for (const c of targets) {
    await startArchive({
      username: c.username, platform: c.platform, kinds: c.kinds, incremental: true, auto: true,
      includeHidden: !!c.includeHidden, exportLog: !!c.exportLog,
    });
  }
  return { started: targets.length };
}

// ---------------------------------------------------------------- alarms
async function armAlarms() {
  await ready;
  chrome.alarms.create('reconcile', { periodInMinutes: 1 });
  await chrome.alarms.clear('license');
  await chrome.alarms.clear('sync');
  if (settings.sync.enabled && settings.savedCreators.length) chrome.alarms.create('sync', { periodInMinutes: Math.max(30, (Number(settings.sync.intervalHours) || 6) * 60) });
}

chrome.alarms.onAlarm.addListener(async (a) => {
  await ready;
  if (a.name === 'sync' && settings.sync.enabled) syncCreators();
  if (a.name === 'reconcile') { reconcileDownloads(); runNextJob(); }
  if (a.name === 'hunt' && settings.hunt.enabled) startRound();
  if (a.name === 'huntWatchdog' && settings.hunt.enabled) huntWatchdog();
});

// ---------------------------------------------------------------- hunt mode
// A round visits each enabled source (home feed, searches, pasted links, discovered
// creators) in a dedicated window, scrolls until the source runs stale or the depth is
// reached, saves whatever matches the Rules, then rests before the next round.
const HUNT_KEY = 'huntState';
let huntCache = null;
const freshHunt = () => ({
  phase: 'idle', round: 0, plan: [], stepIndex: 0, step: null, tabId: null, windowId: null,
  totals: { rounds: 0, seen: 0, fresh: 0, matches: 0 }, queryCursor: 0, linkCursor: 0,
  usage: { day: '', ms: 0 }, lastRound: null, nextAt: null, note: null,
});
async function getHunt() {
  if (!huntCache) huntCache = { ...freshHunt(), ...((await chrome.storage.local.get(HUNT_KEY))[HUNT_KEY] || {}) };
  return huntCache;
}
async function setHunt(patch) {
  const h = await getHunt();
  Object.assign(h, patch);
  await chrome.storage.local.set({ [HUNT_KEY]: h });
  notifyUI();
  return h;
}
const today = () => new Date().toLocaleDateString('en-CA');
// Only ever navigate to a supported platform's pages.
function huntUrl(link) {
  const l = String(link || '').trim();
  return /^https:\/\//.test(l) && platformForUrl(l) ? l : null;
}

// Each site gets its own list of sources; the round then takes turns between the sites, so no
// one site is scrolled for long at a stretch. Searches use the same keywords on every site.
async function planRound(h) {
  const H = settings.hunt;
  const plats = H.platforms.map(id => PLATFORMS[id]).filter(Boolean);
  const depth = Math.max(1, Math.min(200, Number(H.depth) || 15));
  const bySite = new Map(plats.map(p => [p.id, []]));
  const add = (plat, step) => bySite.get(plat.id)?.push({ ...step, platform: plat.id, label: `${plat.name} · ${step.label}` });
  for (const plat of plats) if (H.sources.feed) add(plat, { kind: 'feed', label: 'Home feed', url: plat.home, depth });
  if (H.sources.searches && H.queries.length) {
    const n = Math.min(Math.max(1, H.queriesPerRound), H.queries.length);
    for (let i = 0; i < n; i++) {
      const q = H.queries[(h.queryCursor + i) % H.queries.length];
      for (const plat of plats) add(plat, { kind: 'search', label: `Search "${q}"`, depth, url: plat.searchUrl(q, { recent: H.recent }) });
    }
    h.queryCursor = (h.queryCursor + n) % H.queries.length;
  }
  // Links name their own site; one on a site that isn't picked is left out.
  const links = H.links.map(huntUrl).filter(Boolean).filter(u => bySite.has(platformForUrl(u).id));
  if (H.sources.links && links.length) {
    const n = Math.min(2 * plats.length, links.length);
    for (let i = 0; i < n; i++) {
      const url = links[(h.linkCursor + i) % links.length];
      add(platformForUrl(url), { kind: 'link', label: 'Link ' + url.replace(/^https?:\/\/[^/]+/, '').slice(0, 40), url, depth });
    }
    h.linkCursor = (h.linkCursor + n) % links.length;
  }
  if (H.sources.leads) {
    const leads = Object.values(await getLeads())
      .filter(l => bySite.has(l.platform) && !l.ignored && !settings.savedCreators.some(c => sameCreator(c, l.username, l.platform)))
      .filter(l => l.hits >= H.leadMinHits && Date.now() - (l.scannedAt || 0) > 3 * 864e5)
      .sort((a, b) => b.hits - a.hits);
    for (const plat of plats) {
      for (const l of leads.filter(x => x.platform === plat.id).slice(0, 2)) {
        add(plat, {
          kind: 'lead', label: `Lead @${l.username}`, username: l.username, url: plat.profileUrl(l.username),
          depth: Math.max(3, Math.ceil(H.leadScan / 3)), maxPosts: H.leadScan,
        });
      }
    }
  }
  const steps = [];
  for (let i = 0, more = true; more; i++) {
    more = false;
    for (const list of bySite.values()) if (i < list.length) { steps.push(list[i]); more = true; }
  }
  steps.forEach((st, i) => { st.id = `${h.round}-${i}`; });
  return steps;
}

let roundStarting = false;
async function startRound({ force = false } = {}) {
  if (!settings.hunt.enabled || roundStarting) return;
  roundStarting = true;
  try { await beginRound(force); } finally { roundStarting = false; }
}

async function beginRound(force) {
  const h = await getHunt();
  if (h.phase === 'scanning' || h.phase === 'between') return; // a round is already running
  chrome.alarms.clear('hunt');
  const day = today();
  if (h.usage.day !== day) h.usage = { day, ms: 0 };
  const budget = Number(settings.hunt.maxHoursPerDay) || 0;
  if (!force && budget && h.usage.ms >= budget * 36e5) {
    const t = new Date(); t.setHours(24, 5, 0, 0);
    await setHunt({ phase: 'budget', nextAt: +t });
    chrome.alarms.create('hunt', { when: +t });
    return;
  }
  h.round++;
  const plan = await planRound(h);
  if (!plan.length) {
    await setHunt({ phase: 'idle', note: settings.hunt.platforms.length ? 'Nothing to hunt: turn on a source or add a search.' : 'Nothing to hunt: pick at least one site.' });
    return;
  }
  await setHunt({ plan, stepIndex: 0, roundStart: Date.now(), roundStats: { seen: 0, fresh: 0, matches: 0, bySource: {} }, note: null, nextAt: null });
  runStep();
}

async function runStep() {
  if (!settings.hunt.enabled) return;
  const h = await getHunt();
  if (h.stepIndex >= h.plan.length) return endRound();
  const step = h.plan[h.stepIndex];
  await setHunt({ phase: 'scanning', step, stepStarted: Date.now(), stepStats: { seen: 0, fresh: 0, matches: 0, staleStreak: 0, leadFound: 0 } });
  // If the page never reports back (login wall, network error), move on anyway.
  chrome.alarms.create('huntWatchdog', { when: Date.now() + step.depth * 8000 + 180e3 });
  try { await openHuntTab(step.url); }
  catch (e) { await setHunt({ note: 'Could not open the hunt window: ' + e.message }); stepDone(step.id, 'error'); }
}

async function openHuntTab(url) {
  const h = await getHunt();
  const tab = h.tabId ? await chrome.tabs.get(h.tabId).catch(() => null) : null;
  if (tab) {
    if (h.windowId) {
      // Minimized windows stop rendering, and the sites stop loading posts.
      const w = await chrome.windows.get(h.windowId).catch(() => null);
      if (w?.state === 'minimized') await chrome.windows.update(h.windowId, { state: 'normal', focused: false }).catch(() => {});
    }
    if (tab.url === url) await chrome.tabs.reload(tab.id);
    else await chrome.tabs.update(tab.id, { url });
    return;
  }
  if (settings.hunt.inTab) {
    const t = await chrome.tabs.create({ url, active: false, pinned: true });
    await setHunt({ tabId: t.id, windowId: null });
  } else {
    const win = await chrome.windows.create({ url, focused: false, width: 520, height: 900, type: 'normal' });
    await setHunt({ tabId: win.tabs[0].id, windowId: win.id });
  }
}

async function stepDone(stepId, result) {
  const h = await getHunt();
  if (!h.step || h.step.id !== stepId || h.phase !== 'scanning') return; // stale report
  chrome.alarms.clear('huntWatchdog');
  if (result === 'stopped') { // the page's Stop button; onChanged then calls stopHunt()
    settings = await saveSettings({ hunt: { ...settings.hunt, enabled: false } });
    return;
  }
  const rs = h.roundStats;
  rs.bySource[h.step.label] = (rs.bySource[h.step.label] || 0) + h.stepStats.matches;
  if (h.step.kind === 'lead') await updateLead(h.step.platform, h.step.username, l => { l.scannedAt = Date.now(); });
  await setHunt({ phase: 'between', stepIndex: h.stepIndex + 1, lastStep: { label: h.step.label, result, ...h.stepStats } });
  setTimeout(runStep, 3000 + Math.random() * 5000); // human-ish pause between pages
}

async function huntWatchdog() {
  const h = await getHunt();
  if (h.phase === 'scanning' && h.step) stepDone(h.step.id, 'timeout');
  else if (h.phase === 'between') runStep();
}

async function endRound() {
  const h = await getHunt();
  const ms = Date.now() - (h.roundStart || Date.now());
  const rs = h.roundStats || { seen: 0, fresh: 0, matches: 0, bySource: {} };
  h.usage.ms += ms;
  h.totals.rounds++;
  h.totals.seen += rs.seen; h.totals.fresh += rs.fresh; h.totals.matches += rs.matches;
  const rest = Math.max(1, Number(settings.hunt.restMin) || 15) * 60e3 * (0.8 + Math.random() * 0.5);
  const nextAt = Date.now() + rest;
  await setHunt({ phase: 'resting', step: null, nextAt, lastRound: { at: Date.now(), ms, ...rs } });
  chrome.alarms.create('hunt', { when: nextAt });
  if (rs.matches) {
    const top = Object.entries(rs.bySource).filter(([, n]) => n).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k}: ${n}`).join(' · ');
    notify('hunt', `Hunt found ${rs.matches} match${rs.matches > 1 ? 'es' : ''}`, `${rs.fresh} new posts scanned. ${top}`);
  }
}

async function stopHunt(note = null) {
  const h = await getHunt();
  chrome.alarms.clear('hunt');
  chrome.alarms.clear('huntWatchdog');
  if (h.phase === 'scanning' || h.phase === 'between') h.usage.ms += Date.now() - (h.roundStart || Date.now());
  const { tabId, windowId } = h;
  await setHunt({ phase: 'idle', tabId: null, windowId: null, step: null, plan: [], nextAt: null, note });
  if (windowId) chrome.windows.remove(windowId).catch(() => {});
  else if (tabId) chrome.tabs.remove(tabId).catch(() => {});
}

// ---------------------------------------------------------------- discovered creators ("leads")
const leadKey = (platform, username) => `${platform || DEFAULT_PLATFORM}:${String(username).toLowerCase()}`;
async function getLeads() {
  const leads = (await chrome.storage.local.get('leads')).leads || {};
  // Leads saved before SaveX had no platform: they all came from Threads.
  for (const [k, l] of Object.entries(leads)) {
    if (!k.includes(':')) { delete leads[k]; leads[leadKey(DEFAULT_PLATFORM, l.username)] = { platform: DEFAULT_PLATFORM, ...l }; }
  }
  return leads;
}
async function saveLeads(leads) {
  const all = Object.values(leads);
  if (all.length > 400) {
    all.sort((a, b) => (b.ignored ? -1 : b.hits) - (a.ignored ? -1 : a.hits) || b.lastSeen - a.lastSeen);
    leads = Object.fromEntries(all.slice(0, 400).map(l => [leadKey(l.platform, l.username), l]));
  }
  await chrome.storage.local.set({ leads });
}
async function updateLead(platform, username, fn) {
  const leads = await getLeads();
  const k = leadKey(platform, username);
  if (!leads[k]) leads[k] = { platform: platform || DEFAULT_PLATFORM, username, hits: 0, seen: 0, lastSeen: 0 };
  fn(leads[k]);
  await saveLeads(leads);
}
async function bumpLeads(seen, hits, records) {
  if (!Object.keys(seen).length) return;
  const leads = await getLeads();
  const pics = Object.fromEntries(records.map(r => [r.user?.username, r.user?.pic]));
  for (const [u, n] of Object.entries(seen)) {
    const platform = records.find(r => r.user?.username === u)?.platform || DEFAULT_PLATFORM;
    const k = leadKey(platform, u);
    const l = leads[k] || (leads[k] = { platform, username: u, hits: 0, seen: 0 });
    l.seen += n; l.lastSeen = Date.now(); l.pic = pics[u] || l.pic;
    if (hits[u]) { l.hits += hits[u]; l.lastHit = Date.now(); }
  }
  await saveLeads(leads);
}

// A download you explicitly ask for means you want the queue running.
async function resumeForManual() {
  if (!paused) return false;
  paused = false;
  await chrome.storage.local.set({ paused });
  notifyUI();
  return true;
}

// ---------------------------------------------------------------- diagnostics
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer after ${ms / 1000}s`)), ms))]);

async function runDiagnostics() {
  const out = [];
  const checks = []; // plain-language results for the panel: { ok, title, explain, fix }
  const check = (ok, title, explain = '', fix = null) => checks.push({ ok, title, explain, fix });
  const line = (ok, label, detail = '') => out.push(`${ok === true ? 'OK  ' : ok === false ? 'FAIL' : 'INFO'} ${label}${detail ? ' - ' + detail : ''}`);
  line(null, 'Version', `${chrome.runtime.getManifest().version} on ${navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] || navigator.userAgent}`);

  // Queue engine
  const queue = await db.getAll('queue');
  const count = s => queue.filter(i => i.state === s).length;
  const pending = queue.filter(i => i.state === 'pending');
  const oldest = pending.reduce((m, i) => Math.min(m, i.addedAt || Date.now()), Date.now());
  check(!paused, paused ? 'Downloads are paused' : 'The download queue is running', paused ? 'Nothing downloads until you resume.' : '', paused ? 'resume' : null);
  line(!paused, 'Queue running', paused ? 'PAUSED (press Resume in Downloads)' : `slots in use ${running}/${Math.max(1, Math.min(6, Number(settings.concurrency) || 3))}`);
  line(null, 'Queue', `waiting ${count('pending')}, saving ${count('active')}, done ${count('done')}, duplicates ${count('dup')}, failed ${count('error')}${pending.length ? `, oldest waiting ${Math.round((Date.now() - oldest) / 1000)}s` : ''}`);
  for (const it of queue.filter(i => i.state === 'active').slice(0, 5)) {
    const [dl] = it.downloadId ? await chrome.downloads.search({ id: it.downloadId }) : [];
    line(null, `  saving @${it.username} ${it.kind} ${it.index + 1}`, it.downloadId ? `Chrome says: ${dl ? dl.state + (dl.error ? ' ' + dl.error : '') + (dl.filename ? '' : ' (no filename yet: Save dialog?)') : 'unknown download'}` : `in progress here: ${claimed.has(it.key)}`);
  }

  // Offscreen worker
  let offOk = false;
  try {
    await withTimeout(ensureOffscreen(), 10e3, 'creating offscreen document');
    const info = await withTimeout(chrome.runtime.sendMessage({ target: 'offscreen', op: 'aiInfo' }), 5e3, 'offscreen ping');
    offOk = !!info;
    line(offOk, 'Offscreen worker', offOk ? 'answering' : 'exists but did not answer');
  } catch (e) { line(false, 'Offscreen worker', e.message); }
  check(offOk, offOk ? 'The background helper is working' : "The background helper isn't responding", offOk ? '' : 'Restarting SaveX usually fixes this.', offOk ? null : 'restart');

  // Fetch + hash a real media file
  const sample = pending[0] || queue.find(i => i.state === 'error') || (await db.recentPosts(50)).flatMap(p => (p.media || []).map(m => ({ url: m.url, kind: m.kind, platform: p.platform })))[0];
  if (!sample) line(null, 'Media fetch', 'skipped: no captured media yet');
  else if (offOk) {
    try {
      const r = await withTimeout(chrome.runtime.sendMessage({ target: 'offscreen', op: 'fetchHash', url: sample.url, kind: sample.kind, withCookies: !!platformOf(sample.platform).mediaFetch?.cookies }), 60e3, 'fetch');
      check(!!r?.ok, r?.ok ? 'Media servers are reachable' : `Couldn't fetch a sample file from ${platformOf(sample.platform).name}`,
        r?.ok ? '' : r?.status === 403 ? 'That link expired. Open the post again and retry.' : (r?.error || 'No answer.'));
      line(!!r?.ok, 'Media fetch + hash', r?.ok ? `${Math.round(r.size / 1024)} KB ${r.mime}` : `${r?.error || 'no result'}${r?.status === 403 ? ' (link expired: reopen the post)' : ''}`);
      if (r?.blobUrl) chrome.runtime.sendMessage({ target: 'offscreen', op: 'revoke', blobUrl: r.blobUrl }).catch(() => {});
    } catch (e) { line(false, 'Media fetch + hash', e.message); check(false, `Couldn't fetch a sample file from ${platformOf(sample.platform).name}`, e.message); }
  }

  // Write a tiny file through chrome.downloads
  try {
    const { blobUrl } = await withTimeout(chrome.runtime.sendMessage({ target: 'offscreen', op: 'makeBlob', text: 'SaveX download test ' + new Date().toISOString(), mime: 'text/plain' }), 5e3, 'make test file');
    const id = await chrome.downloads.download({ url: blobUrl, filename: 'SaveX/_diagnostics/download-test.txt', conflictAction: 'overwrite', saveAs: false });
    let dl;
    for (let i = 0; i < SAVE_PROMPT_AFTER / 500; i++) {
      [dl] = await chrome.downloads.search({ id });
      if (dl?.state !== 'in_progress') break;
      await new Promise(r => setTimeout(r, 500));
    }
    if (dl?.state === 'complete') {
      line(true, 'Test download', dl.filename);
      check(true, 'Files save to your Downloads folder', 'A small test file was saved in Downloads/SaveX/_diagnostics.');
      clearSavePrompt();
    } else if (dl?.state === 'in_progress' && !dl.filename) {
      line(false, 'Test download', `waiting on a Save dialog: turn off ${ASK_SETTING} in ${BROWSER}'s download settings`);
      check(false, `${BROWSER} asks where to save every file`, `Turn off ${ASK_SETTING}, or every download waits for a dialog.`, 'savePrompt');
      flagSavePrompt();
    } else {
      line(false, 'Test download', dl ? `${dl.state} ${dl.error || ''}` : `${BROWSER} lost the download`);
      const prompt = dl?.error === 'USER_CANCELED';
      check(false, prompt ? `${BROWSER} cancelled the test file` : `${BROWSER} couldn't save a test file`,
        prompt ? `If a Save dialog opened, turn off ${ASK_SETTING}. If not, something else cancelled it: another download extension, or a policy on this computer.` : `${BROWSER} reported: ${dl ? dl.error || dl.state : 'the download disappeared'}.`,
        prompt ? 'savePrompt' : null);
    }
    chrome.runtime.sendMessage({ target: 'offscreen', op: 'revoke', blobUrl }).catch(() => {});
  } catch (e) { line(false, 'Test download', e.message); check(false, "Chrome couldn't save a test file", e.message); }

  // Repair: anything marked "saving" that nothing is working on goes back to the queue.
  let requeued = 0;
  for (const it of queue.filter(i => i.state === 'active' && !claimed.has(i.key) && !i.downloadId)) {
    it.state = 'pending';
    await db.put('queue', it);
    requeued++;
  }
  if (requeued) {
    line(null, 'Repaired', `${requeued} orphaned item(s) sent back to the queue`);
    check(true, `Restarted ${requeued} stuck download${requeued > 1 ? 's' : ''}`);
  }
  await reconcileDownloads(0);
  pump();

  const { problems: saved = [] } = await chrome.storage.local.get('problems');
  out.push('', 'Recent problems:', ...(saved.length ? saved.slice(-15) : ['(none)']));
  return { report: out.join('\n'), checks };
}

// ---------------------------------------------------------------- routing captured posts
async function routePosts(records, fresh, tabId) {
  for (const p of fresh) classifyPost(p, 'low'); // library scan; not awaited
  const job = await jobForTab(tabId);
  if (job) return onArchivePosts(job, records);
  const h = await getHunt();
  const hunting = settings.hunt.enabled && h.phase === 'scanning' && h.tabId === tabId;
  if (!settings.autoDownload && !hunting) return;
  const save = settings.autoDownload || (hunting && settings.hunt.autoSave);
  const freshIds = new Set(fresh.map(r => r.id));
  const seenBy = {}, hitsBy = {};
  let matches = 0;
  for (let p of records) {
    if (!freshIds.has(p.id)) continue;
    if (needsAi(p, settings)) p = await classifyPost(p, 'high');
    const u = p.user?.username;
    if (u) seenBy[u] = (seenBy[u] || 0) + 1;
    const v = evaluate(p, settings);
    if (!v.ok || !v.media?.length) continue;
    matches++;
    if (u) hitsBy[u] = (hitsBy[u] || 0) + 1;
    if (save) await enqueue(p, v.media, { source: hunting ? 'hunt' : 'feed', template: settings.feedTemplate });
  }
  if (hunting) {
    const st = h.stepStats, rs = h.roundStats;
    st.seen += records.length; st.fresh += fresh.length; st.matches += matches;
    st.staleStreak = fresh.length ? 0 : st.staleStreak + records.length;
    if (h.step?.kind === 'lead') st.leadFound += records.filter(r => r.username === h.step.username.toLowerCase()).length;
    rs.seen += records.length; rs.fresh += fresh.length; rs.matches += matches;
    await setHunt({});
    await bumpLeads(seenBy, hitsBy, records);
  }
}

// ---------------------------------------------------------------- messages
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return;
  const handler = handlers[msg.type];
  if (!handler) return;
  ready.then(() => handler(msg, sender))
    .then(sendResponse, (e) => sendResponse({ error: e.message }));
  return true;
});

const handlers = {
  keepalive: async () => ({ ok: true }),
  // From the offscreen page: one piece of a stream, asked for by the page in a tab (see fetchViaPage).
  async pagePull(msg) {
    pullFromTab(msg.tab, msg.url, msg.id, 'savex-pull', msg.range).catch(e => offscreen({ op: 'pullFail', id: msg.id, error: e.message }).catch(() => {}));
    return { ok: true };
  },

  async scanTab(msg) { return scanTab(msg.tabId); },
  async scanUrl(msg) { return scanUrl(msg.url); },
  async scanDeep(msg) { return scanDeep(msg.tabId, msg.maxSteps || 80, { followNext: !!msg.followNext }); },
  async scanStop(msg) { deepStops.add(msg.tabId); return { ok: true }; },
  // The panel's viewer: a file only its page can read, sent to the panel ("savex-preview") instead of being saved.
  async previewPull(msg) {
    if (!msg.pull || !Number.isInteger(msg.pull.tabId) || !allowedWebMediaUrl(msg.url)) return { error: 'Nothing to show' };
    try { await pullFromTab(msg.pull, msg.url, msg.id, 'savex-preview'); return { ok: true }; }
    catch (e) { return { error: e.message }; }
  },
  // …and servers that only answer requests "from" their page get that for the viewer too.
  async previewPrepare(msg) { await webReferer((msg.urls || []).filter(u => allowedWebMediaUrl(u)), msg.page); return { ok: true }; },
  async saveWebMedia(msg) { return saveWebMedia(msg); },
  async anySite() { return { on: await syncAnySite() }; },

  async hello(_msg, sender) {
    const tabId = sender.tab?.id;
    const job = await jobForTab(tabId);
    if (job) return { mode: 'archive', job, phase: job.phase };
    const h = await getHunt();
    if (settings.hunt.enabled && h.phase === 'scanning' && h.tabId === tabId && h.step) return { mode: 'hunt', step: h.step };
    return { mode: null };
  },

  async posts(msg, sender) {
    const tabId = sender.tab?.id;
    const { records, fresh } = await upsertPosts(msg.posts, 'feed');
    linkTabSaw(tabId, records);
    // Routing may wait on image scans, so it runs after we've answered the page.
    serial(() => routePosts(records, fresh, tabId));
    // Resolve linked RedGIFs & Imgur albums/pages in the background and push media back to the tab.
    resolveLiveRedditExternal(records, tabId).catch(e => logProblem('reddit external', e));
    if (fresh.length) notifyUI();
    return { statuses: Object.fromEntries(records.map(p => [p.code, statusOf(p)])) };
  },

  async downloadPost(msg) {
    const { records } = await upsertPosts([msg.post], 'manual');
    const p = records[0];
    const media = p.media.map((m, index) => ({ ...m, index }));
    const resumed = await resumeForManual();
    const folder = String(msg.folder || '').replace(/^\/+|\/+$/g, '').replace(/\.\./g, '');
    const template = folder ? `${folder}/{date}_{username}_{code}_{index}.{ext}` : settings.feedTemplate;
    return { ...(await enqueue(p, media, { source: 'manual', template })), resumed };
  },

  async dismissPost(msg) {
    const p = await db.get('posts', msg.id);
    if (!p) return { ok: false };
    p.dismissed = msg.dismissed !== false;
    await db.put('posts', p);
    notifyUI();
    return { ok: true };
  },

  async openRedditBrowser(msg, sender) {
    const username = PLATFORMS.reddit.parseUsername(msg.username);
    if (!username) return { error: 'Missing Reddit username' };
    await chrome.storage.session.set({ openRedditUser: username });
    if (sender.tab?.windowId != null) chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
    chrome.runtime.sendMessage({ type: 'openRedditUser', username }).catch(() => {});
    return { ok: true, username };
  },

  async saveThread(msg) {
    let candidates = Array.isArray(msg.posts) ? msg.posts : [];
    let rootCode = msg.rootCode || null;
    if (!candidates.length && msg.postId) {
      const root = await db.get('posts', msg.postId);
      if (!root) return { error: 'Post not found' };
      rootCode = root.code;
      const byUser = await db.byIndex('posts', 'username', (root.user?.username || '').toLowerCase());
      candidates = byUser.filter(p => p.platform === root.platform && Math.abs((p.takenAt || 0) - (root.takenAt || 0)) < 24 * 3600e3);
      if (!candidates.some(p => p.id === root.id)) candidates.push(root);
    }
    const ordered = orderThreadPosts(candidates, rootCode);
    if (!ordered.length) return { error: 'No thread posts captured on this page yet' };
    const { records } = await upsertPosts(ordered, 'manual');
    const finalPosts = orderThreadPosts(records, rootCode);
    const first = finalPosts[0];
    const plat = platformOf(first.platform || msg.platform);
    const safeUser = String(first.user?.username || 'unknown').replace(/[^\w.-]+/g, '_');
    const date = (first.takenAt ? new Date(first.takenAt) : new Date()).toISOString().slice(0, 10);
    const dir = `SaveX/${plat.name}/${safeUser}/threads/${date}_${first.code}`;
    const template = `${dir}/{code}_{index}.{ext}`;
    const localPaths = new Map();
    let queued = 0, duplicate = 0;
    for (const p of finalPosts) {
      const media = (p.media || []).map((m, index) => ({ ...m, index }));
      if (!media.length) continue;
      const r = await enqueue(p, media, { source: 'manual', template });
      queued += r.queued; duplicate += r.duplicate;
      const paths = media.map(m => {
        const ext = extFor(settings.webpToJpg && m.kind === 'image' && /\.webp(?:$|\?)/i.test(m.url) ? 'image/jpeg' : '', m.kind, m.url);
        const full = renderFilename(template, p, { index: m.index, kind: m.kind, nsfw: isNsfw(p, settings) }, ext);
        return './' + encodeURIComponent(full.split('/').pop());
      });
      localPaths.set(p.id, paths);
    }
    const resumed = queued ? await resumeForManual() : false;
    if (resumed) pump();
    await saveText(`${dir}/thread.html`, buildThreadHtml(finalPosts, { platformName: plat.name, localPaths }), 'text/html');
    await saveText(`${dir}/thread.md`, buildThreadMarkdown(finalPosts, { platformName: plat.name, localPaths }), 'text/markdown');
    return { ok: true, posts: finalPosts.length, queued, duplicate, path: `${dir}/thread.html`, resumed };
  },

  async saveLink(msg) {
    // A pasted list: each link in turn.
    const links = [...new Set(String(msg.text || '').split(/\s+/).map(l => findPostLink(l)?.url).filter(Boolean))];
    if (links.length <= 1) return saveLink(msg.text);
    let queued = 0, duplicate = 0;
    const errors = [];
    for (const l of links) {
      const r = await saveLink(l);
      if (r.error) errors.push(r.error); else { queued += r.queued; duplicate += r.duplicate; }
    }
    return { queued, duplicate, links: links.length, failed: errors.length, error: errors.length === links.length ? errors[0] : undefined };
  },

  async downloadPosts(msg) {
    const posts = (await db.getMany('posts', msg.ids)).filter(Boolean);
    let queued = 0, duplicate = 0;
    for (const p of posts) {
      let media = p.media.map((m, index) => ({ ...m, index }));
      if (msg.useRules) {
        const post = needsAi(p, settings) ? await classifyPost(p, 'high') : p;
        const v = evaluate(post, settings);
        if (!v.ok) continue;
        media = v.media;
      }
      else if (msg.kinds) media = media.filter(m => msg.kinds[m.kind] !== false);
      const folder = String(msg.folder || '').replace(/^\/+|\/+$/g, '').replace(/\.\./g, '');
      const template = folder ? `${folder}/{date}_{username}_{code}_{index}.{ext}` : settings.feedTemplate;
      const r = await enqueue(p, media, { source: 'manual', template });
      queued += r.queued; duplicate += r.duplicate;
    }
    const resumed = queued ? await resumeForManual() : false;
    if (resumed) pump();
    return { queued, duplicate, resumed };
  },

  async huntStatus(_msg, sender) {
    const h = await getHunt();
    const running = settings.hunt.enabled && h.phase === 'scanning' && h.tabId === sender.tab?.id;
    return { running, stepId: h.step?.id, ...(h.stepStats || {}) };
  },
  async huntStepDone(msg) { await stepDone(msg.stepId, msg.result); return { ok: true }; },
  async huntNow() {
    if (!settings.hunt.enabled) settings = await saveSettings({ hunt: { ...settings.hunt, enabled: true } }); // onChanged starts it
    else await startRound({ force: true });
    return { ok: true };
  },
  async leadAction(msg) {
    const u = msg.username, platform = msg.platform || DEFAULT_PLATFORM;
    if (msg.action === 'save') { await addCreator(u, null, platform); await updateLead(platform, u, l => { l.saved = true; }); }
    if (msg.action === 'archive') { const r = await startArchive({ username: u, platform, incremental: true, save: true }); if (r.error) return r; }
    if (msg.action === 'ignore') await updateLead(platform, u, l => { l.ignored = true; });
    if (msg.action === 'forget') { const leads = await getLeads(); delete leads[leadKey(platform, u)]; await saveLeads(leads); }
    notifyUI();
    return { ok: true };
  },

  async jobStatus(msg) {
    touchJob(msg.jobId);
    const j = (await getJobs()).find(x => x.id === msg.jobId);
    return j ? { state: j.state, found: j.found, queued: j.queued, knownStreak: j.knownStreak } : null;
  },
  async archivePhaseDone(msg) { await archivePhaseDone(msg.jobId, msg.phase, msg.result); return { ok: true }; },
  async needVisible(msg) {
    if (msg.hunt) {
      const h = await getHunt();
      notify('visible', 'Hunt is waiting', `${platformOf(h.step?.platform).name} stops loading while its window is hidden or minimized. Leave the hunt window visible behind your other windows.`);
      return { ok: true };
    }
    const j = (await getJobs()).find(x => x.id === msg.jobId);
    if (j) notify('visible', `Archiving @${j.username} is waiting`, `${platformOf(j.platform).name} stops loading while its window is hidden. Bring the archive window to the front for a moment.`);
    return { ok: true };
  },
  async startArchive(msg) { return startArchive(msg.options || {}); },
  // For the Archive button on profile pages: is this creator saved / being archived?
  async profileStatus(msg) {
    const plat = platformOf(msg.platform);
    const u = String(msg.username || '').toLowerCase();
    const job = (await getJobs()).filter(j => (j.platform || DEFAULT_PLATFORM) === plat.id && j.username.toLowerCase() === u).pop();
    const creator = settings.savedCreators.find(c => sameCreator(c, u, plat.id));
    const blocker = job?.state === 'queued' ? (await getJobs()).find(j => j.state === 'running') : null;
    return {
      saved: !!creator, lastSync: creator?.lastSync || 0, waitingFor: blocker?.username || null,
      job: job ? { id: job.id, state: job.state, found: job.found, queued: job.queued, saved: job.saved, result: job.result } : null,
    };
  },
  async cancelJob(msg) {
    const jobs = await getJobs();
    const j = jobs.find(x => x.id === msg.jobId);
    if (!j) return { ok: false };
    const wasRunning = j.state === 'running';
    j.state = 'cancelled'; j.endedAt = Date.now();
    await setJobs(jobs);
    if (wasRunning) {
      if (jobAborts.has(j.id)) { jobAborts.get(j.id).abort(); jobAborts.delete(j.id); }
      if (j.windowId) chrome.windows.remove(j.windowId).catch(() => {});
      else if (j.tabId) chrome.tabs.remove(j.tabId).catch(() => {});
    }
    runNextJob();
    return { ok: true };
  },
  async clearJobs() { await setJobs((await getJobs()).filter(j => j.state === 'running' || j.state === 'queued')); return { ok: true }; },
  async focusJob(msg) {
    const j = (await getJobs()).find(x => x.id === msg.jobId);
    if (j?.windowId) chrome.windows.update(j.windowId, { focused: true }).catch(() => {});
    else if (j?.tabId) chrome.tabs.update(j.tabId, { active: true }).catch(() => {});
    return { ok: true };
  },

  async addCreator(msg) {
    const plat = platformOf(msg.platform);
    await addCreator(plat.parseUsername(msg.username), msg.kinds, plat.id);
    return { ok: true };
  },
  async removeCreator(msg) {
    settings = await saveSettings({ savedCreators: settings.savedCreators.filter(c => !sameCreator(c, msg.username, msg.platform)) });
    return { ok: true };
  },
  async toggleCreatorHidden(msg) {
    const list = settings.savedCreators.map(c => {
      if (!sameCreator(c, msg.username, msg.platform)) return c;
      const nextHidden = !c.includeHidden;
      return { ...c, includeHidden: nextHidden, exportLog: nextHidden ? (c.exportLog !== false) : false };
    });
    settings = await saveSettings({ savedCreators: list });
    return { ok: true };
  },
  async syncCreators(msg) { return syncCreators(msg.creators); },

  async inspectRedditUser(msg) {
    const username = PLATFORMS.reddit.parseUsername(msg.username);
    if (!username) return { error: 'Enter a Reddit username or profile link' };
    const requestId = msg.requestId || ('ri_' + Date.now().toString(36));
    const ac = new AbortController();
    inspectAborts.set(requestId, ac);
    let lastProg = 0;
    try {
      const res = await fetchHiddenRedditProfile(username, {
        maxPosts: Number(msg.maxPosts) || 250,
        signal: ac.signal,
        onProgress: (p) => {
          const now = Date.now();
          if (now - lastProg < 400 && p.phase === 'posts') return;
          lastProg = now;
          chrome.runtime.sendMessage({
            type: 'redditInspectProgress',
            requestId,
            phase: p.phase,
            posts: p.posts,
            comments: p.comments,
            sourceSummary: formatSourceSummary(p.sourceStats),
          }).catch(() => {});
        },
      });
      return {
        requestId,
        username,
        posts: res.normalizedPosts,
        comments: res.normalizedComments,
        sourceStats: res.sourceStats,
        sourceSummary: formatSourceSummary(res.sourceStats),
        aborted: res.aborted,
      };
    } finally {
      inspectAborts.delete(requestId);
    }
  },
  async cancelRedditInspect(msg) {
    if (msg.requestId && inspectAborts.has(msg.requestId)) {
      inspectAborts.get(msg.requestId).abort();
      inspectAborts.delete(msg.requestId);
    } else {
      for (const ac of inspectAborts.values()) ac.abort();
      inspectAborts.clear();
    }
    return { ok: true };
  },
  async exportRedditInspect(msg) {
    const username = PLATFORMS.reddit.parseUsername(msg.username);
    if (!username) return { error: 'Missing username' };
    const posts = Array.isArray(msg.posts) ? msg.posts : [];
    const comments = Array.isArray(msg.comments) ? msg.comments : [];
    const safeUser = String(username).replace(/[^\w.-]+/g, '_') || 'unknown';
    const date = new Date().toISOString().slice(0, 10);
    const exportDir = `SaveX/Reddit/${safeUser}`;
    const base = `${exportDir}/_archive_${date}`;
    const localPaths = await buildLocalMediaMap(username, [...posts, ...comments], exportDir);
    const html = buildRedditTranscriptHtml(username, posts, comments, msg.sourceStats || {}, localPaths);
    const json = buildRedditTranscriptJson(username, posts, comments, msg.sourceStats || {});
    await saveText(`${base}.html`, html, 'text/html');
    await saveText(`${base}.json`, json, 'application/json');
    return { ok: true, path: `${base}.html` };
  },

  async queueAction(msg) {
    const items = await db.getAll('queue');
    if (msg.action === 'retry') {
      const failed = items.filter(i => i.state === 'error');
      // Pick up fresh CDN links if the post was seen again since it failed (links expire).
      const fresh = await db.getMany('posts', failed.map(i => i.postId));
      const retry = failed.map((i, n) => {
        const m = fresh[n]?.media?.[i.index];
        return { ...i, url: m?.url || i.url, fallbackUrl: m?.fallbackUrl || i.fallbackUrl || null, poster: m?.poster || i.poster, audioUrl: m?.audioUrl || i.audioUrl || null, state: 'pending', note: null };
      });
      for (const it of retry) trackActive(it.postId, 1);
      await db.putMany('queue', retry);
    }
    if (msg.action === 'clearFinished') {
      for (const i of items) if (i.state === 'done' || i.state === 'dup') await db.del('queue', i.key);
    }
    if (msg.action === 'cancelFailed') await cancelItems(items.filter(i => i.state === 'error'));
    if (msg.action === 'cancelPending') {
      for (const i of items) if (i.state === 'pending' || i.state === 'error') { await db.del('queue', i.key); if (i.state === 'pending') trackActive(i.postId, -1); }
    }
    if (msg.action === 'pause') { paused = true; await chrome.storage.local.set({ paused }); }
    if (msg.action === 'resume') { paused = false; await chrome.storage.local.set({ paused }); }
    notifyUI();
    pump();
    return { ok: true, paused };
  },

  async diagnose() { return runDiagnostics(); },

  // One failed or waiting file, taken off the list (it can be saved again later, like any other).
  async cancelItem(msg) {
    const it = await db.get('queue', msg.key);
    if (!it || (it.state !== 'error' && it.state !== 'pending')) return { ok: false };
    await cancelItems([it]);
    notifyUI();
    return { ok: true };
  },

  async retryItem(msg) {
    const it = await db.get('queue', msg.key);
    if (!it || it.state === 'active' || it.state === 'pending') return { ok: false };
    const post = await db.get('posts', it.postId);
    const m = post?.media?.[it.index];
    Object.assign(it, { url: m?.url || it.url, fallbackUrl: m?.fallbackUrl || it.fallbackUrl || null, poster: m?.poster || it.poster, audioUrl: m?.audioUrl || it.audioUrl || null, state: 'pending', note: null });
    delete it.downloadId; delete it.needsOrigins; delete it.trail;
    trackActive(it.postId, 1);
    await db.put('queue', it);
    await resumeForManual();
    pump();
    notifyUI();
    return { ok: true };
  },

  async getState() {
    await loadIndex();
    const [{ stats = {}, paused: p = false, downloadWarning = null }, jobs, queue, hunt, leads] = await Promise.all([
      chrome.storage.local.get(['stats', 'paused', 'downloadWarning']), getJobs(), db.getAll('queue'), getHunt(), getLeads(),
    ]);
    const q = { pending: 0, active: 0, done: 0, dup: 0, error: 0 };
    for (const i of queue) q[i.state] = (q[i.state] || 0) + 1;
    return {
      settings, stats, paused: p, downloadWarning, browser: BROWSER, askSetting: ASK_SETTING, jobs: jobs.slice().reverse(), queueCounts: q,
      hunt: { ...hunt, plan: (hunt.plan || []).map(st => ({ id: st.id, label: st.label, kind: st.kind })) },
      leads: Object.values(leads).filter(l => !l.ignored && l.hits > 0).sort((a, b) => b.hits - a.hits || b.lastHit - a.lastHit).slice(0, 40),
      aiPending: ai.high.length + ai.low.length,
      apiVersion: API_VERSION,
      engine: {
        running,
        // Items waiting, not paused, and nothing has moved for a minute: something is wrong.
        stalled: !p && q.pending > 0 && running === 0 && Date.now() - lastProgress > 60e3,
      },
      indexSize: index.sha.size,
      queue: queue.sort((a, b) => {
        const rank = { active: 0, pending: 1, error: 2, done: 3, dup: 3 };
        return (rank[a.state] - rank[b.state]) || (a.state === 'pending' ? a.addedAt - b.addedAt : (b.doneAt || b.addedAt) - (a.doneAt || a.addedAt));
      }).slice(0, 150)
        .map(({ post, record, ...rest }) => rest),
    };
  },

  async aiStatus() {
    const [info, sess, posts] = await Promise.all([
      settings.ai.enabled ? offscreen({ op: 'aiInfo' }).catch(() => null) : null,
      chrome.storage.session.get(['aiBackend', 'aiError']),
      db.getAll('posts'),
    ]);
    const withMedia = posts.filter(p => p.media?.length);
    return {
      enabled: settings.ai.enabled, loaded: !!info?.loaded, backend: info?.backend || sess.aiBackend || null,
      error: sess.aiError || null, scanned: withMedia.filter(p => p.ai).length,
      unscanned: withMedia.filter(p => !p.ai).length, pending: ai.high.length + ai.low.length,
    };
  },

  async classifyLibrary() {
    if (!settings.ai.enabled) return { error: 'Turn on the image check first' };
    await chrome.storage.session.remove('aiError');
    const todo = (await db.getAll('posts')).filter(p => p.media?.length && !p.ai);
    for (const p of todo) classifyPost(p, 'low');
    return { queued: todo.length };
  },

  async openDownloadSettings() {
    await chrome.tabs.create({ url: EDGE ? 'edge://settings/downloads' : 'chrome://settings/downloads' });
    return { ok: true };
  },
  async dismissDownloadWarning() {
    await chrome.storage.local.remove('downloadWarning');
    notifyUI();
    return { ok: true };
  },

  async seedHashes(msg) {
    await loadIndex();
    const recs = msg.records.filter(r => r.sha256 && !index.sha.has(r.sha256))
      .map(r => ({ ...r, source: 'seed', savedAt: Date.now() }));
    for (const r of recs) indexAdd(r);
    await db.putMany('files', recs);
    notifyUI();
    return { added: recs.length, skipped: msg.records.length - recs.length };
  },

  async buildGallery(msg) {
    const files = (await db.getAll('files')).filter(f => f.path && f.source !== 'seed' && (!msg.username || f.username === msg.username.toLowerCase()));
    if (!files.length) return { error: 'No saved files for that selection yet' };
    const posts = new Map((await db.getMany('posts', [...new Set(files.map(f => f.postId))])).filter(Boolean).map(p => [p.id, p]));
    const name = msg.username ? msg.username.toLowerCase() : 'all';
    const html = buildGalleryHtml(name, files.sort((a, b) => (posts.get(b.postId)?.takenAt || b.savedAt || 0) - (posts.get(a.postId)?.takenAt || a.savedAt || 0)), posts);
    await saveText(`SaveX/_galleries/${name}.html`, html, 'text/html');
    return { ok: true, count: files.length, path: `SaveX/_galleries/${name}.html` };
  },

  async exportBackup() {
    await loadIndex();
    const files = await db.getAll('files');
    return {
      format: 'savex-backup',
      version: 1,
      exportedAt: Date.now(),
      settings,
      files,
    };
  },

  async importBackup(msg) {
    const data = msg.backup;
    if (!data || typeof data !== 'object' || (!data.settings && !Array.isArray(data.files))) {
      return { error: 'That file is not a valid SaveX backup' };
    }
    let settingsRestored = false;
    if (data.settings && typeof data.settings === 'object') {
      settings = await saveSettings(data.settings);
      settingsRestored = true;
    }
    let hashesAdded = 0;
    if (Array.isArray(data.files) && data.files.length) {
      await loadIndex();
      const fresh = [];
      for (const f of data.files) {
        if (!f || typeof f !== 'object') continue;
        if (f.sha256 && index.sha.has(f.sha256)) continue;
        const rec = { ...f, source: f.source || 'backup', savedAt: f.savedAt || Date.now() };
        indexAdd(rec);
        fresh.push(rec);
      }
      if (fresh.length) await db.putMany('files', fresh);
      hashesAdded = fresh.length;
    }
    notifyUI();
    return { ok: true, settingsRestored, hashesAdded };
  },

  async exportIndex() {
    return { files: await db.getAll('files') };
  },

  async resetIndex() {
    await db.clear('files');
    index.sha.clear(); index.asset.clear(); index.phash = []; index.savedPosts.clear();
    const posts = await db.getAll('posts');
    await db.putMany('posts', posts.map(p => ({ ...p, savedCount: 0, dupCount: 0, errorCount: 0 })));
    notifyUI();
    return { ok: true };
  },

  async clearLibrary() {
    await db.clear('posts');
    notifyUI();
    return { ok: true };
  },

  async clearHistory() {
    const res = await clearAllHistory({
      db,
      getJobs,
      setJobs,
      getHunt,
      setHunt,
      removeStorage: (keys) => chrome.storage.local.remove(keys),
      clearProblems: () => { problems.length = 0; },
    });
    notifyUI();
    return res;
  },
};
