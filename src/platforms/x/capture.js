// X (Twitter) adapter, page side (MAIN world). Runs after src/capture/core.js; also used unchanged by
// the Android app's WebView.
//
// Logged in, X loads posts as GraphQL data ("Tweet" objects), read here like every other site.
// Logged out, X sends finished HTML with no data behind it, so posts are read from the page itself:
// photos only (videos there are just pictures until you log in). Logged in, a post whose media never
// came through in the data is looked up in the web app's own store, then read off the page.
(() => {
  const RESERVED = new Set(['home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings', 'compose', 'login',
    'signup', 'logout', 'tos', 'privacy', 'jobs', 'hashtag', 'intent', 'share', 'download', 'premium', 'verified']);

  // pbs.twimg.com/media/ID.jpg (or ?format=jpg&name=small) -> the original-size address.
  function original(url) {
    try {
      const u = new URL(url);
      if (u.hostname !== 'pbs.twimg.com' || !u.pathname.startsWith('/media/')) return url;
      const m = u.pathname.match(/^\/media\/([^.]+)(?:\.(\w+))?$/);
      if (!m) return url;
      const fmt = m[2] || u.searchParams.get('format') || 'jpg';
      return `https://pbs.twimg.com/media/${m[1]}?format=${fmt === 'webp' ? 'jpg' : fmt}&name=orig`;
    } catch { return url; }
  }
  const sized = (url, name) => original(url).replace(/name=orig$/, `name=${name}`);

  function mediaOf(legacy) {
    const list = legacy?.extended_entities?.media || legacy?.entities?.media || [];
    return list.map((m) => {
      const w = m.original_info?.width || 0, h = m.original_info?.height || 0;
      if (m.type === 'video' || m.type === 'animated_gif') {
        const mp4 = (m.video_info?.variants || []).filter(v => v.content_type === 'video/mp4' && v.url)
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
        if (!mp4) return null;
        return {
          kind: m.type === 'animated_gif' ? 'gif' : 'video', url: mp4.url, assetId: m.media_key || m.id_str,
          w, h, thumb: m.media_url_https ? sized(m.media_url_https, 'small') : null, poster: m.media_url_https || null,
        };
      }
      if (!m.media_url_https) return null;
      return { kind: 'image', url: original(m.media_url_https), assetId: m.media_key || m.id_str, w, h, thumb: sized(m.media_url_https, 'small') };
    }).filter(Boolean);
  }

  const fromData = new Set(); // posts whose media came in X's data: complete, never replaced by the page reading

  const cap = window.SaveXCapture.register({
    platform: 'x',
    requestRx: /\/graphql\//,
    textHint: 'rest_id',

    // A Tweet; a repost is skipped (the original inside it is captured as its own post).
    postId(o) {
      const t = o.__typename === 'TweetWithVisibilityResults' ? o.tweet : o;
      // Some responses leave out __typename: then a rest_id with a tweet's legacy part will do
      // (text and date; a user's legacy part has a date but no full_text).
      if (!t || (t.__typename && t.__typename !== 'Tweet') || !t.rest_id || !t.legacy?.created_at || t.legacy.full_text == null) return null;
      if (t.legacy.retweeted_status_result) return null;
      return t.rest_id;
    },

    normalize(o) {
      const t = o.__typename === 'TweetWithVisibilityResults' ? o.tweet : o;
      const L = t.legacy;
      const u = t.core?.user_results?.result || {};
      const username = u.core?.screen_name || u.legacy?.screen_name || '';
      if (!username) return null;
      const media = mediaOf(L);
      if (media.length) fromData.add(t.rest_id);
      const text = t.note_tweet?.note_tweet_results?.result?.text || L.full_text || '';
      return {
        code: t.rest_id,
        url: `https://x.com/${username}/status/${t.rest_id}`,
        user: {
          username,
          pk: String(u.rest_id || L.user_id_str || ''),
          fullName: u.core?.name || u.legacy?.name || '',
          verified: !!(u.is_blue_verified || u.legacy?.verified),
          pic: u.avatar?.image_url || u.legacy?.profile_image_url_https || '',
        },
        caption: text.replace(/\s*https:\/\/t\.co\/\w+$/, ''), // X appends a link to the media
        takenAt: Date.parse(L.created_at) || 0,
        likeCount: L.favorite_count ?? null,
        replyCount: L.reply_count ?? null,
        repostCount: L.retweet_count ?? null,
        isReply: !!L.in_reply_to_status_id_str,
        isQuote: !!L.is_quote_status,
        sensitive: !!L.possibly_sensitive,
        spoiler: false,
        altText: (L.extended_entities?.media || []).map(m => m.ext_alt_text).filter(Boolean).join(' · '),
        media,
      };
    },
  });

  // ---------- logged out: read posts from the page ----------
  const STATUS_RX = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/;

  function readArticle(a) {
    let user = null, id = null;
    for (const link of a.querySelectorAll('a[href*="/status/"]')) {
      const m = (link.getAttribute('href') || '').match(STATUS_RX);
      if (m && !RESERVED.has(m[1].toLowerCase())) { user = m[1]; id = m[2]; break; }
    }
    if (!id) return null;
    const imgs = [...a.querySelectorAll('img')].filter(i => /^https:\/\/pbs\.twimg\.com\/media\//.test(i.currentSrc || i.src)
      && !i.closest('div[role="link"]')); // not a quoted post's photos
    if (!imgs.length) return null;
    // The time: the post's <time> (logged in), or a small inline script X uses to format "5m ago".
    let takenAt = Date.parse(a.querySelector('a[href*="/status/"] time')?.getAttribute('datetime') || '') || 0;
    for (const s of takenAt ? [] : a.querySelectorAll('script')) {
      const m = s.textContent.match(/"timestamp":(\d{12,})/);
      if (m) { takenAt = Number(m[1]); break; }
    }
    // The post text: X marks it when logged in; otherwise the longest block made only of text
    // spans and links.
    let caption = a.querySelector('[data-testid="tweetText"]')?.textContent.trim() || '';
    for (const d of caption ? [] : a.querySelectorAll('div')) {
      if (!d.children.length || [...d.children].some(c => c.tagName !== 'SPAN' && c.tagName !== 'A')) continue;
      const t = d.textContent.trim();
      if (t.length > caption.length) caption = t;
    }
    return {
      id,
      post: {
        code: id, url: `https://x.com/${user}/status/${id}`,
        user: { username: user, pk: '', fullName: '', verified: false, pic: '' },
        caption, takenAt, likeCount: null, replyCount: null, repostCount: null,
        isReply: false, isQuote: false, sensitive: false, spoiler: false,
        altText: imgs.map(i => i.alt).filter(Boolean).join(' · '),
        media: imgs.map((i) => {
          const url = original(i.currentSrc || i.src);
          const m = url.match(/\/media\/([^?]+)/);
          return {
            kind: 'image', url, assetId: m ? m[1] : null,
            w: Number(i.getAttribute('width')) || i.naturalWidth || 0, h: Number(i.getAttribute('height')) || i.naturalHeight || 0,
            thumb: sized(url, 'small'),
          };
        }),
      },
    };
  }

  // ---------- logged in, a post whose media never came through ----------
  // X's web app keeps every post it shows in its own store (Redux, reached through React's
  // internals on the page), in the older API shape: photos and videos alike.
  let store = null;
  function findStore(el) {
    if (store) return store;
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    for (let f = key && el[key], i = 0; f && i < 400; f = f.return, i++) {
      const s = f.memoizedProps?.store;
      if (s?.getState && s.getState()?.entities?.tweets) return (store = s);
    }
    return null;
  }
  function fromStore(a, id) {
    let st;
    try { st = findStore(a)?.getState(); } catch { return null; }
    const t = st?.entities?.tweets?.entities?.[id];
    if (!t) return null;
    const media = mediaOf(t);
    if (!media.length) return null;
    const u = (typeof t.user === 'object' ? t.user : st.entities.users?.entities?.[t.user]) || {};
    const username = u.screen_name || ((a.querySelector(`a[href*="/status/${id}"]`)?.getAttribute('href') || '').match(STATUS_RX) || [])[1] || '';
    if (!username) return null;
    const text = t.note_tweet?.text || t.full_text || '';
    return {
      code: id,
      url: `https://x.com/${username}/status/${id}`,
      user: { username, pk: String(u.id_str || t.user_id_str || ''), fullName: u.name || '', verified: !!(u.is_blue_verified || u.verified), pic: u.profile_image_url_https || '' },
      caption: text.replace(/\s*https:\/\/t\.co\/\w+$/, ''),
      takenAt: Date.parse(t.created_at) || 0,
      likeCount: t.favorite_count ?? null, replyCount: t.reply_count ?? null, repostCount: t.retweet_count ?? null,
      isReply: !!t.in_reply_to_status_id_str, isQuote: !!t.is_quote_status,
      sensitive: !!t.possibly_sensitive, spoiler: false,
      altText: (t.extended_entities?.media || []).map(m => m.ext_alt_text).filter(Boolean).join(' · '),
      media,
    };
  }
  const articleId = (a) => {
    const t = a.querySelector('a[href*="/status/"] time')?.closest('a');
    const m = (t?.getAttribute('href') || location.pathname).match(STATUS_RX);
    return m && !RESERVED.has(m[1].toLowerCase()) ? m[2] : null;
  };

  // Each post is looked at again only when what it shows changes. The store comes first (it
  // has videos); reading photos off the page is the last resort, and the logged-out way.
  const lastRead = new WeakMap(); // article → which post and photos it showed when last read
  let timer = null;
  function scanPage() {
    timer = null;
    for (const a of document.querySelectorAll('article')) {
      if (a.parentElement?.closest('article')) continue; // a quoted post inside a post
      const sig = [...a.querySelectorAll('a[href*="/status/"] time, img[src*="pbs.twimg.com/"], video')]
        .map(e => e.tagName === 'TIME' ? e.closest('a').getAttribute('href') : e.getAttribute('src') || e.getAttribute('poster') || '').join('|');
      if (lastRead.get(a) === sig) continue;
      const id = articleId(a);
      if (id && fromData.has(id)) { lastRead.set(a, sig); continue; }
      const post = id && fromStore(a, id);
      if (post) { fromData.add(id); cap.send(id, post, 'store'); lastRead.set(a, sig); continue; }
      const r = readArticle(a);
      if (r && !fromData.has(r.id)) cap.send(r.id, r.post);
      // Nothing yet: the store may fill in a moment, so leave this post to be looked at again.
      if (r || !id) lastRead.set(a, sig);
    }
  }
  const later = () => { if (!timer) timer = setTimeout(scanPage, 400); };
  new MutationObserver(later).observe(document, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', later);
})();
