// Whole-thread transcript builder (HTML + Markdown) for connected posts on X, Threads, Bluesky,
// Reddit, and Mastodon. Media references link to the relative local file saved alongside the
// transcript, with automatic remote fallback if a file hasn't finished downloading or was skipped.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Selects and orders the posts belonging to a thread starting from `root` (or all posts in `candidates`
 * by the same creator/thread). Returns chronologically ordered posts (oldest first).
 */
export function orderThreadPosts(posts, rootCode = null) {
  const list = [...(posts || [])].filter(Boolean);
  if (!list.length) return [];
  const root = rootCode ? list.find(p => p.code === rootCode || p.id?.endsWith(':' + rootCode)) : null;
  const author = root?.user?.username?.toLowerCase();
  const filtered = author
    ? list.filter(p => (p.user?.username || '').toLowerCase() === author || p.code === root.code)
    : list;
  const seen = new Set();
  const deduped = [];
  for (const p of filtered) {
    const k = p.id || p.code;
    if (!k || seen.has(k)) continue;
    seen.add(k);
    deduped.push(p);
  }
  return deduped.sort((a, b) => (a.takenAt || 0) - (b.takenAt || 0));
}

/** Builds a clean Markdown transcript of a thread. `localPaths` maps post.id -> [relativePath, ...]. */
export function buildThreadMarkdown(threadPosts, { platformName = '', localPaths = null } = {}) {
  const ordered = orderThreadPosts(threadPosts);
  if (!ordered.length) return '';
  const first = ordered[0];
  const user = first.user?.username || 'unknown';
  const date = first.takenAt ? new Date(first.takenAt).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
  const lines = [
    `# Thread by @${user}${platformName ? ` (${platformName})` : ''}`,
    '',
    `- **Date:** ${date}`,
    `- **Posts:** ${ordered.length}`,
    first.url ? `- **Original:** ${first.url}` : '',
    '',
    '---',
    '',
  ].filter(v => v !== null);

  ordered.forEach((p, idx) => {
    const ts = p.takenAt ? new Date(p.takenAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '';
    lines.push(`## ${idx + 1}. ${ts}${p.url ? ` — [link](${p.url})` : ''}`);
    lines.push('');
    if (p.caption) {
      lines.push(p.caption.trim());
      lines.push('');
    }
    const locals = localPaths?.get(p.id) || [];
    (p.media || []).forEach((m, mi) => {
      const target = locals[mi] || m.url;
      if (!target) return;
      if (m.kind === 'image' || m.kind === 'gif') lines.push(`![${(p.altText || `media ${mi + 1}`).replace(/[\[\]\r\n]+/g, ' ')}](${target})`);
      else lines.push(`- [${m.kind === 'audio' ? 'Audio' : 'Video'} ${mi + 1}](${target})`);
    });
    if (p.media?.length) lines.push('');
  });
  return lines.join('\n').trim() + '\n';
}

/** Builds a self-contained dark-mode HTML thread reader. */
export function buildThreadHtml(threadPosts, { platformName = '', localPaths = null } = {}) {
  const ordered = orderThreadPosts(threadPosts);
  const first = ordered[0] || {};
  const user = first.user?.username || 'unknown';
  const date = first.takenAt ? new Date(first.takenAt).toLocaleDateString() : new Date().toLocaleDateString();
  const blocks = ordered.map((p, idx) => {
    const ts = p.takenAt ? new Date(p.takenAt).toLocaleString() : '';
    const locals = localPaths?.get(p.id) || [];
    const mediaHtml = (p.media || []).map((m, mi) => {
      const local = locals[mi] || '';
      const src = local || m.url;
      if (!src) return '';
      const fb = local && m.url ? ` onerror="if(!this.dataset.fb){this.dataset.fb=1;this.src='${esc(m.url)}'}"` : '';
      if (m.kind === 'video') {
        return `<video src="${esc(src)}"${m.poster ? ` poster="${esc(m.poster)}"` : ''} controls preload="metadata"${fb}></video>`;
      }
      if (m.kind === 'audio') {
        return `<audio src="${esc(src)}" controls preload="metadata"${fb}></audio>`;
      }
      return `<a href="${esc(src)}" target="_blank" rel="noreferrer"><img src="${esc(src)}" loading="lazy" alt="${esc(p.altText || '')}"${fb}></a>`;
    }).filter(Boolean).join('');
    return `<article class="post">
      <header class="phead"><b>#${idx + 1} · @${esc(p.user?.username || user)}</b><span>${esc(ts)}</span>${p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noreferrer">Original ↗</a>` : ''}</header>
      ${p.caption ? `<div class="cap">${esc(p.caption)}</div>` : ''}
      ${mediaHtml ? `<div class="media">${mediaHtml}</div>` : ''}
    </article>`;
  }).join('\n');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Thread by @${esc(user)} · SaveX</title>
<style>
:root{color-scheme:dark;--bg:#09090b;--card:#111114;--line:#222228;--fg:#f4f4f5;--mute:#8e8e98;--acc:#ff2d2d}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:740px;margin:0 auto;padding:28px 18px 64px}
.top{padding-bottom:18px;margin-bottom:22px;border-bottom:1px solid var(--line)}
.top h1{margin:0 0 6px;font-size:22px}.top p{margin:0;color:var(--mute);font-size:13px}
.post{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin-bottom:14px}
.phead{display:flex;align-items:center;gap:10px;font-size:13px;color:var(--mute);margin-bottom:10px}
.phead b{color:var(--fg)}.phead a{margin-left:auto;color:var(--acc);text-decoration:none;font-weight:600}
.cap{white-space:pre-wrap;word-break:break-word;margin-bottom:10px}
.media{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin-top:8px}
.media img,.media video{width:100%;height:auto;max-height:560px;object-fit:contain;border-radius:10px;background:#000;display:block}
.media audio{width:100%}
</style></head><body><main class="wrap">
<header class="top"><h1>Thread by @${esc(user)}${platformName ? ` · ${esc(platformName)}` : ''}</h1>
<p>${ordered.length} post${ordered.length === 1 ? '' : 's'} · ${esc(date)} · Saved with SaveX</p></header>
${blocks}
</main></body></html>`;
}
