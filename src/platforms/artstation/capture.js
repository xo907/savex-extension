// ArtStation adapter, page side (MAIN world). Runs after src/capture/core.js.
//
// Captures ArtStation's /projects/<hash>.json and /users/<user>/projects.json responses,
// extracting full-resolution 4K artwork images and videos.
(() => {
  const to4k = (url) => {
    if (!url || !/artstation\.com\/p\/assets\//i.test(url)) return { url, fallbackUrl: null };
    const hi = url.replace(/\/(?:smaller_square|small|medium|large)\//, '/4k/');
    return hi !== url ? { url: hi, fallbackUrl: url } : { url, fallbackUrl: null };
  };

  function mediaOf(o, u) {
    const out = [];
    const seen = new Set();
    const push = (m) => { if (m?.url && !seen.has(m.url)) { seen.add(m.url); out.push(m); } };

    for (const a of o.assets || []) {
      if (!a || typeof a !== 'object') continue;
      if (a.asset_type === 'video_clip' || a.asset_type === 'video') {
        const vUrl = a.player_embedded?.match(/https:\/\/[^"'\s]+\.mp4[^"'\s]*/i)?.[0] || a.video_url;
        if (vUrl) push({ kind: 'video', url: vUrl, assetId: String(a.id || u.assetId(vUrl)), w: a.width || 0, h: a.height || 0, thumb: a.image_url || null, poster: a.image_url || null });
      }
      if (a.image_url) {
        const up = to4k(a.image_url);
        const kind = /\.gif(?:$|\?)/i.test(up.url) ? 'gif' : 'image';
        push({ kind, url: up.url, fallbackUrl: up.fallbackUrl, assetId: String(a.id || u.assetId(up.url)), w: a.width || 0, h: a.height || 0, thumb: a.image_url });
      }
    }

    if (!out.length && o.cover?.small_square_url || o.cover_url || o.smaller_square_cover_url) {
      const raw = o.cover?.large_image_url || o.cover_url || o.smaller_square_cover_url;
      if (raw) {
        const up = to4k(raw);
        push({ kind: 'image', url: up.url, fallbackUrl: up.fallbackUrl, assetId: u.assetId(up.url), w: 0, h: 0, thumb: raw });
      }
    }
    return out;
  }

  window.SaveXCapture.register({
    platform: 'artstation',
    requestRx: /artstation\.com\/(?:projects\/[^/]+\.json|users\/[^/]+\/projects\.json|api\/v2\/)/,
    textHint: 'hash_id',

    postId(o) {
      if (!o || typeof o !== 'object') return null;
      if (!o.hash_id || typeof o.hash_id !== 'string') return null;
      if (!Array.isArray(o.assets) && !o.cover_url && !o.cover && !o.smaller_square_cover_url) return null;
      return o.hash_id;
    },

    normalize(o, u) {
      const user = o.user || {};
      const username = user.username || 'artstation';
      return {
        code: o.hash_id,
        url: o.permalink || `https://www.artstation.com/artwork/${o.hash_id}`,
        user: {
          username,
          pk: String(user.id || ''),
          fullName: user.full_name || '',
          verified: !!user.pro_member,
          pic: user.medium_avatar_url || user.small_avatar_url || '',
        },
        caption: [o.title || '', o.description ? String(o.description).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''].filter(Boolean).join('\n\n'),
        takenAt: Date.parse(o.published_at || o.created_at || '') || 0,
        likeCount: o.likes_count ?? null,
        replyCount: o.comments_count ?? null,
        repostCount: null,
        isReply: false,
        isQuote: false,
        sensitive: !!(o.adult_content || o.hide_as_adult),
        spoiler: false,
        overlayTitle: o.adult_content ? 'Mature' : '',
        altText: o.title || '',
        community: (o.tags || []).slice(0, 5).map(t => '#' + t).join(' '),
        media: mediaOf(o, u),
      };
    },
  });

  // On artwork pages (/artwork/<hash>), fetch /projects/<hash>.json once so every asset in the
  // project (including 4K plates) is captured immediately.
  const fetched = new Set();
  function checkArtwork() {
    const m = location.pathname.match(/\/artwork\/([A-Za-z0-9]+)/);
    if (!m || fetched.has(m[1])) return;
    fetched.add(m[1]);
    fetch(`/projects/${m[1]}.json`, { credentials: 'include' }).catch(() => {});
  }
  setInterval(checkArtwork, 1500);
  checkArtwork();
})();
