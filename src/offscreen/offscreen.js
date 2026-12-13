// Offscreen document: fetches media bytes, hashes them, and exposes them as blob URLs
// the service worker can hand to chrome.downloads (service workers can't create blob URLs).
import { sha256Hex, dHash, toJpeg } from '../lib/hash.js';
import { muxAV } from '../lib/mux.js';
import { encryptBlob, keyStore } from '../lib/sxe.js';
import { saveStream } from '../lib/streams.js';

const live = new Set(); // outstanding blob URLs
let inflight = 0;

// Keep the service worker alive while we hold work for it.
setInterval(() => {
  if (inflight || live.size) chrome.runtime.sendMessage({ type: 'keepalive' }).catch(() => {});
}, 20000);

// Tells the side panel how far a file has got, a few times a second: { got, total (0 = unknown), phase }.
// phase: 'fetch' (bytes arriving), 'process' (checking for duplicates, adding sound, converting).
function progressReporter(key) {
  if (!key) return () => {};
  let last = 0;
  return (got, total = 0, phase = 'fetch', force = false) => {
    const now = Date.now();
    if (!force && now - last < 250) return;
    last = now;
    chrome.runtime.sendMessage({ type: 'dlProgress', key, got, total, phase }).catch(() => {});
  };
}

async function fetchBlob(url, withCookies = false, onBytes) {
  let res;
  // A server that lets any page read it ("*") refuses a request with cookies: then without them.
  try { res = await fetch(url, { credentials: withCookies ? 'include' : 'omit', cache: 'no-store' }); }
  catch (e) { if (!withCookies) throw e; res = await fetch(url, { credentials: 'omit', cache: 'no-store' }); }
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  if (!onBytes || !res.body) return res.blob();
  // Read piece by piece so the side panel can show a live progress bar.
  const total = Number(res.headers.get('content-length')) || 0;
  const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  onBytes(0, total, 'fetch', true);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    onBytes(got, total);
  }
  onBytes(got, total, 'fetch', true);
  return new Blob(parts, { type });
}

// Adds the sound track at audioUrl (or a sibling with another bitrate name) to a video, like the
// Android app does. A video whose sound can't be found or joined is kept silent.
async function addSound(videoBuf, audioUrl, withCookies) {
  const isReddit = /^https:\/\/v\.redd\.it\//i.test(audioUrl);
  const base = audioUrl.replace(/\/[^/]*$/, '');
  const candidates = isReddit
    ? [...new Set([audioUrl, `${base}/CMAF_AUDIO_128.mp4`, `${base}/CMAF_AUDIO_64.mp4`, `${base}/DASH_AUDIO_128.mp4`, `${base}/DASH_AUDIO_64.mp4`, `${base}/DASH_audio.mp4`, `${base}/audio`])]
    : [audioUrl];
  for (const u of candidates) {
    let audio;
    try { audio = await (await fetchBlob(u, withCookies)).arrayBuffer(); } catch { continue; }
    try { return new Blob([muxAV(new Uint8Array(videoBuf), new Uint8Array(audio))], { type: 'video/mp4' }); }
    catch (e) { console.warn('SaveX: adding sound failed; keeping the video silent', e); return null; }
  }
  return null;
}

// What a file really is, from its first bytes: media from any site often comes from addresses with no
// file extension, or with a misleading one, and a server may answer with a web page instead.
function sniffMime(b) {
  const at = (i, ...v) => v.every((x, k) => b[i + k] === x);
  const str = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (str(0, 4) === 'GIF8') return 'image/gif';
  if (str(0, 4) === 'RIFF') return { WEBP: 'image/webp', WAVE: 'audio/wav', 'AVI ': 'video/x-msvideo' }[str(8, 4)] || null;
  if (str(4, 4) === 'ftyp') {
    const brands = str(8, 4) + str(16, Math.min(32, b.length - 16));
    if (/avif|avis/.test(brands)) return 'image/avif';
    if (/hei[cx]|mif1|msf1|hevc/.test(str(8, 4))) return 'image/heic';
    if (/^qt {2}/.test(str(8, 4))) return 'video/quicktime';
    if (/^M4[AB] /.test(str(8, 4))) return 'audio/mp4';
    return 'video/mp4';
  }
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return /webm/.test(str(0, Math.min(64, b.length))) ? 'video/webm' : 'video/x-matroska';
  if (str(0, 4) === 'OggS') return /\x01video|theora/i.test(str(28, 16)) ? 'video/ogg' : 'audio/ogg';
  if (str(0, 4) === 'fLaC') return 'audio/flac';
  if (str(0, 3) === 'ID3') return 'audio/mpeg';
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'audio/aac';           // ADTS
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  if (str(0, 3) === 'FLV') return 'video/x-flv';
  if (b[0] === 0x47 && b[188] === 0x47) return 'video/mp2t';
  if (str(0, 2) === 'BM') return 'image/bmp';
  if (at(0, 0x49, 0x49, 0x2a, 0x00) || at(0, 0x4d, 0x4d, 0x00, 0x2a)) return 'image/tiff';
  if (/<svg[\s>]/i.test(new TextDecoder().decode(b.subarray(0, 1024)))) return 'image/svg+xml';
  return null;
}
const kindOfMime = (m) => m === 'image/gif' ? 'gif' : m.split('/')[0] === 'image' ? 'image' : m.split('/')[0] === 'audio' ? 'audio' : 'video';

