// Video that a site streams in pieces, put back together as one MP4: HLS (.m3u8) and DASH (.mpd).
// Runs in the offscreen document. The best quality is taken (the most bits a second), with its sound.
//
// - HLS: a master playlist names the qualities and maybe a separate sound playlist; a media playlist
//   names the pieces. Pieces are either fragmented MP4 (#EXT-X-MAP gives the start) and are joined as
//   they are, or MPEG-TS, which mux.js (vendor/muxjs, loaded by offscreen.html) turns into MP4 without
//   re-encoding.
// - DASH: the .mpd names video and sound separately (SegmentTemplate with or without a SegmentTimeline,
//   SegmentList, or one file per quality); each is joined, then lib/mux.js puts the two in one file.
//
// Streams that are locked (DRM, or HLS pieces encrypted with a key) and live streams are refused, and so
// is anything on YouTube.
import { muxAV } from './mux.js';
import { allowedWebMediaUrl } from './hosts.js';

const MAX_BYTES = 2 * 1024 ** 3;           // a stream bigger than this isn't put together in memory
const PARALLEL = 4;

export class StreamError extends Error {}

async function get(url, { range, withCookies, fetcher, as = 'bytes' } = {}) {
  if (!allowedWebMediaUrl(url)) throw new StreamError('A piece of this stream is on a server SaveX may not use');
  const headers = range ? { Range: `bytes=${range[0]}-${range[1]}` } : {};
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // With the site's cookies when allowed; a server that lets any page read it ("*") refuses a request that
      // carries cookies, so then without them.
      // Through a page (fetchViaPage): the page asks, as its player does.
      if (fetcher) {
        const bytes = await fetcher(url, range);
        return as === 'text' ? new TextDecoder().decode(bytes) : bytes;
      }
      let res;
      try { res = await fetch(url, { headers, credentials: withCookies ? 'include' : 'omit', cache: 'no-store' }); }
      catch (e) { if (!withCookies) throw e; res = await fetch(url, { headers, credentials: 'omit', cache: 'no-store' }); }
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      return as === 'text' ? await res.text() : new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      last = e;
      if (e.status && e.status < 500 && e.status !== 429) break;     // won't get better by asking again
      await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw last;
}

/** Fetches every piece, a few at a time, in order. pieces: [{url, range?}] */
async function getAll(pieces, opts, onBytes) {
  const out = new Array(pieces.length);
  let next = 0, total = 0;
  async function worker() {
    while (next < pieces.length) {
      const i = next++;
      out[i] = await get(pieces[i].url, { ...opts, range: pieces[i].range });
      total += out[i].length;
      onBytes?.(total);
      if (total > MAX_BYTES) throw new StreamError('This video is too long to save (over 2 GB)');
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, pieces.length) }, worker));
  return out;
}

const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const resolve = (u, base) => new URL(u, base).href;

// ---------------------------------------------------------------- HLS
function attrs(line) {
  const out = {};
  for (const m of line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}
function byteRange(spec, prevEnd) {
  const [len, off] = String(spec).split('@');
  const start = off != null ? Number(off) : prevEnd;
  return [start, start + Number(len) - 1];
}

/** A media playlist -> { init: {url, range}|null, pieces: [{url, range}], ts } */
function mediaPlaylist(text, base) {
  if (!/#EXT-X-ENDLIST/.test(text)) throw new StreamError("This is a live stream. SaveX saves videos once they've finished");
  const pieces = [];
  let init = null, range = null, prevEnd = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-KEY') || line.startsWith('#EXT-X-SESSION-KEY')) {
      const a = attrs(line.slice(line.indexOf(':') + 1));
      if (a.METHOD && a.METHOD !== 'NONE') throw new StreamError('This video is protected, so SaveX can\'t save it');
    } else if (line.startsWith('#EXT-X-MAP')) {
      const a = attrs(line.slice(11));
      init = { url: resolve(a.URI, base), range: a.BYTERANGE ? byteRange(a.BYTERANGE, 0) : null };
    } else if (line.startsWith('#EXT-X-BYTERANGE')) {
      range = byteRange(line.slice(17), prevEnd);
    } else if (!line.startsWith('#')) {
      pieces.push({ url: resolve(line, base), range });
      if (range) prevEnd = range[1] + 1;
      range = null;
    }
  }
  if (!pieces.length) throw new StreamError('This stream has no pieces');
  return { init, pieces, ts: !init };
}

/** HLS pieces -> fragmented MP4 bytes. */
async function hlsTrack(pl, opts, onBytes) {
  const [initBytes] = pl.init ? await getAll([pl.init], opts) : [null];
  const data = await getAll(pl.pieces, opts, onBytes);
  if (!pl.ts) return concat([initBytes, ...data]);
  return transmux(data);
}

