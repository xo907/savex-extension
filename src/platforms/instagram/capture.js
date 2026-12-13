// Instagram adapter, page side (MAIN world). Recognizes Instagram post objects in the data the
// page loads and converts them to SaveX's common post format. Runs after src/capture/core.js.
// Also used unchanged by the Android app's WebView.
(() => {
  const SENSITIVE_RX = /sensitive|graphic|violent|nudity|adult|mature/i;

  // Logged-out pages prefix ids ("POLARIS_123"); feed items can be "123_456" (media_owner).
  const cleanId = (o) => String(o.pk || o.id || '').replace(/^POLARIS_/, '').split('_')[0];

  window.SaveXCapture.register({
    platform: 'instagram',
    requestRx: /\/(graphql|api\/v1)\//,
    textHint: 'taken_at',

    postId: (o) => (o.code && o.taken_at && o.user?.username && (o.pk || o.id)) ? cleanId(o) || null : null,

    normalize(p, u) {
      let media = [];
      if (Array.isArray(p.carousel_media) && p.carousel_media.length) {
        for (const child of p.carousel_media) media.push(...u.metaMedia(child));
      } else {
        media = u.metaMedia(p);
      }
      const friction = p.sensitivity_friction_info || p.media_overlay_info;
      const sensitive = !!friction && (SENSITIVE_RX.test(JSON.stringify(friction)) || !!friction.overlay_type || !!friction.title);
      const username = p.user?.username || '';
      const isReel = p.product_type === 'clips';
      return {
        code: p.code,
        url: `https://www.instagram.com/${isReel ? 'reel' : 'p'}/${p.code}/`,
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
        replyCount: p.comment_count ?? null,
        repostCount: null,
        isReply: false,
        isQuote: false,
        sensitive,
        spoiler: false,
        overlayTitle: friction?.title || friction?.description || '',
        altText: p.accessibility_caption || '',
        media,
      };
    },
  });
})();