// Files only a page can read (blob: addresses, a site's own service worker): background.js has the page read
// them and send them here in pieces over a port named "savex-pull" (base64, as extension messages are JSON).
const pulls = new Map();     // id -> { parts, done: Promise, resolve, reject, size }
function pullEntry(id) {
  let e = pulls.get(id);
  if (!e) {
    e = { parts: [], size: 0 };
    e.done = new Promise((resolve, reject) => { e.resolve = resolve; e.reject = reject; });
    e.done.catch(() => {});
    pulls.set(id, e);
    setTimeout(() => { if (pulls.get(id) === e) { pulls.delete(id); e.reject(new Error('The page stopped sending the file')); } }, 60 * 60e3);
  }
  return e;
}
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'savex-pull') return;
  port.onMessage.addListener((m) => {
    if (!m?.id) return;
    const e = pullEntry(m.id);
    if (m.error) return e.reject(new Error(m.error));
    if (m.b64) {
      const bin = atob(m.b64), b = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
      e.parts.push(b); e.size += b.length;
      if (m.total) e.total = m.total;
      e.onBytes?.(e.size, e.total || 0);
      if (e.size > 2 * 1024 ** 3) e.reject(new Error('This file is too big to save (over 2 GB)'));
    }
    if (m.done) e.resolve(new Blob(e.parts, { type: m.type || '' }));
  });
});
// One file (or piece of a stream) asked for by the page in a tab: background.js runs it there (pullFromTab).
async function viaPage(tab, url, range) {
  const id = crypto.randomUUID();
  const e = pullEntry(id);
  chrome.runtime.sendMessage({ type: 'pagePull', tab, url, id, range: range || null }).catch(err => e.reject(err));
  try { return new Uint8Array(await (await e.done).arrayBuffer()); }
  finally { pulls.delete(id); }
}

function pullFail({ id, error }) { pullEntry(id).reject(new Error(error || 'The page could not read the file')); return { ok: true }; }

// `stream` ('hls' | 'dash'): url is a playlist, put together into one MP4 (lib/streams.js).
// `pull`: the id of a file a page is sending (above).
// `web`: from any site (not one of the platforms): what it is is told from its bytes.
async function fetchHash({ url, fallbackUrl, kind, poster, audioUrl, convertJpg, withCookies, stream, web, pull, key, viaTab }) {
  inflight++;
  const report = progressReporter(key);
  try {
    let blob;
    if (pull) { const e = pullEntry(pull); e.onBytes = report; try { blob = await e.done; } finally { pulls.delete(pull); } }
    else if (stream) blob = await saveStream({ url, type: stream, withCookies, onBytes: (n) => report(n, 0), fetcher: viaTab ? (u, r) => viaPage(viaTab, u, r) : null });
    else {
      try { blob = await fetchBlob(url, withCookies, report); }
      catch (e) {
        if (!fallbackUrl || fallbackUrl === url) throw e;
        blob = await fetchBlob(fallbackUrl, withCookies, report);
      }
    }
    report(blob.size, blob.size, 'process', true);
    let bytes = await blob.arrayBuffer();
    if (web && !stream) {
      const mime = sniffMime(new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 1024)));
      if (!mime) return { ok: false, error: "That address didn't give a photo, video or sound file" };
      if (mime === 'video/mp2t') return { ok: false, error: 'That is one piece of a stream: save the stream instead' };
      blob = new Blob([bytes], { type: mime });
      kind = kindOfMime(mime);
    }
    // Hashed before the sound is added, so the same video is recognised with or without it.
    const sha256 = await sha256Hex(bytes);
    bytes = null;
    let withSound = false;
    if (audioUrl && kind === 'video') {
      const joined = await addSound(await blob.arrayBuffer(), audioUrl, withCookies);
      if (joined) { blob = joined; withSound = true; }
    }
    let phash = null;
    try {
      if (kind === 'image' || kind === 'gif') phash = await dHash(blob);
      else if (kind === 'video' && poster) phash = await dHash(await fetchBlob(poster, withCookies));
    } catch { /* a picture this browser can't draw (or no poster): no look-alike check for it */ }
    let mime = blob.type || '';
    const size = blob.size;
    if (convertJpg && kind === 'image' && /webp|heic|avif/i.test(mime)) {
      try { blob = await toJpeg(blob); mime = 'image/jpeg'; } catch { /* keep original */ }
    }
    const blobUrl = URL.createObjectURL(blob);
    live.add(blobUrl);
    return { ok: true, sha256, phash, size, mime, kind, blobUrl, withSound };
  } catch (e) {
    return { ok: false, error: e.message, status: e.status || 0 };
  } finally {
    inflight--;
  }
}

