// Paste into the DevTools Console (F12) on a Reddit feed with a few image/video posts on screen.
// It only reads: it asks Reddit for one post's data the way SaveX does, and lists what each post
// element says about its media. Prints a report and copies it to the clipboard.
(async () => {
  const posts = [...document.querySelectorAll('shreddit-post')].filter(p => p.getAttribute('post-type') !== 'text').slice(0, 4);
  const ids = posts.map(p => p.id).filter(Boolean);
  const api = {};
  try {
    const r = await fetch(`/by_id/${ids.join(',')}.json?raw_json=1`, { credentials: 'include' });
    const t = await r.text();
    api.status = r.status; api.redirected = r.redirected; api.finalPath = new URL(r.url).pathname.slice(0, 80);
    api.type = r.headers.get('content-type');
    api.start = t.slice(0, 160);
    try { const j = JSON.parse(t); api.children = j?.data?.children?.length; api.firstKind = j?.data?.children?.[0]?.kind; } catch { api.json = false; }
  } catch (e) { api.error = String(e); }
  const SKIP = /^(class|style|slot|tabindex|role)$/;
  const report = {
    api,
    corePresent: !!window.SaveXCapture,
    posts: posts.map(p => ({
      attrs: Object.fromEntries([...p.attributes].filter(a => !SKIP.test(a.name)).map(a => [a.name, a.value.slice(0, 120)])),
      media: [...p.querySelectorAll('img, video, shreddit-player, shreddit-player-2, gallery-carousel, shreddit-aspect-ratio, [packaged-media-json]')]
        .slice(0, 8).map(el => ({
          tag: el.tagName.toLowerCase(),
          src: (el.getAttribute('src') || el.currentSrc || '').slice(0, 140),
          srcset: (el.getAttribute('srcset') || '').split(',').pop()?.trim().slice(0, 140),
          poster: (el.getAttribute('poster') || '').slice(0, 140),
          packaged: el.hasAttribute('packaged-media-json') ? el.getAttribute('packaged-media-json').slice(0, 200) : undefined,
          alt: (el.getAttribute('alt') || '').slice(0, 40),
          w: el.getAttribute('width'),
        })),
    })),
  };
  const text = JSON.stringify(report, null, 2);
  console.log(text);
  try { copy(text); console.log('(Copied to clipboard.)'); } catch {}
})();
