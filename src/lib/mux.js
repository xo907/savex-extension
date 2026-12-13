// Joins a video-only MP4 and an audio-only MP4 into one file, without re-encoding: the browser
// twin of the Android app's Mux.kt. Reddit keeps a video's sound in a separate file.
//
// Works on the box level. Both inputs must be the same kind of MP4:
// - plain ("progressive"): one moov with sample tables pointing into mdat. The output has both
//   tracks in its moov and both files' mdat data after it; chunk offsets are moved to match.
// - fragmented (DASH): a moov with mvex, then moof+mdat pairs. The output has both tracks in its
//   moov and every fragment, interleaved by time, with each fragment's track id rewritten.

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'mvex', 'moof', 'traf']);

// Top-level or child boxes of buf[start, end): [{ type, start, end, body }] (body = payload start).
function boxes(buf, start = 0, end = buf.length) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    const type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
    let body = p + 8;
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); body = p + 16; }
    else if (size === 0) size = end - p; // runs to the end
    if (size < body - p || p + size > end) throw new Error(`Broken MP4 box "${type}"`);
    out.push({ type, start: p, end: p + size, body });
    p += size;
  }
  return out;
}
const child = (buf, box, type) => boxes(buf, box.body, box.end).find(b => b.type === type);
const children = (buf, box, type) => boxes(buf, box.body, box.end).filter(b => b.type === type);
function find(buf, box, path) {
  let b = box;
  for (const t of path) { b = b && child(buf, b, t); }
  return b || null;
}

const view = (buf) => new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
const u64 = (dv, p) => Number(dv.getBigUint64(p));
const setU64 = (dv, p, v) => dv.setBigUint64(p, BigInt(Math.round(v)));

function handlerOf(buf, trak) {
  const hdlr = find(buf, trak, ['mdia', 'hdlr']);
  return hdlr ? String.fromCharCode(...buf.subarray(hdlr.body + 8, hdlr.body + 12)) : '';
}
function mediaTimescale(buf, trak) {
  const mdhd = find(buf, trak, ['mdia', 'mdhd']);
  return view(buf).getUint32(mdhd.body + (buf[mdhd.body] === 1 ? 20 : 12));
}
function trackId(buf, trak) {
  const tkhd = child(buf, trak, 'tkhd');
  return view(buf).getUint32(tkhd.body + (buf[tkhd.body] === 1 ? 20 : 12));
}
// mvhd fields: { timescale, duration } and setters.
function mvhdInfo(buf, mvhd) {
  const dv = view(buf), v1 = buf[mvhd.body] === 1;
  const ts = mvhd.body + (v1 ? 20 : 12);
  return { timescale: dv.getUint32(ts), duration: v1 ? u64(dv, ts + 4) : dv.getUint32(ts + 4), durAt: ts + 4, v1 };
}

function parse(buf, handler) {
  const top = boxes(buf);
  const moov = top.find(b => b.type === 'moov');
  if (!moov) throw new Error('No moov box');
  const trak = children(buf, moov, 'trak').find(t => handlerOf(buf, t) === handler);
  if (!trak) throw new Error(`No ${handler === 'vide' ? 'video' : 'audio'} track`);
  const mvex = child(buf, moov, 'mvex');
  const id = trackId(buf, trak);
  return {
    buf, top, moov, trak, id, mvex,
    mvhd: mvhdInfo(buf, child(buf, moov, 'mvhd')),
    fragmented: !!mvex && top.some(b => b.type === 'moof'),
    trex: mvex && children(buf, mvex, 'trex').find(t => view(buf).getUint32(t.body + 4) === id),
    timescale: mediaTimescale(buf, trak),
  };
}

// A copy of box [start, end) of src, as a standalone Uint8Array.
const copy = (src, b) => src.slice(b.start, b.end);

// Sets the track id inside a copied trak (tkhd) and rescales its movie-timescale durations.
function retrack(trakBytes, newId, scale) {
  const dv = view(trakBytes);
  const trak = boxes(trakBytes)[0];
  const tkhd = child(trakBytes, trak, 'tkhd');
  const v1 = trakBytes[tkhd.body] === 1;
  dv.setUint32(tkhd.body + (v1 ? 20 : 12), newId);
  const durAt = tkhd.body + (v1 ? 28 : 20);
  if (scale !== 1) {
    if (v1) setU64(dv, durAt, u64(dv, durAt) * scale); else dv.setUint32(durAt, Math.round(dv.getUint32(durAt) * scale));
    const elst = find(trakBytes, trak, ['edts', 'elst']);
    if (elst) {
      const ev1 = trakBytes[elst.body] === 1, n = dv.getUint32(elst.body + 4);
      for (let i = 0, p = elst.body + 8; i < n; i++, p += ev1 ? 20 : 12) {
        if (ev1) setU64(dv, p, u64(dv, p) * scale); else dv.setUint32(p, Math.round(dv.getUint32(p) * scale));
      }
    }
  }
  return trakBytes;
}

