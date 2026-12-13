// Every platform SaveX supports, and everything the shared core needs to know about it.
// `mediaFetch` (optional): what the site's media servers need to hand over files (cookies, a Referer).
// Adding a platform = an entry here + a folder in src/platforms/<id>/ (see README.md there).

export const PLATFORMS = {
  threads: {
    id: 'threads',
    name: 'Threads',
    // Pages the content scripts run on (must match manifest.json content_scripts).
    matches: ['https://www.threads.com/*', 'https://threads.com/*', 'https://www.threads.net/*'],
    hostRx: /^https:\/\/(www\.)?threads\.(com|net)\//,
    home: 'https://www.threads.com/',
    postUrl: (username, code) => `https://www.threads.com/@${username}/post/${code}`,
    profileUrl: (username) => `https://www.threads.com/@${username}`,
    repliesUrl: (username) => `https://www.threads.com/@${username}/replies`,
    searchUrl: (query, { recent = false } = {}) =>
      `https://www.threads.com/search?q=${encodeURIComponent(query)}&serp_type=default${recent ? '&filter=recent' : ''}`,
    // Normalizes what a user typed or pasted ("@name", a profile link) to a username.
    parseUsername: (text) => String(text || '').trim().replace(/^https?:\/\/[^/]+\/@?/, '').replace(/^@/, '').split(/[/?#]/)[0],
  },
  instagram: {
    id: 'instagram',
    name: 'Instagram',
    matches: ['https://www.instagram.com/*', 'https://instagram.com/*'],
    hostRx: /^https:\/\/(www\.)?instagram\.com\//,
    home: 'https://www.instagram.com/',
    postUrl: (username, code) => `https://www.instagram.com/p/${code}/`,
    profileUrl: (username) => {
      const m = String(username || '').match(/^([^/]+)\/saved$/i);
      return m ? `https://www.instagram.com/${m[1]}/saved/all-posts/` : `https://www.instagram.com/${username}/`;
    },
    repliesUrl: null, // Instagram has no replies tab
    // Instagram's keyword search needs a login; hashtag pages are the closest public feed.
    searchUrl: (query) => `https://www.instagram.com/explore/tags/${encodeURIComponent(String(query).replace(/^#/, '').replace(/\s+/g, ''))}/`,
    parseUsername: (text) => {
      const t = String(text || '').trim().replace(/^https?:\/\/[^/]+\//, '').replace(/^@/, '');
      const m = t.match(/^([^/?#]+)\/saved(?:\/|$)/i);
      return m ? `${m[1]}/saved` : t.split(/[/?#]/)[0];
    },
  },
  facebook: {
    id: 'facebook',
    name: 'Facebook',
    matches: ['https://www.facebook.com/*', 'https://web.facebook.com/*', 'https://m.facebook.com/*'],
    hostRx: /^https:\/\/(www\.|web\.|m\.)?facebook\.com\//,
    home: 'https://www.facebook.com/',
    // Facebook's post links are kept whole (posts/pfbid…, reel/123); `code` is the end of one.
    postUrl: (username, code) => /^pfbid/.test(code) ? `https://www.facebook.com/${username}/posts/${code}` : `https://www.facebook.com/${code}`,
    // Usernames that are numbers are profile ids (profiles without a custom address).
    profileUrl: (username) => /^\d+$/.test(username) ? `https://www.facebook.com/profile.php?id=${username}` : `https://www.facebook.com/${username}`,
    repliesUrl: null,
    searchUrl: (query) => `https://www.facebook.com/search/posts?q=${encodeURIComponent(query)}`,
    parseUsername: (text) => {
      const t = String(text || '').trim();
      const id = t.match(/[?&]id=(\d+)/);
      return id ? id[1] : t.replace(/^(https?:\/\/)?([a-z0-9-]+\.)*facebook\.com\//i, '').replace(/^@/, '').split(/[/?#]/)[0];
    },
  },
  x: {
    id: 'x',
    name: 'X',
    matches: ['https://x.com/*', 'https://twitter.com/*', 'https://mobile.x.com/*', 'https://mobile.twitter.com/*'],
    hostRx: /^https:\/\/(mobile\.)?(x|twitter)\.com\//,
    home: 'https://x.com/',
    postUrl: (username, code) => `https://x.com/${username}/status/${code}`,
    profileUrl: (username) => /^i\/bookmarks$/i.test(username) ? 'https://x.com/i/bookmarks' : `https://x.com/${username}`,
    repliesUrl: (username) => /^i\/bookmarks$/i.test(username) ? null : `https://x.com/${username}/with_replies`,
    searchUrl: (query, { recent = false } = {}) => `https://x.com/search?q=${encodeURIComponent(query)}&f=${recent ? 'live' : 'top'}`,
    parseUsername: (text) => {
      const t = String(text || '').trim();
      if (/^(?:https?:\/\/)?(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/i\/bookmarks/i.test(t) || /^(?:i\/)?bookmarks$/i.test(t)) return 'i/bookmarks';
      return t.replace(/^(https?:\/\/)?([a-z0-9-]+\.)*(x|twitter)\.com\//i, '').replace(/^@/, '').split(/[/?#]/)[0];
    },
  },
  reddit: {
    id: 'reddit',
    name: 'Reddit',
    matches: ['https://www.reddit.com/*', 'https://old.reddit.com/*', 'https://new.reddit.com/*', 'https://sh.reddit.com/*'],
    hostRx: /^https:\/\/((www|old|new|sh|np|m)\.)?reddit\.com\//,
    home: 'https://www.reddit.com/',
    postUrl: (username, code) => {
      const m = String(code || '').match(/^c_([a-z0-9]+)_([a-z0-9]+)$/i);
      return m ? `https://www.reddit.com/comments/${m[1]}/_/${m[2]}/` : `https://www.reddit.com/comments/${code}/`;
    },
    profileUrl: (username) => {
      const u = String(username || '').trim();
      if (/^me:(saved|upvoted)$/i.test(u)) return `https://www.reddit.com/user/me/${u.split(':')[1].toLowerCase()}/`;
      const sub = u.match(/^r\/([A-Za-z0-9_]+)(?:\/(hot|new|top|rising))?$/i);
      if (sub) return `https://www.reddit.com/r/${sub[1]}/${sub[2] ? sub[2].toLowerCase() + '/' : ''}`;
      return `https://www.reddit.com/user/${u}/submitted/`;
    },
    repliesUrl: (username) => (/^(?:r\/|me:)/i.test(String(username || '')) ? null : `https://www.reddit.com/user/${username}/comments/`),
    searchUrl: (query, { recent = false } = {}) => `https://www.reddit.com/search/?q=${encodeURIComponent(query)}${recent ? '&sort=new' : ''}`,
    parseUsername: (text) => {
      const t = String(text || '').trim();
      const me = t.match(/^(?:https?:\/\/)?(?:[a-z0-9-]+\.)*reddit\.com\/(?:user|u)\/me\/(saved|upvoted)/i) || t.match(/^me:(saved|upvoted)$/i) || t.match(/^(saved|upvoted)$/i);
      if (me) return `me:${me[1].toLowerCase()}`;
      const sub = t.match(/^(?:https?:\/\/)?(?:[a-z0-9-]+\.)*reddit\.com\/r\/([A-Za-z0-9_]+)(?:\/(hot|new|top|rising))?/i) || t.match(/^\/?r\/([A-Za-z0-9_]+)(?:\/(hot|new|top|rising))?$/i);
      if (sub) return sub[2] ? `r/${sub[1]}/${sub[2].toLowerCase()}` : `r/${sub[1]}`;
      return t.replace(/^(https?:\/\/)?([a-z0-9-]+\.)*reddit\.com\/(user|u)\//i, '').replace(/^\/?u\//, '').replace(/^@/, '').split(/[/?#]/)[0];
    },
  },
  tiktok: {
    id: 'tiktok',
    name: 'TikTok',
    matches: ['https://www.tiktok.com/*', 'https://m.tiktok.com/*'],
    hostRx: /^https:\/\/(www\.|m\.)?tiktok\.com\//,
    home: 'https://www.tiktok.com/',
    postUrl: (username, code) => `https://www.tiktok.com/@${username}/video/${code}`,
    profileUrl: (username) => `https://www.tiktok.com/@${username}`,
    repliesUrl: null,
    searchUrl: (query) => `https://www.tiktok.com/search?q=${encodeURIComponent(query)}`,
    parseUsername: (text) => String(text || '').trim().replace(/^(https?:\/\/)?([a-z0-9-]+\.)*tiktok\.com\//i, '').replace(/^@/, '').split(/[/?#]/)[0],
    // TikTok's video servers only answer requests that carry its cookies and come "from" tiktok.com.
    mediaFetch: { cookies: true, referer: 'https://www.tiktok.com/', hosts: ['tiktok.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokv.com', 'tiktokv.us', 'ibyteimg.com'] },
  },
  bluesky: {
    id: 'bluesky',
    name: 'Bluesky',
    matches: ['https://bsky.app/*'],
    hostRx: /^https:\/\/bsky\.app\//,
    home: 'https://bsky.app/',
    postUrl: (username, code) => `https://bsky.app/profile/${username}/post/${code}`,
    profileUrl: (username) => `https://bsky.app/profile/${username}`,
    repliesUrl: null,
    searchUrl: (query) => `https://bsky.app/search?q=${encodeURIComponent(query)}`,
    parseUsername: (text) => String(text || '').trim().replace(/^(https?:\/\/)?bsky\.app\/profile\//i, '').replace(/^@/, '').split(/[/?#]/)[0],
  },
  pinterest: {
    id: 'pinterest',
    name: 'Pinterest',
    matches: ['https://www.pinterest.com/*', 'https://pinterest.com/*'],
    hostRx: /^https:\/\/(?:www\.)?pinterest\.com\//,
    home: 'https://www.pinterest.com/',
    postUrl: (_username, code) => `https://www.pinterest.com/pin/${code}/`,
    profileUrl: (username) => `https://www.pinterest.com/${username}/`,
    repliesUrl: null,
    searchUrl: (query) => `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(query)}`,
    parseUsername: (text) => {
      const t = String(text || '').trim().replace(/^(https?:\/\/)?(www\.)?pinterest\.com\//i, '').replace(/^@/, '');
      const parts = t.split(/[?#]/)[0].split('/').filter(Boolean);
      if (parts.length >= 2 && !['pins', '_saved', '_created'].includes(parts[1].toLowerCase())) return `${parts[0]}/${parts[1]}`;
      return parts[0] || '';
    },
  },
  tumblr: {
    id: 'tumblr',
    name: 'Tumblr',
    matches: ['https://www.tumblr.com/*'],
    hostRx: /^https:\/\/(?:www\.)?tumblr\.com\//,
    home: 'https://www.tumblr.com/',
    postUrl: (username, code) => `https://www.tumblr.com/${username}/${code}`,
    profileUrl: (username) => `https://www.tumblr.com/${username}`,
    repliesUrl: null,
    searchUrl: (query) => `https://www.tumblr.com/search/${encodeURIComponent(query)}`,
    parseUsername: (text) => String(text || '').trim().replace(/^(https?:\/\/)?(www\.)?tumblr\.com\/(?:blog\/(?:view\/)?)?/i, '').replace(/^@/, '').split(/[/?#]/)[0],
  },
  pixiv: {
    id: 'pixiv',
    name: 'Pixiv',
    matches: ['https://www.pixiv.net/*'],
    hostRx: /^https:\/\/www\.pixiv\.net\//,
    home: 'https://www.pixiv.net/',
    postUrl: (_username, code) => `https://www.pixiv.net/artworks/${code}`,
    profileUrl: (username) => `https://www.pixiv.net/users/${username}/artworks`,
    repliesUrl: null,
    searchUrl: (query) => `https://www.pixiv.net/tags/${encodeURIComponent(query)}/artworks`,
    parseUsername: (text) => String(text || '').trim().replace(/^(https?:\/\/)?www\.pixiv\.net\/(?:en\/)?users\//i, '').replace(/^@/, '').split(/[/?#]/)[0],
    mediaFetch: { cookies: true, referer: 'https://www.pixiv.net/', hosts: ['pixiv.net', 'pximg.net'] },
  },
  artstation: {
    id: 'artstation',
    name: 'ArtStation',
    matches: ['https://www.artstation.com/*'],
    hostRx: /^https:\/\/www\.artstation\.com\//,
    home: 'https://www.artstation.com/',
    postUrl: (_username, code) => `https://www.artstation.com/artwork/${code}`,
    profileUrl: (username) => `https://www.artstation.com/${username}`,
    repliesUrl: null,
    searchUrl: (query) => `https://www.artstation.com/search?q=${encodeURIComponent(query)}`,
    parseUsername: (text) => String(text || '').trim().replace(/^(https?:\/\/)?www\.artstation\.com\//i, '').replace(/^@/, '').split(/[/?#]/)[0],
  },
  mastodon: {
    id: 'mastodon',
    name: 'Mastodon',
    matches: ['https://mastodon.social/*', 'https://mastodon.online/*', 'https://mstdn.social/*', 'https://fosstodon.org/*', 'https://mas.to/*', 'https://hachyderm.io/*'],
    hostRx: /^https:\/\/(?:mastodon\.social|mastodon\.online|mstdn\.social|fosstodon\.org|mas\.to|hachyderm\.io)\//,
    home: 'https://mastodon.social/',
    postUrl: (username, code) => {
      const [u, host = 'mastodon.social'] = String(username || '').replace(/^@/, '').split('@');
      return `https://${host}/@${u}/${code}`;
    },
    profileUrl: (username) => {
      const [u, host = 'mastodon.social'] = String(username || '').replace(/^@/, '').split('@');
      return `https://${host}/@${u}`;
    },
    repliesUrl: (username) => {
      const [u, host = 'mastodon.social'] = String(username || '').replace(/^@/, '').split('@');
      return `https://${host}/@${u}/with_replies`;
    },
    searchUrl: (query) => `https://mastodon.social/search?q=${encodeURIComponent(query)}`,
    parseUsername: (text) => {
      const t = String(text || '').trim();
      const m = t.match(/^https?:\/\/([^/]+)\/@([^/?#]+)/i);
      if (m) return m[2].includes('@') ? m[2] : `${m[2]}@${m[1]}`;
      return t.replace(/^@/, '').split(/[/?#]/)[0];
    },
  },
};

export const DEFAULT_PLATFORM = 'threads';

// Photos and videos saved from any other site ("This page" in the panel, or right-click > Save with SaveX).
// Not in PLATFORMS: it has no content scripts, feed, search or profiles. Its posts are one per page, the
// "username" is the site (www.example.com) and `post.url` is the page.
export const WEB = {
  id: 'web',
  name: 'Web',
  matches: [],
  hostRx: /^$/,
  home: null,
  postUrl: (username) => `https://${username}/`,
  profileUrl: (username) => `https://${username}/`,
  repliesUrl: null,
  searchUrl: null,
  parseUsername: (text) => String(text || '').trim(),
  mediaFetch: { cookies: true },
};

export function platformOf(id) {
  return id === 'web' ? WEB : PLATFORMS[id] || PLATFORMS[DEFAULT_PLATFORM];
}

export function platformForUrl(url) {
  return Object.values(PLATFORMS).find(p => p.hostRx.test(String(url || ''))) || null;
}

export const ALL_MATCHES = Object.values(PLATFORMS).flatMap(p => p.matches);

// Post ids are namespaced so two platforms can never collide: "threads:3456…".
export const postKey = (platform, nativeId) => `${platform}:${nativeId}`;

// ---------------------------------------------------------------- links to single posts
// Link shapes that name a post, per platform: group 1 = username (may be empty), group 2 = code.
// Same rules as Platforms.kt in the Android app.
const FB = String.raw`^https://(?:www\.|m\.|web\.|mbasic\.)?facebook\.com/`;
const RD = String.raw`^https://(?:(?:www|old|new|np|m|sh)\.)?reddit\.com/`;
const POST_LINKS = {
  threads: {
    host: /^https:\/\/(?:www\.)?threads\.(?:com|net)(?:\/|$)/,
    posts: [/^https:\/\/(?:www\.)?threads\.(?:com|net)\/@([A-Za-z0-9._]+)\/post\/([A-Za-z0-9_-]+)/, /^https:\/\/(?:www\.)?threads\.(?:com|net)\/()(?:t|post)\/([A-Za-z0-9_-]+)/],
    url: (user, code) => user ? `https://www.threads.com/@${user}/post/${code}` : `https://www.threads.com/t/${code}`,
    login: /threads\.(?:com|net)\/login/,
  },
  instagram: {
    host: /^https:\/\/(?:www\.|m\.)?instagram\.com(?:\/|$)/,
    posts: [
      /^https:\/\/(?:www\.|m\.)?instagram\.com\/(?:([A-Za-z0-9._]+)\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/,
      /^https:\/\/(?:www\.|m\.)?instagram\.com\/stories\/([A-Za-z0-9._]+)\/(\d+)/,
    ],
    url: (user, code) => /^\d{10,}$/.test(code) && user ? `https://www.instagram.com/stories/${user}/${code}/` : `https://www.instagram.com/p/${code}/`,
    login: /instagram\.com\/(?:accounts\/login|challenge)/,
  },
  facebook: {
    host: /^https:\/\/(?:(?:www\.|m\.|web\.|mbasic\.)?facebook\.com|fb\.watch)(?:\/|$)/,
    posts: [
      new RegExp(FB + String.raw`([A-Za-z0-9.]+)/posts/(pfbid\w+|\d+)`),
      new RegExp(FB + String.raw`()(?:permalink|story)\.php\?(?:.*&)?story_fbid=(pfbid\w+|\d+)`),
      new RegExp(FB + String.raw`groups/[^/]+/(?:permalink|posts)/()(\d+)`),
      new RegExp(FB + String.raw`()reels?/(\d+)`),
      new RegExp(FB + String.raw`(?:([A-Za-z0-9.]+)/)?videos/(?:[^/?#]+/)?(\d+)`),
      new RegExp(FB + String.raw`()watch/?\?(?:.*&)?v=(\d+)`),
      new RegExp(FB + String.raw`()photo(?:\.php)?/?\?(?:.*&)?fbid=(\d+)`),
    ],
    // Facebook's links are opened as given (tidied): its post addresses don't rebuild reliably.
    url: null,
    login: /facebook\.com\/(?:login|checkpoint)/,
  },
  x: {
    host: /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com(?:\/|$)/,
    posts: [/^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d+)/, /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/i\/(?:web\/)?status\/()(\d+)/],
    url: (user, code) => user && user.toLowerCase() !== 'i' ? `https://x.com/${user}/status/${code}` : `https://x.com/i/status/${code}`,
    login: /(?:x|twitter)\.com\/i\/flow\/login/,
  },
  reddit: {
    host: /^https:\/\/(?:(?:(?:www|old|new|np|m|sh)\.)?reddit\.com|redd\.it|v\.redd\.it|media\.redd\.it)(?:\/|$)/,
    posts: [new RegExp(RD + String.raw`(?:r|u|user)/[^/]+/comments/()([a-z0-9]{4,10})`), new RegExp(RD + String.raw`comments/()([a-z0-9]{4,10})`), /^https:\/\/redd\.it\/()([a-z0-9]{4,10})\/?(?:[?#].*)?$/],
    url: (_user, code) => `https://www.reddit.com/comments/${code}/`,
    login: /reddit\.com\/(?:login|account\/login)/,
  },
  tiktok: {
    host: /^https:\/\/(?:(?:www|m|vm|vt)\.)?tiktok\.com(?:\/|$)/,
    posts: [/^https:\/\/(?:www\.|m\.)?tiktok\.com\/@([A-Za-z0-9._]{2,24})\/(?:video|photo)\/(\d{8,})/, /^https:\/\/(?:www\.|m\.)?tiktok\.com\/()(?:v|embed(?:\/v2)?)\/(\d{8,})/],
    url: (user, code) => user ? `https://www.tiktok.com/@${user}/video/${code}` : `https://www.tiktok.com/embed/v2/${code}`,
    login: /tiktok\.com\/login/,
  },
  bluesky: {
    host: /^https:\/\/bsky\.app(?:\/|$)/,
    posts: [/^https:\/\/bsky\.app\/profile\/([^/]+)\/post\/([A-Za-z0-9]+)/],
    url: (user, code) => `https://bsky.app/profile/${user}/post/${code}`,
    login: /bsky\.app\/login/,
  },
  pinterest: {
    host: /^https:\/\/(?:www\.)?pinterest\.com(?:\/|$)/,
    posts: [/^https:\/\/(?:www\.)?pinterest\.com\/pin\/()(\d{6,})/],
    url: (_user, code) => `https://www.pinterest.com/pin/${code}/`,
    login: /pinterest\.com\/login/,
  },
  tumblr: {
    host: /^https:\/\/(?:www\.)?tumblr\.com(?:\/|$)/,
    posts: [/^https:\/\/(?:www\.)?tumblr\.com\/([A-Za-z0-9-]+)\/(\d{8,})/],
    url: (user, code) => `https://www.tumblr.com/${user}/${code}`,
    login: /tumblr\.com\/login/,
  },
  pixiv: {
    host: /^https:\/\/www\.pixiv\.net(?:\/|$)/,
    posts: [/^https:\/\/www\.pixiv\.net\/(?:en\/)?artworks\/()(\d{5,})/],
    url: (_user, code) => `https://www.pixiv.net/artworks/${code}`,
    login: /accounts\.pixiv\.net\/login/,
  },
  artstation: {
    host: /^https:\/\/www\.artstation\.com(?:\/|$)/,
    posts: [/^https:\/\/www\.artstation\.com\/artwork\/()([A-Za-z0-9]+)/],
    url: (_user, code) => `https://www.artstation.com/artwork/${code}`,
    login: /artstation\.com\/users\/sign_in/,
  },
  mastodon: {
    host: /^https:\/\/(?:mastodon\.social|mastodon\.online|mstdn\.social|fosstodon\.org|mas\.to|hachyderm\.io)(?:\/|$)/,
    posts: [/^https:\/\/(?:mastodon\.social|mastodon\.online|mstdn\.social|fosstodon\.org|mas\.to|hachyderm\.io)\/@([^/]+)\/(\d{6,})/],
    url: null,
    login: /\/auth\/sign_in/,
  },
};

// Facebook address with only the parameters that say which post it is (no tracking).
function cleanFacebookUrl(url) {
  const [path, query = ''] = url.split('#')[0].split(/\?(.*)/s);
  const keep = new Set(['story_fbid', 'id', 'fbid', 'v', 'set']);
  const q = query.split('&').filter(kv => kv.includes('=') && keep.has(kv.split('=')[0]));
  return path.replace(/^https:\/\/[^/]+/, 'https://www.facebook.com') + (q.length ? '?' + q.join('&') : '');
}

/** { platform, username, code, url } if `url` is a link to one post, else null. */
export function parsePostLink(url) {
  for (const [id, L] of Object.entries(POST_LINKS)) {
    for (const rx of L.posts) {
      const m = String(url || '').match(rx);
      if (!m) continue;
      const username = m[1] || null, code = m[2];
      return { platform: id, username, code, url: L.url ? L.url(username, code) : cleanFacebookUrl(url) };
    }
  }
  return null;
}

/** True if `url` is one of the platform's login pages ("log in to see this"). */
export const isLoginWall = (platform, url) => !!POST_LINKS[platform]?.login.test(String(url || ''));

// Apps share links with or without "https://", and often inside a sentence.
function urlsIn(text) {
  return [...String(text || '').matchAll(/(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s"'<>]*)?/gi)].map(m => {
    const u = m[0].replace(/[.,)\]!?>"']+$/, '');
    return /^https:\/\//i.test(u) ? u : /^http:\/\//i.test(u) ? 'https://' + u.slice(7) : 'https://' + u;
  });
}

/**
 * The post link in some text: a post link if there is one; otherwise another link on a supported
 * site that isn't just a profile or home page (e.g. a share link), which gets followed to the post.
 * -> { platform, username, code (null for share links), url } or null.
 */
export function findPostLink(text) {
  const urls = urlsIn(text);
  for (const u of urls) { const p = parsePostLink(u); if (p) return p; }
  for (const u of urls) {
    for (const [id, L] of Object.entries(POST_LINKS)) {
      if (!L.host.test(u)) continue;
      const path = u.split(/[?#]/)[0].replace(/^https:\/\/[^/]+/, '').replace(/\/+$/, '');
      const segs = path.split('/').filter(Boolean);
      // fb.watch/abc, vm.tiktok.com/abc, reddit.com/r/x/s/abc, facebook.com/share/r/abc …
      const share = /^https:\/\/(?:fb\.watch|vm\.tiktok|vt\.tiktok|v\.redd\.it)/i.test(u) || segs.includes('share') || segs.includes('s');
      if (share && segs.length >= 1) return { platform: id, username: null, code: null, url: u };
    }
  }
  return null;
}