/** MPEG-TS (or packed AAC) pieces -> one fragmented MP4, with mux.js. */
function transmux(pieces) {
  const muxjs = globalThis.muxjs;
  if (!muxjs?.mp4?.Transmuxer) throw new StreamError('The stream converter did not load');
  const t = new muxjs.mp4.Transmuxer({ remux: true });
  let init = null;
  const out = [];
  t.on('data', (seg) => { if (!init && seg.initSegment?.length) init = seg.initSegment; out.push(new Uint8Array(seg.data)); });
  for (const p of pieces) { t.push(p); t.flush(); }
  if (!init || !out.length) throw new StreamError("This stream's pieces couldn't be read");
  return concat([new Uint8Array(init), ...out]);
}

async function saveHls(url, opts, onBytes) {
  const text = await get(url, { ...opts, as: 'text' });
  if (!text.startsWith('#EXTM3U')) throw new StreamError("That address isn't an HLS playlist");
  if (!/#EXT-X-STREAM-INF/.test(text)) return hlsTrack(mediaPlaylist(text, url), opts, onBytes);

  // A master playlist: the variant with the most bits a second, and its sound if that comes separately.
  const lines = text.split(/\r?\n/).map(l => l.trim());
  const variants = [], audio = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
      const a = attrs(lines[i].slice(18));
      let j = i + 1;
      while (j < lines.length && (!lines[j] || lines[j].startsWith('#'))) j++;
      if (lines[j]) variants.push({ url: resolve(lines[j], url), bw: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH) || 0, audio: a.AUDIO, codecs: a.CODECS || '' });
    } else if (lines[i].startsWith('#EXT-X-MEDIA')) {
      const a = attrs(lines[i].slice(13));
      if (a.TYPE === 'AUDIO') audio.push({ group: a['GROUP-ID'], url: a.URI ? resolve(a.URI, url) : null, def: a.DEFAULT === 'YES', lang: a.LANGUAGE });
    } else if (lines[i].startsWith('#EXT-X-SESSION-KEY')) {
      const a = attrs(lines[i].slice(19));
      if (a.METHOD && a.METHOD !== 'NONE') throw new StreamError('This video is protected, so SaveX can\'t save it');
    }
  }
  variants.sort((a, b) => b.bw - a.bw);
  const best = variants[0];
  if (!best) throw new StreamError('This playlist names no video');
  const sound = audio.filter(a => a.group === best.audio && a.url).sort((a, b) => b.def - a.def)[0];
  const video = mediaPlaylist(await get(best.url, { ...opts, as: 'text' }), best.url);
  if (!sound) return hlsTrack(video, opts, onBytes);
  const soundPl = mediaPlaylist(await get(sound.url, { ...opts, as: 'text' }), sound.url);
  let vBytes = 0, aBytes = 0;
  const [v, a] = await Promise.all([
    hlsTrack(video, opts, (n) => { vBytes = n; onBytes?.(vBytes + aBytes); }),
    hlsTrack(soundPl, opts, (n) => { aBytes = n; onBytes?.(vBytes + aBytes); }),
  ]);
  try { return muxAV(v, a); }
  catch (e) { console.warn('SaveX: joining the stream\'s sound failed; keeping the video silent', e); return v; }
}

// ---------------------------------------------------------------- DASH
function seconds(iso) {             // "PT1H2M3.5S" -> 3723.5
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(iso || '').trim());
  if (!m) return 0;
  return (Number(m[1] || 0) * 86400) + (Number(m[2] || 0) * 3600) + (Number(m[3] || 0) * 60) + Number(m[4] || 0);
}
const kids = (el, name) => [...el.children].filter(c => c.localName === name);
const kid = (el, name) => kids(el, name)[0] || null;
function baseOf(chain, mpdUrl) {
  let base = mpdUrl;
  for (const el of chain) { const b = el && kid(el, 'BaseURL'); if (b?.textContent.trim()) base = resolve(b.textContent.trim(), base); }
  return base;
}
function fill(template, vars) {
  return template.replace(/\$(RepresentationID|Number|Time|Bandwidth)(?:%0(\d+)d)?\$|\$\$/g, (m, name, width) => {
    if (m === '$$') return '$';
    const v = String(vars[name]);
    return width ? v.padStart(Number(width), '0') : v;
  });
}
const parseRange = (s) => { const [a, b] = String(s).split('-').map(Number); return [a, b]; };

