// Threads adapter, page side (MAIN world). Recognizes Threads post objects in the data the
// page loads and converts them to SaveX's common post format. Runs after src/capture/core.js.
// Also used unchanged by the Android app's WebView.
(() => {
  const SENSITIVE_RX = /sensitive|graphic|violent|nudity|adult|mature/i;

  // Photos, videos and GIFs attached to one post (not counting a post it quotes).
  function ownMedia(p, u) {
    let media = [];
    if (Array.isArray(p.carousel_media) && p.carousel_media.length) {
      for (const child of p.carousel_media) media.push(...u.metaMedia(child));
    } else {
      media = u.metaMedia(p);
    }
    if (!media.length && p.giphy_media_info) {
      const g = u.findUrl(p.giphy_media_info, /\.(gif|webp|mp4)(\?|$)/i);
      if (g) media.push({ kind: 'gif', url: g, assetId: u.assetId(g), w: 0, h: 0, thumb: g });
    }
    const audioSrc = p.audio?.audio_src || p.text_post_app_info?.audio?.audio_src;
    if (typeof audioSrc === 'string' && /^https:\/\//.test(audioSrc)) {
      media.push({ kind: 'audio', url: audioSrc, assetId: u.assetId(audioSrc), w: 0, h: 0, thumb: p.user?.profile_pic_url || null });
    }
    return media;
  }

  window.SaveXCapture.register({
    platform: 'threads',
    requestRx: /\/(graphql|api)\//,
    textHint: 'taken_at',

    postId: (o) => (o.code && o.taken_at && o.user?.username && (o.pk || o.id)) ? String(o.pk || o.id) : null,

    normalize(p, u) {
      const tpai = p.text_post_app_info || {};
      const share = tpai.share_info || {};
      // A quoted post arrives inside the quoting post (without taken_at, so it isn't a post of its own).
      const quoted = share.quoted_attachment_post || share.quoted_post || null;
      let media = ownMedia(p, u);
      // A text post quoting a video/photo post: sharing it means "save that video".
      if (!media.length && quoted) media = ownMedia(quoted, u);
      // A text post linking an Instagram reel/post: Threads embeds that media inline.
      if (!media.length && tpai.linked_inline_media) media = ownMedia(tpai.linked_inline_media, u);

      const overlay = p.media_overlay_info;
      const sensitive = !!overlay && (SENSITIVE_RX.test(JSON.stringify(overlay)) || !!overlay.overlay_type || !!overlay.title);
      const username = p.user?.username || '';
      return {
        code: p.code,
        url: `https://www.threads.com/@${username}/post/${p.code}`,
        user: {
          username,
          pk: String(p.user?.pk || p.user?.id || ''),
          fullName: p.user?.full_name || '',
          verified: !!p.user?.is_verified,
          pic: p.user?.profile_pic_url || '',
        },
        caption: p.caption?.text || '',
        takenAt: (p.taken_at || 0) * 1000,
        likeCount: p.like_count ?? null,
        replyCount: tpai.direct_reply_count ?? null,
        repostCount: tpai.repost_count ?? null,
        isReply: !!tpai.is_reply,
        isQuote: !!quoted,
        sensitive,
        spoiler: !!tpai.is_spoiler_media,
        overlayTitle: overlay?.title || overlay?.description || '',
        altText: p.accessibility_caption || '',
        media,
      };
    },
  });
})();
