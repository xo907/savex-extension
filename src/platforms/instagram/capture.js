// Instagram adapter, page side (MAIN world). Recognizes Instagram posts, reels, stories, and
// highlights in the data the page loads and converts them to SaveX's common post format.
// Runs after src/capture/core.js. Also used unchanged by the Android app's WebView.
(() => {
  const SENSITIVE_RX = /sensitive|graphic|violent|nudity|adult|mature/i;

  // Logged-out pages prefix ids ("POLARIS_123"); feed items can be "123_456" (media_owner).
  const cleanId = (o) => String(o.pk || o.id || '').replace(/^POLARIS_/, '').split('_')[0];

  function normalizeItem(p, u, { fallbackUser = null, isStory = false, highlightTitle = '' } = {}) {
    let media = [];
    if (Array.isArray(p.carousel_media) && p.carousel_media.length) {
      for (const child of p.carousel_media) media.push(...u.metaMedia(child));
    } else {
      media = u.metaMedia(p);
    }
    const userObj = p.user?.username ? p.user : fallbackUser;
    const username = userObj?.username || '';
    if (!username) return null;
    const pk = cleanId(p);
    if (!pk) return null;
    const friction = p.sensitivity_friction_info || p.media_overlay_info;
    const sensitive = !!friction && (SENSITIVE_RX.test(JSON.stringify(friction)) || !!friction.overlay_type || !!friction.title);
    const story = isStory || p.product_type === 'story' || (!!p.expiring_at && !p.code);
    const isReel = !story && p.product_type === 'clips';
    const code = (!story && p.code) ? p.code : pk;
    const keys = [];
    if (story) {
      if (p.code && p.code !== code) keys.push(p.code);
      for (const m of media) {
        if (m.assetId) keys.push('ig:' + m.assetId);
        if (m.thumb) { const ta = u.assetId(m.thumb); if (ta) keys.push('ig:' + ta); }
      }
    }
    return [pk, {
      code,
      keys: keys.length ? [...new Set(keys)] : undefined,
      url: story
        ? `https://www.instagram.com/stories/${username}/${pk}/`
        : `https://www.instagram.com/${isReel ? 'reel' : 'p'}/${code}/`,
      user: {
        username,
        pk: String(userObj?.pk || userObj?.id || ''),
        fullName: userObj?.full_name || '',
        verified: !!userObj?.is_verified,
        pic: userObj?.profile_pic_url || '',
      },
      caption: p.caption?.text || (story && highlightTitle ? highlightTitle : ''),
      takenAt: (p.taken_at || 0) * 1000,
      likeCount: p.like_count ?? null,
      replyCount: p.comment_count ?? null,
      repostCount: null,
      isReply: false,
      isQuote: false,
      isStory: story,
      sensitive,
      spoiler: false,
      overlayTitle: friction?.title || friction?.description || '',
      altText: p.accessibility_caption || '',
      media,
    }];
  }

  window.SaveXCapture.register({
    platform: 'instagram',
    requestRx: /\/(graphql|api\/v1)\//,
    textHint: 'taken_at',

    scan(doc, send, u) {
      const stack = [[doc, null, '']];
      while (stack.length) {
        const [o, reelUser, hlTitle] = stack.pop();
        if (!o || typeof o !== 'object') continue;
        if (Array.isArray(o)) {
          for (let i = o.length - 1; i >= 0; i--) stack.push([o[i], reelUser, hlTitle]);
          continue;
        }
        // Story / Highlight reel container: carries user & title for its child items[].
        if (Array.isArray(o.items) && o.items.length && (o.user?.username || o.reel_type || String(o.id || '').startsWith('highlight:'))) {
          const rUser = o.user?.username ? o.user : reelUser;
          const title = typeof o.title === 'string' ? o.title : hlTitle;
          for (const item of o.items) {
            if (!item || typeof item !== 'object' || !item.taken_at || !(item.pk || item.id)) continue;
            const built = normalizeItem(item, u, { fallbackUser: rUser, isStory: true, highlightTitle: title });
            if (built) send(built[0], built[1]);
          }
          continue;
        }
        // Regular post / reel (has code) or standalone Story item (has expiring_at / media versions).
        const isRegular = !!(o.code && o.taken_at && o.user?.username && (o.pk || o.id));
        const isStoryItem = !isRegular && !!(o.taken_at && (o.pk || o.id) && (o.expiring_at || o.product_type === 'story')
          && (o.user?.username || reelUser?.username) && (o.image_versions2 || o.video_versions || o.video_dash_manifest));
        if (isRegular || isStoryItem) {
          const built = normalizeItem(o, u, { fallbackUser: reelUser, isStory: isStoryItem, highlightTitle: hlTitle });
          if (built) send(built[0], built[1]);
          continue;
        }
        for (const k in o) {
          const v = o[k];
          if (v && typeof v === 'object') stack.push([v, reelUser, hlTitle]);
        }
      }
    },
  });
})();