// ---------- on-device NSFW classifier (NSFWJS MobileNetV2 on TensorFlow.js) ----------
const CLASSES = ['drawing', 'hentai', 'neutral', 'porn', 'sexy']; // model output order
const SIZE = 224;
let modelPromise = null;
let backend = null;
let checked = 0;
let queue = Promise.resolve(); // one classification at a time keeps GPU memory flat

function loadModel() {
  if (!modelPromise) {
    modelPromise = (async () => {
      const tf = globalThis.tf;
      try { await tf.setBackend('webgl'); await tf.ready(); }
      catch { await tf.setBackend('cpu'); await tf.ready(); }
      backend = tf.getBackend();
      const model = await tf.loadLayersModel(chrome.runtime.getURL('vendor/nsfw-model/model.json'));
      tf.tidy(() => model.predict(tf.zeros([1, SIZE, SIZE, 3]))); // warm-up compiles shaders
      return model;
    })().catch((e) => { modelPromise = null; throw e; });
  }
  return modelPromise;
}

async function classifyBlob(blob) {
  const model = await loadModel();
  const tf = globalThis.tf;
  // Same preprocessing as NSFWJS: RGB scaled to [0,1], squashed to 224x224.
  const bmp = await createImageBitmap(blob, { resizeWidth: SIZE, resizeHeight: SIZE, resizeQuality: 'high' });
  try {
    const probs = tf.tidy(() => model.predict(tf.browser.fromPixels(bmp).toFloat().div(255).reshape([1, SIZE, SIZE, 3])).dataSync());
    checked++;
    return Object.fromEntries(CLASSES.map((c, i) => [c, Math.round(probs[i] * 1000) / 1000]));
  } finally {
    bmp.close();
  }
}

function classify({ urls }) {
  const run = async () => {
    inflight++;
    try {
      const results = [];
      for (const url of urls) {
        if (!url) { results.push(null); continue; }
        try {
          const res = await fetch(url, { credentials: 'omit' });
          results.push(res.ok ? await classifyBlob(await res.blob()) : null);
        } catch (e) {
          if (!modelPromise) throw e; // model failed to load: report it
          results.push(null);         // one bad image shouldn't sink the post
        }
      }
      return { ok: true, results, backend };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      inflight--;
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

function makeBlob({ text, mime }) {
  const blobUrl = URL.createObjectURL(new Blob([text], { type: mime || 'text/plain' }));
  live.add(blobUrl);
  return { ok: true, blobUrl };
}

// Replaces a blob URL made here with one of the same file encrypted with the kept password (lib/sxe.js).
async function seal({ blobUrl, name, mime }) {
  inflight++;
  try {
    const key = await keyStore.get();
    if (!key) return { ok: false, error: 'Encryption is on but has no password: set one in Settings > Encryption' };
    const plain = await (await fetch(blobUrl)).blob();
    const sealed = await encryptBlob(plain, key, name, mime || plain.type);
    const out = URL.createObjectURL(sealed);
    live.add(out);
    if (live.delete(blobUrl)) URL.revokeObjectURL(blobUrl);
    return { ok: true, blobUrl: out };
  } catch (e) {
    return { ok: false, error: 'Encrypting failed: ' + e.message };
  } finally {
    inflight--;
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;
  if (msg.op === 'fetchHash') { fetchHash(msg).then(sendResponse); return true; }
  if (msg.op === 'makeBlob') { sendResponse(makeBlob(msg)); return; }
  if (msg.op === 'seal') { seal(msg).then(sendResponse); return true; }
  if (msg.op === 'pullFail') { sendResponse(pullFail(msg)); return; }
  if (msg.op === 'classify') { classify(msg).then(sendResponse); return true; }
  if (msg.op === 'aiInfo') { sendResponse({ loaded: !!modelPromise, backend, checked }); return; }
  if (msg.op === 'revoke') {
    if (live.has(msg.blobUrl)) { URL.revokeObjectURL(msg.blobUrl); live.delete(msg.blobUrl); }
    sendResponse({ ok: true });
  }
});
