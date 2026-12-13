// Pinterest adapter, page side (MAIN world). Runs after src/capture/core.js.
//
// Captures Pinterest's Pin / Board / Feed JSON API responses (/resource/*) and embedded JSON state,
// upgrading i.pinimg.com thumbnails to /originals/ while keeping the served size as fallbackUrl.
(() => {
  const PINIMG = /^https:\/\/i\.pinimg\.com\//i;
  const toOrig = (url) => {
    if (!url || !PINIMG.test(url)) return { url, fallbackUrl: null };
    const orig = url.replace(/\/\d+x(?:_\w+)?\//, '/originals/');
    return orig !== url ? { url: orig, fallbackUrl: url } : { url, fallbackUrl: null };
  };

  function bestVideo(vObj) {
    const list = vObj?.video_list;
    if (!list || typeof list !== 'object') return null;
    const mp4s = Object.values(list)
      .filter(v => v?.url && /\.mp4(?:$|\?)/i.test(v.url))
      .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0));
    if (mp4s.length) return { kind: 'video', url: mp4s[0].url, w: mp4s[0].width || 0, h: mp4s[0].height || 0, poster: mp4s[0].thumbnail || null };
    const hls = Object.values(list).find(v => v?.url && /\.m3u8(?:$|\?)/i.test(v.url));
    if (hls) return { kind: 'video', url: hls.url, stream: 'hls', w: hls.width || 0, h: hls.height || 0, poster: hls.thumbnail || null };
    return null;
  }

  function mediaOf(o, u) {
    const out = [];
    const seen = new Set();
    const push = (m) => {
      if (!m?.url || seen.has(m.url)) return;
      seen.add(m.url);
      out.push(m);
    };

    const vid = bestVideo(o.videos) || bestVideo(o.story_pin_data?.pages?.[0]?.blocks?.[0]?.video);
    if (vid) {
      push({ ...vid, assetId: u.assetId(vid.url), thumb: vid.poster || o.images?.['474x']?.url || o.images?.orig?.url || null });
    }

    // Idea / Carousel pins (multiple pages/slides)
    const pages = o.story_pin_data?.pages || o.carousel_data?.carousel_slots || [];
    for (const pg of pages) {
      const pv = bestVideo(pg.blocks?.[0]?.video);
      if (pv) { push({ ...pv, assetId: u.assetId(pv.url), thumb: pv.poster || null }); continue; }
      const imgs = pg.image?.images || pg.images;
      const orig = imgs?.originals || imgs?.orig || imgs?.['1200x'] || imgs?.['736x'] || imgs?.['474x'];
      if (orig?.url) {
        const up = toOrig(orig.url);
        push({ kind: 'image', url: up.url, fallbackUrl: up.fallbackUrl, assetId: u.assetId(up.url), w: orig.width || 0, h: orig.height || 0, thumb: imgs?.['474x']?.url || orig.url });
      }
    }

    if (!out.length && o.images && typeof o.images === 'object') {
      const pick = o.images.orig || o.images.originals || o.images['1200x'] || o.images['736x'] || o.images['564x'] || o.images['474x'] || Object.values(o.images).find(x => x?.url);
      if (pick?.url) {
        const up = toOrig(pick.url);
        const kind = /\.gif(?:$|\?)/i.test(up.url) ? 'gif' : 'image';
        push({ kind, url: up.url, fallbackUrl: up.fallbackUrl, assetId: u.assetId(up.url), w: pick.width || 0, h: pick.height || 0, thumb: o.images['474x']?.url || pick.url });
      }
    }
    return out;
  }

  window.SaveXCapture.register({
    platform: 'pinterest',
    requestRx: /pinterest\.[^/]+\/(?:resource\/|graphql)/,
    textHint: 'pinimg.com',

    postId(o) {
      if (!o || typeof o !== 'object') return null;
      if (o.type && o.type !== 'pin' && o.type !== 'story') return null;
      if (!o.id || !/^\d{6,}$/.test(String(o.id))) return null;
      if (!o.images && !o.videos && !o.story_pin_data && !o.carousel_data) return null;
      return String(o.id);
    },

    normalize(o, u) {
      const id = String(o.id);
      const pinner = o.pinner || o.native_creator || o.origin_pinner || {};
      const username = pinner.username || pinner.full_name || 'pinterest';
      const title = o.grid_title || o.title || '';
      const desc = o.description || o.closeup_unified_description || '';
      const caption = [title, desc && desc !== title ? desc : ''].filter(Boolean).join('\n\n');
      return {
        code: id,
        url: `https://www.pinterest.com/pin/${id}/`,
        user: {
          username,
          pk: String(pinner.id || ''),
          fullName: pinner.full_name || '',
          verified: !!pinner.verified_identity?.verified,
          pic: pinner.image_medium_url || pinner.image_small_url || '',
        },
        caption,
        takenAt: Date.parse(o.created_at || '') || 0,
        likeCount: o.aggregated_pin_data?.aggregated_stats?.saves ?? o.repin_count ?? null,
        replyCount: o.comment_count ?? null,
        repostCount: o.repin_count ?? null,
        isReply: false,
        isQuote: false,
        sensitive: !!o.is_unsafe_for_work,
        spoiler: false,
        overlayTitle: '',
        altText: o.auto_alt_text || o.alt_text || '',
        community: o.board?.name || '',
        media: mediaOf(o, u),
      };
    },
  });
})();