function box(type, ...parts) {
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  view(out).setUint32(0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let p = 8;
  for (const part of parts) { out.set(part, p); p += part.length; }
  return out;
}
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let p = 0;
  for (const part of parts) { out.set(part, p); p += part.length; }
  return out;
}

// The output moov: video's mvhd (longest duration, next track id 3), both traks, and for
// fragmented files an mvex with both tracks' defaults.
function buildMoov(v, a, vTrak, aTrak) {
  const mvhd = copy(v.buf, child(v.buf, v.moov, 'mvhd'));
  const mdv = view(mvhd), mi = mvhdInfo(mvhd, boxes(mvhd)[0]);
  const aDur = a.mvhd.duration * (v.mvhd.timescale / a.mvhd.timescale);
  const dur = Math.max(mi.duration, aDur);
  if (mi.v1) setU64(mdv, mi.durAt, dur); else mdv.setUint32(mi.durAt, Math.round(dur));
  mdv.setUint32(mvhd.length - 4, 3); // next_track_ID
  const parts = [mvhd, vTrak, aTrak];
  if (v.fragmented) {
    const trexV = copy(v.buf, v.trex), trexA = copy(a.buf, a.trex);
    view(trexV).setUint32(12, 1); view(trexA).setUint32(12, 2);
    const mvexParts = [];
    const mehd = child(v.buf, v.mvex, 'mehd');
    if (mehd) {
      const m = copy(v.buf, mehd), md = view(m), mv1 = m[8] === 1;
      const am = child(a.buf, a.mvex, 'mehd');
      const aLen = am ? (a.buf[am.body] === 1 ? u64(view(a.buf), am.body + 4) : view(a.buf).getUint32(am.body + 4)) * (v.mvhd.timescale / a.mvhd.timescale) : 0;
      const vLen = mv1 ? u64(md, 12) : md.getUint32(12);
      if (mv1) setU64(md, 12, Math.max(vLen, aLen)); else md.setUint32(12, Math.round(Math.max(vLen, aLen)));
      mvexParts.push(m);
    }
    mvexParts.push(trexV, trexA);
    parts.push(box('mvex', ...mvexParts));
  }
  return box('moov', ...parts);
}

// ---------- plain MP4 ----------
function muxProgressive(v, a) {
  const vTrak = retrack(copy(v.buf, v.trak), 1, 1);
  const aTrak = retrack(copy(a.buf, a.trak), 2, v.mvhd.timescale / a.mvhd.timescale);
  const ftyp = v.top.find(b => b.type === 'ftyp');
  const head = [ftyp ? copy(v.buf, ftyp) : box('ftyp', new Uint8Array([105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 109, 112, 52, 49]))];
  const moov = buildMoov(v, a, vTrak, aTrak);
  const vData = v.top.filter(b => b.type === 'mdat'), aData = a.top.filter(b => b.type === 'mdat');
  const payload = [...vData, ...aData].reduce((n, b) => n + (b.end - b.body), 0);
  const large = payload + 8 > 0xffffffff;
  const mdatHead = new Uint8Array(large ? 16 : 8);
  const hv = view(mdatHead);
  if (large) { hv.setUint32(0, 1); hv.setBigUint64(8, BigInt(payload + 16)); } else hv.setUint32(0, payload + 8);
  mdatHead.set([109, 100, 97, 116], 4);

  // Where each source mdat's payload lands in the output.
  let at = head[0].length + moov.length + mdatHead.length;
  const place = (list) => list.map(b => { const r = { from: b.body, to: b.end, shift: at - b.body }; at += b.end - b.body; return r; });
  const vMap = place(vData), aMap = place(aData);

  // Chunk offsets in the copied traks (inside the new moov) point at the new positions.
  const mv = view(moov);
  const moovBox = boxes(moov)[0];
  const traks = children(moov, moovBox, 'trak');
  [[traks[0], vMap], [traks[1], aMap]].forEach(([trak, map]) => {
    const stbl = find(moov, trak, ['mdia', 'minf', 'stbl']);
    const stco = child(moov, stbl, 'stco'), co64 = child(moov, stbl, 'co64');
    const move = (off) => {
      const r = map.find(m => off >= m.from && off < m.to);
      if (!r) throw new Error('A chunk lies outside the media data');
      return off + r.shift;
    };
    if (stco) {
      const n = mv.getUint32(stco.body + 4);
      for (let i = 0; i < n; i++) {
        const p = stco.body + 8 + i * 4, off = move(mv.getUint32(p));
        if (off > 0xffffffff) throw new Error('Too large for 32-bit chunk offsets');
        mv.setUint32(p, off);
      }
    } else if (co64) {
      const n = mv.getUint32(co64.body + 4);
      for (let i = 0; i < n; i++) { const p = co64.body + 8 + i * 8; setU64(mv, p, move(u64(mv, p))); }
    } else throw new Error('No chunk offsets');
  });

  return concat([...head, moov, mdatHead,
    ...vData.map(b => v.buf.subarray(b.body, b.end)), ...aData.map(b => a.buf.subarray(b.body, b.end))]);
}

