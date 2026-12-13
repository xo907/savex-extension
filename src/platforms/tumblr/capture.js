// Tumblr adapter, page side (MAIN world). Runs after src/capture/core.js.
//
// Captures Tumblr API v2 / NPF (Neue Post Format) JSON responses (/api/v2/...) and embedded initial
// state, extracting highest-resolution photosets, GIFs, videos, and audio tracks.
(() => {
  const bestImg = (mediaArr) => {
    if (!Array.isArray(mediaArr) || !mediaArr.length) return null;
    return [...mediaArr]
      .filter(m => m?.url && /^https?:\/\//i.test(m.url))
      .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0))[0] || null;
  };

  function blocksMedia(blocks, u) {
    const out = [];
    const seen = new Set();
    const push = (m) => {
      if (!m?.url || seen.has(m.url)) return;
      seen.add(m.url);
      out.push(m);
    };
    for (const b of blocks || []) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'image') {
        const best = bestImg(b.media);
        if (best) {
          const kind = best.type === 'image/gif' || /\.gif(?:$|\?)/i.test(best.url) ? 'gif' : 'image';
          push({ kind, url: best.url, assetId: u.assetId(best.url), w: best.width || 0, h: best.height || 0, thumb: b.media?.[b.media.length - 1]?.url || best.url });
        }
      } else if (b.type === 'video') {
        const vUrl = b.media?.url || b.url;
        if (vUrl && /\.(mp4|mov|webm)(?:$|\?)/i.test(vUrl)) {
          const poster = bestImg(b.poster)?.url || null;
          push({ kind: 'video', url: vUrl, assetId: u.assetId(vUrl), w: b.media?.width || 0, h: b.media?.height || 0, thumb: poster, poster });
        }
      } else if (b.type === 'audio') {
        const aUrl = b.media?.url || b.url;
        if (aUrl && /\.(mp3|m4a|ogg|wav)(?:$|\?)/i.test(aUrl)) {
          const poster = bestImg(b.poster)?.url || null;
          push({ kind: 'audio', url: aUrl, assetId: u.assetId(aUrl), w: 0, h: 0, thumb: poster });
        }
      }
    }
    return out;
  }

  function mediaOf(o, u) {
    const blocks = [...(o.content || []), ...(o.trail || []).flatMap(t => t?.content || [])];
    const npf = blocksMedia(blocks, u);
    if (npf.length) return npf;
    // Legacy Tumblr post format fallback (photos[], video_url)
    const out = [];
    for (const ph of o.photos || []) {
      const url = ph.original_size?.url;
      if (url) out.push({ kind: /\.gif(?:$|\?)/i.test(url) ? 'gif' : 'image', url, assetId: u.assetId(url), w: ph.original_size?.width || 0, h: ph.original_size?.height || 0, thumb: ph.alt_sizes?.[0]?.url || url });
    }
    if (o.video_url) {
      out.push({ kind: 'video', url: o.video_url, assetId: u.assetId(o.video_url), w: 0, h: 0, thumb: o.thumbnail_url || null, poster: o.thumbnail_url || null });
    }
    return out;
  }

  function textOf(o) {
    const texts = [];
    for (const b of o.content || []) if (b?.type === 'text' && b.text) texts.push(b.text);
    if (!texts.length && o.summary) texts.push(o.summary);
    return texts.join('\n\n');
  }

  window.SaveXCapture.register({
    platform: 'tumblr',
    requestRx: /tumblr\.com\/api\/v2\//,
    textHint: 'media.tumblr.com',

    postId(o) {
      if (!o || typeof o !== 'object') return null;
      if (o.objectType && o.objectType !== 'post') return null;
      const id = o.idString || (typeof o.id === 'string' && /^\d{8,}$/.test(o.id) ? o.id : null);
      if (!id || (!o.blogName && !o.blog?.name)) return null;
      if (!Array.isArray(o.content) && !Array.isArray(o.photos) && !o.video_url && !Array.isArray(o.trail)) return null;
      return `${o.blogName || o.blog.name}_${id}`;
    },

    normalize(o, u) {
      const id = String(o.idString || o.id);
      const blog = o.blogName || o.blog?.name || 'tumblr';
      const avatar = bestImg(o.blog?.avatar)?.url || '';
      const sensitive = !!(o.isNsfw || o.shouldOpenInLegacy || o.communityLabels?.categories?.some(c => /nsfw|adult|sexual/i.test(String(c))));
      return {
        code: id,
        keys: [`${blog}/${id}`, id],
        url: o.postUrl || `https://www.tumblr.com/${blog}/${id}`,
        user: {
          username: blog,
          pk: o.blog?.uuid || '',
          fullName: o.blog?.title || '',
          verified: false,
          pic: avatar,
        },
        caption: textOf(o),
        takenAt: o.timestamp ? o.timestamp * 1000 : Date.parse(o.date || '') || 0,
        likeCount: o.noteCount ?? null,
        replyCount: null,
        repostCount: null,
        isReply: false,
        isQuote: !!(o.trail?.length),
        sensitive,
        spoiler: false,
        overlayTitle: sensitive ? 'NSFW' : '',
        altText: (o.content || []).filter(b => b?.type === 'image' && b.altText).map(b => b.altText).join(' · '),
        community: (o.tags || []).slice(0, 5).map(t => '#' + t).join(' '),
        media: mediaOf(o, u),
      };
    },
  });
})();
