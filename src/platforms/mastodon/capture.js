// Mastodon / Fediverse adapter, page side (MAIN world). Runs after src/capture/core.js.
//
// Captures standard Mastodon REST API responses (/api/v1/timelines/*, /api/v1/accounts/*/statuses,
// /api/v1/statuses/*, /api/v2/search) with full-res images, GIFV, videos, audio, and alt text.
(() => {
  const stripHtml = (html) => String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .trim();

  function mediaOf(o, u) {
    const out = [];
    for (const a of o.media_attachments || []) {
      const url = a.url || a.remote_url;
      if (!url || !/^https?:\/\//i.test(url)) continue;
      const t = String(a.type || '').toLowerCase();
      const kind = t === 'gifv' ? 'gif' : t === 'video' ? 'video' : t === 'audio' ? 'audio' : 'image';
      const orig = a.meta?.original || {};
      out.push({
        kind,
        url,
        fallbackUrl: a.remote_url && a.remote_url !== url ? a.remote_url : null,
        assetId: String(a.id || u.assetId(url)),
        w: orig.width || 0,
        h: orig.height || 0,
        thumb: a.preview_url || (kind === 'image' ? url : null),
        poster: kind === 'video' || kind === 'gif' ? (a.preview_url || null) : null,
      });
    }
    return out;
  }

  window.SaveXCapture.register({
    platform: 'mastodon',
    requestRx: /\/api\/v[12]\/(?:timelines|accounts|statuses|search|bookmarks|favourites)/,
    textHint: 'media_attachments',

    postId(o) {
      if (!o || typeof o !== 'object') return null;
      const s = o.reblog && o.reblog.id ? o.reblog : o;
      if (!s.id || !s.account?.acct || !Array.isArray(s.media_attachments)) return null;
      return String(s.id);
    },

    normalize(o, u) {
      const s = o.reblog && o.reblog.id ? o.reblog : o;
      const acct = s.account.acct.includes('@') ? s.account.acct : `${s.account.acct}@${location.hostname}`;
      const caption = [s.spoiler_text ? `[CW: ${s.spoiler_text}]` : '', stripHtml(s.content)].filter(Boolean).join('\n\n');
      return {
        code: String(s.id),
        keys: [s.uri, s.url].filter(Boolean),
        url: s.url || `https://${location.hostname}/@${s.account.username}/${s.id}`,
        user: {
          username: acct,
          pk: String(s.account.id || ''),
          fullName: s.account.display_name || '',
          verified: false,
          pic: s.account.avatar_static || s.account.avatar || '',
        },
        caption,
        takenAt: Date.parse(s.created_at || '') || 0,
        likeCount: s.favourites_count ?? null,
        replyCount: s.replies_count ?? null,
        repostCount: s.reblogs_count ?? null,
        isReply: !!s.in_reply_to_id,
        isQuote: false,
        sensitive: !!s.sensitive,
        spoiler: !!s.spoiler_text,
        overlayTitle: s.spoiler_text || (s.sensitive ? 'Sensitive' : ''),
        altText: (s.media_attachments || []).map(a => a.description).filter(Boolean).join(' · '),
        media: mediaOf(s, u),
      };
    },
  });
})();