// ---------- fragmented MP4 ----------
function fragmentsOf(src, newId) {
  const out = [];
  const top = src.top;
  for (let i = 0; i < top.length; i++) {
    if (top[i].type !== 'moof') continue;
    // A moof and the boxes after it up to the next moof (its mdat).
    let j = i + 1;
    while (j < top.length && top[j].type !== 'moof' && top[j].type !== 'mfra') j++;
    const moof = top[i];
    const extra = top.slice(i + 1, j).filter(b => b.type === 'mdat');
    let time = 0;
    const trafs = children(src.buf, moof, 'traf').filter(t => view(src.buf).getUint32(child(src.buf, t, 'tfhd').body + 4) === src.id);
    if (!trafs.length) continue;
    const tfdt = child(src.buf, trafs[0], 'tfdt');
    if (tfdt) time = (src.buf[tfdt.body] === 1 ? u64(view(src.buf), tfdt.body + 4) : view(src.buf).getUint32(tfdt.body + 4)) / src.timescale;
    out.push({ src, moof, extra, newId, time });
  }
  return out;
}

function muxFragmented(v, a) {
  const vTrak = retrack(copy(v.buf, v.trak), 1, 1);
  const aTrak = retrack(copy(a.buf, a.trak), 2, v.mvhd.timescale / a.mvhd.timescale);
  const ftyp = v.top.find(b => b.type === 'ftyp');
  const parts = [ftyp ? copy(v.buf, ftyp) : box('ftyp', new Uint8Array([105, 115, 111, 54, 0, 0, 2, 0, 105, 115, 111, 54, 109, 112, 52, 49]))];
  parts.push(buildMoov(v, a, vTrak, aTrak));
  let at = parts.reduce((n, p) => n + p.length, 0);

  const frags = [...fragmentsOf(v, 1), ...fragmentsOf(a, 2)].sort((x, y) => x.time - y.time || x.newId - y.newId);
  if (!frags.length) throw new Error('No fragments');
  let seq = 1;
  for (const f of frags) {
    const moof = copy(f.src.buf, f.moof), dv = view(moof);
    const top = boxes(moof)[0];
    const shift = at - f.moof.start;
    const mfhd = child(moof, top, 'mfhd');
    if (mfhd) dv.setUint32(mfhd.body + 4, seq++);
    for (const traf of children(moof, top, 'traf')) {
      const tfhd = child(moof, traf, 'tfhd');
      const flags = dv.getUint32(tfhd.body) & 0xffffff;
      if (dv.getUint32(tfhd.body + 4) !== f.src.id) continue;
      dv.setUint32(tfhd.body + 4, f.newId);
      if (flags & 1) setU64(dv, tfhd.body + 8, u64(dv, tfhd.body + 8) + shift); // absolute base offset
    }
    // Other tracks' trafs in the same moof (not expected in single-track files) would point at
    // data we keep anyway, so they're left alone.
    parts.push(moof);
    at += moof.length;
    for (const b of f.extra) { parts.push(f.src.buf.subarray(b.start, b.end)); at += b.end - b.start; }
  }
  return concat(parts);
}

/** Video bytes + audio bytes -> one MP4 with both (Uint8Array). Throws if it can't. */
export function muxAV(videoBytes, audioBytes) {
  const v = parse(videoBytes instanceof Uint8Array ? videoBytes : new Uint8Array(videoBytes), 'vide');
  const a = parse(audioBytes instanceof Uint8Array ? audioBytes : new Uint8Array(audioBytes), 'soun');
  if (v.fragmented !== a.fragmented) throw new Error('One file is fragmented and the other is not');
  if (v.fragmented && (!v.trex || !a.trex)) throw new Error('Missing track defaults (trex)');
  return v.fragmented ? muxFragmented(v, a) : muxProgressive(v, a);
}

// For tests.
export const _internal = { boxes, child, children, find, handlerOf };