/** One Representation -> [{url, range}] (its start first, when it has one). */
function dashPieces(rep, set, period, mpd, mpdUrl) {
  const base = baseOf([mpd, period, set, rep], mpdUrl);
  // SegmentTemplate: its attributes may be split between the AdaptationSet and the Representation.
  const tpls = [kid(period, 'SegmentTemplate'), kid(set, 'SegmentTemplate'), kid(rep, 'SegmentTemplate')].filter(Boolean);
  if (tpls.length) {
    const at = (name) => { for (const t of [...tpls].reverse()) if (t.hasAttribute(name)) return t.getAttribute(name); return null; };
    const timeline = tpls.map(t => kid(t, 'SegmentTimeline')).filter(Boolean).pop();
    const vars = { RepresentationID: rep.getAttribute('id'), Bandwidth: rep.getAttribute('bandwidth') };
    const out = [];
    const initT = at('initialization');
    if (initT) out.push({ url: resolve(fill(initT, vars), base) });
    const media = at('media');
    if (!media) throw new StreamError("This stream doesn't say where its pieces are");
    let number = Number(at('startNumber') ?? 1);
    const scale = Number(at('timescale') || 1);
    if (timeline) {
      let time = 0;
      for (const s of kids(timeline, 'S')) {
        if (s.hasAttribute('t')) time = Number(s.getAttribute('t'));
        const d = Number(s.getAttribute('d')), r = Number(s.getAttribute('r') || 0);
        if (r < 0) throw new StreamError('This stream has no end, so SaveX can\'t save it');
        for (let k = 0; k <= r; k++) { out.push({ url: resolve(fill(media, { ...vars, Number: number++, Time: time }), base) }); time += d; }
      }
    } else {
      const dur = Number(at('duration'));
      const total = seconds(period.getAttribute('duration')) || seconds(mpd.getAttribute('mediaPresentationDuration'));
      if (!dur || !total) throw new StreamError('This stream doesn\'t say how long it is');
      const count = Math.ceil(total / (dur / scale) - 1e-9);
      for (let k = 0; k < count; k++) out.push({ url: resolve(fill(media, { ...vars, Number: number + k, Time: k * dur }), base) });
    }
    return out;
  }
  const list = kid(rep, 'SegmentList') || kid(set, 'SegmentList');
  if (list) {
    const out = [];
    const init = kid(list, 'Initialization');
    if (init) out.push({ url: init.getAttribute('sourceURL') ? resolve(init.getAttribute('sourceURL'), base) : base, range: init.getAttribute('range') ? parseRange(init.getAttribute('range')) : null });
    for (const s of kids(list, 'SegmentURL')) {
      out.push({ url: s.getAttribute('media') ? resolve(s.getAttribute('media'), base) : base, range: s.getAttribute('mediaRange') ? parseRange(s.getAttribute('mediaRange')) : null });
    }
    return out;
  }
  return [{ url: base }];                   // one whole file (SegmentBase)
}

async function saveDash(url, opts, onBytes) {
  const text = await get(url, { ...opts, as: 'text' });
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const mpd = doc.documentElement;
  if (!mpd || mpd.localName !== 'MPD') throw new StreamError("That address isn't a DASH manifest");
  if (mpd.getAttribute('type') === 'dynamic') throw new StreamError("This is a live stream. SaveX saves videos once they've finished");
  if (doc.getElementsByTagNameNS('*', 'ContentProtection').length) throw new StreamError('This video is protected, so SaveX can\'t save it');
  const period = kid(mpd, 'Period');
  if (!period) throw new StreamError('This manifest names no video');

  const best = (type) => {
    let pick = null;
    for (const set of kids(period, 'AdaptationSet')) {
      for (const rep of kids(set, 'Representation')) {
        const mime = rep.getAttribute('mimeType') || set.getAttribute('mimeType') || '';
        const ctype = set.getAttribute('contentType') || mime.split('/')[0];
        if (ctype !== type || !/mp4/.test(mime)) continue;            // (WebM pieces can't be joined here)
        const bw = Number(rep.getAttribute('bandwidth')) || 0;
        if (!pick || bw > pick.bw) pick = { rep, set, bw };
      }
    }
    return pick;
  };
  const v = best('video'), a = best('audio');
  if (!v && !a) throw new StreamError('This manifest has no MP4 video SaveX can join');
  let vBytes = 0, aBytes = 0;
  const one = async (p, setN) => concat(await getAll(dashPieces(p.rep, p.set, period, mpd, url), opts, (n) => { setN(n); onBytes?.(vBytes + aBytes); }));
  const [vb, ab] = await Promise.all([v ? one(v, n => { vBytes = n; }) : null, a ? one(a, n => { aBytes = n; }) : null]);
  if (!vb) return ab;
  if (!ab) return vb;
  try { return muxAV(vb, ab); }
  catch (e) { console.warn('SaveX: joining the stream\'s sound failed; keeping the video silent', e); return vb; }
}

/** A stream at `url` ({type: 'hls'|'dash'}) -> a Blob of one MP4. */
export async function saveStream({ url, type, withCookies = true, onBytes, fetcher }) {
  const opts = { withCookies, fetcher };
  const bytes = type === 'dash' ? await saveDash(url, opts, onBytes) : await saveHls(url, opts, onBytes);
  const isAudio = !findTrack(bytes, 'vide');
  return new Blob([bytes], { type: isAudio ? 'audio/mp4' : 'video/mp4' });
}

// Does an MP4 have a track of this kind? (Sound-only streams are saved as .m4a.)
function findTrack(bytes, handler) {
  const s = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 256 * 1024)));
  return s.includes('hdlr') && s.includes(handler);
}
