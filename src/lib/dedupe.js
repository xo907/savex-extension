// Local duplicate folder grouping: clusters exact copies (SHA-256) and near-identical photos
// (64-bit perceptual dHash within `maxHamming`), automatically recommending the highest-quality copy
// to keep (largest pixel area first, then largest byte size).
import { splitHash, hamming } from './hash.js';

/** Quality score for choosing which file to keep inside a duplicate group. */
export function qualityScore(rec) {
  const area = (Number(rec.w) || 0) * (Number(rec.h) || 0);
  const size = Number(rec.size) || 0;
  // Pixel resolution dominates; file size breaks ties (higher bitrate / less compression).
  return area * 1e6 + size;
}

/**
 * Groups duplicate media records.
 * Each record: { id?, path, name, size, sha256, phash?, w?, h?, kind }
 * Returns Array<{ reason: 'exact' | 'similar', keep: rec, dupes: rec[], items: rec[] }>
 */
export function groupDuplicates(records, maxHamming = 6) {
  const list = [...(records || [])];
  const n = list.length;
  if (n < 2) return [];

  // Disjoint-set union so exact + perceptual matches merge cleanly into coherent clusters.
  const parent = Array.from({ length: n }, (_, i) => i);
  const reasonOf = new Map(); // root -> 'exact' | 'similar'
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const unite = (a, b, reason) => {
    const ra = find(a), rb = find(b);
    if (ra === rb) {
      if (reason === 'exact') reasonOf.set(ra, 'exact');
      return;
    }
    parent[rb] = ra;
    const prev = reasonOf.get(ra) || reasonOf.get(rb);
    reasonOf.set(ra, prev === 'exact' || reason === 'exact' ? 'exact' : 'similar');
  };

  // 1. Exact SHA-256 matches (O(n))
  const bySha = new Map();
  for (let i = 0; i < n; i++) {
    const sha = list[i].sha256;
    if (!sha) continue;
    if (bySha.has(sha)) unite(bySha.get(sha), i, 'exact');
    else bySha.set(sha, i);
  }

  // 2. Perceptual dHash matches for images (pairwise; fast for thousands of photos)
  const imgs = [];
  for (let i = 0; i < n; i++) {
    if (list[i].phash && list[i].kind !== 'video') {
      const pair = Array.isArray(list[i].phash) ? list[i].phash : splitHash(String(list[i].phash));
      imgs.push([i, pair]);
    }
  }
  const tol = Math.max(0, Number(maxHamming) || 0);
  if (tol > 0) {
    for (let a = 0; a < imgs.length; a++) {
      const [ia, ha] = imgs[a];
      for (let b = a + 1; b < imgs.length; b++) {
        const [ib, hb] = imgs[b];
        if (find(ia) === find(ib)) continue;
        if (hamming(ha, hb) <= tol) unite(ia, ib, 'similar');
      }
    }
  }

  const clusters = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(list[i]);
  }

  const groups = [];
  for (const [root, items] of clusters) {
    if (items.length < 2) continue;
    items.sort((a, b) => qualityScore(b) - qualityScore(a) || String(a.path || '').localeCompare(String(b.path || '')));
    const [keep, ...dupes] = items;
    const allSameSha = items.every(x => x.sha256 && x.sha256 === keep.sha256);
    groups.push({
      reason: allSameSha ? 'exact' : (reasonOf.get(root) || 'similar'),
      keep,
      dupes,
      items,
      reclaimBytes: dupes.reduce((sum, d) => sum + (Number(d.size) || 0), 0),
    });
  }
  return groups.sort((a, b) => b.reclaimBytes - a.reclaimBytes || b.items.length - a.items.length);
}
