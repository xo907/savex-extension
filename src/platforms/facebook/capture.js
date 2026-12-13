// Facebook adapter, page side (MAIN world). Runs after src/capture/core.js; also used unchanged by
// the Android app's WebView.
//
// Facebook doesn't send a post as one object: its parts (author, text, time, photos, videos) arrive
// as separate fragments, often in different documents. Every fragment of a post carries the post's
// id ("S:_I<owner>:<post id>" in base64), so this adapter files each fragment under its post and
// sends the post again whenever a later fragment adds something.
(() => {
  const posts = new Map();  // post key -> { owner, actor, time, text, url, media: [media id] }
  const media = new Map();  // photo/video id -> { kind, url, w, h, thumb }
  const people = new Map(); // profile id -> { name, slug, pic }

  // First path segments that are Facebook pages, not profile names.
  const RESERVED = new Set(['photo', 'photo.php', 'photos', 'reel', 'reels', 'watch', 'videos', 'video', 'groups', 'permalink.php',
    'story.php', 'profile.php', 'people', 'share', 'events', 'marketplace', 'gaming', 'hashtag', 'pages', 'login', 'help',
    'policies', 'privacy', 'ads', 'business', 'settings', 'notifications', 'messages', 'friends', 'bookmarks', 'saved',
    'stories', 'search', 'home.php', 'l.php', 'plugins', 'dialog', 'sharer', 'sharer.php', 'media', 'ajax', 'api', 'tr']);

  // The post (or photo/video) a link points at. Must match keyOf() in page.js and Platforms.kt.
  function codeFromUrl(url) {
    let u;
    try { u = new URL(url, 'https://www.facebook.com'); } catch { return null; }
    if (!/(^|\.)facebook\.com$/.test(u.hostname)) return null;
    const p = u.pathname, q = u.searchParams;
    let m;
    if ((m = p.match(/\/posts\/(pfbid\w+|\d+)/))) return m[1];
    if (/^\/(permalink|story)\.php/.test(p) && q.get('story_fbid')) return q.get('story_fbid');
    if ((m = p.match(/^\/groups\/[^/]+\/(?:permalink|posts)\/(\d+)/))) return m[1];
    if ((m = p.match(/^\/(?:reel|reels)\/(\d+)/))) return m[1];
    if ((m = p.match(/\/videos\/(?:[^/]+\/)?(\d+)/))) return m[1];
    if (/^\/watch\/?$/.test(p) && q.get('v')) return q.get('v');
    if (/^\/photo(\.php)?\/?$/.test(p) && q.get('fbid')) return q.get('fbid');
    if ((m = p.match(/^\/stories\/[^/]+\/([^/?#]+)/))) return m[1];
    return null;
  }

  // Profile name from a profile link: facebook.com/NASA, profile.php?id=123, /people/Name/123.
  function slugFromUrl(url) {
    let u;
    try { u = new URL(url, 'https://www.facebook.com'); } catch { return null; }
    if (!/(^|\.)facebook\.com$/.test(u.hostname)) return null;
    if (u.pathname.startsWith('/profile.php')) return u.searchParams.get('id');
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'people' && /^\d+$/.test(parts[2] || '')) return parts[2];
    return parts[0] && !RESERVED.has(parts[0].toLowerCase()) && /^[A-Za-z0-9.]+$/.test(parts[0]) ? parts[0] : null;
  }

  // "S:_I<owner>:<post id>[:…]" or "S:_I<owner>:VK:<video id>" (base64) -> { owner, key }.
  function decodeId(id) {
    if (typeof id !== 'string' || id.length < 16 || !/^[A-Za-z0-9+/]+=*$/.test(id)) return null;
    let s;
    try { s = atob(id); } catch { return null; }
    if (s.startsWith('comment:')) {
      const cm = s.match(/^comment:[^_]+_(\d+)/);
      return { comment: true, commentId: cm ? cm[1] : null };
    }
    const m = s.match(/^S:_I(\d+):(?:VK:)?(\d+)/);
    return m ? { owner: m[1], key: m[2] } : null;
  }

  function storyOf(o) {
    const d = decodeId(o.id);
    if (d?.comment) return d;
    if (d) return d;
    if (typeof o.post_id === 'string' && /^\d+$/.test(o.post_id)) return { key: o.post_id };
    // Facebook Stories card node (e.g. inside unified_stories)
    if (o.__typename === 'Story' && typeof o.id === 'string' && o.id.length >= 6 && (o.story_card_info || o.attachments?.length) && !o.feedback?.id) {
      return { key: 'st_' + o.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48), story: true, rawId: o.id };
    }
    return null;
  }

  const big = (...imgs) => imgs.filter(i => i?.uri).sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0))[0];

  // Best video address: prefers HD/4K DASH (video + audio muxed) over progressive HD over SD.
  function videoUrl(o) {
    const legacy = o.videoDeliveryLegacyFields || o;
    const result = o.videoDeliveryResponseFragment?.videoDeliveryResponseResult;
    const prog = result?.progressive_urls;
    const hd = legacy.browser_native_hd_url || o.playable_url_quality_hd
      || (Array.isArray(prog) ? prog.find(p => /hd/i.test(p?.metadata?.quality || ''))?.progressive_url : null);
    const sd = legacy.browser_native_sd_url || o.playable_url
      || (Array.isArray(prog) ? prog.find(p => p?.progressive_url)?.progressive_url : null);
    const dashXml = result?.dash_manifests?.[0]?.manifest_xml || legacy.dash_manifest_xml_string
      || o.dash_manifest_xml_string || o.dash_manifest || o.playable_dash_manifest || null;
    const dash = dashXml && util?.dashMedia ? util.dashMedia(dashXml) : null;
    if (dash?.url && (dash.h >= 720 || dash.w >= 1280 || !hd)) {
      return { url: dash.url, fallbackUrl: hd || sd || undefined, audioUrl: dash.audioUrl, w: dash.w || null, h: dash.h || null, rank: (dash.h >= 720 || dash.w >= 1280) ? 3 : 1.5 };
    }
    if (hd) return { url: hd, fallbackUrl: sd && sd !== hd ? sd : undefined, rank: 2 };
    if (dash?.url) return { url: dash.url, fallbackUrl: sd || undefined, audioUrl: dash.audioUrl, w: dash.w || null, h: dash.h || null, rank: 1.5 };
    return sd ? { url: sd, rank: 1 } : { url: null, rank: 0 };
  }

  // Fragments repeat the same photo/video at different sizes: keep the best address seen and
  // fill in whatever else is missing. `rank` = pixels for photos, quality for videos.
  function mergeMedia(id, m, rank) {
    const old = media.get(id);
    if (!old) { media.set(id, { ...m, rank: m.url ? rank : 0 }); return true; }
    let changed = false;
    if (m.url && rank > (old.rank || 0)) {
      old.url = m.url; old.rank = rank; changed = true;
      old.audioUrl = m.audioUrl || undefined;
      old.fallbackUrl = m.fallbackUrl || undefined;
      if (m.w) old.w = m.w;
      if (m.h) old.h = m.h;
    }
    for (const k of ['kind', 'w', 'h', 'thumb']) if (old[k] == null && m[k] != null) { old[k] = m[k]; changed = true; }
    return changed;
  }

  function post(key) {
    let p = posts.get(key);
    if (!p) posts.set(key, p = { owner: null, actor: null, time: 0, text: '', url: null, media: [], isReply: false, isStory: false, rawId: null });
    return p;
  }

  function addMediaTo(key, id) {
    if (!key || !id) return false;
    const p = post(key);
    if (p.media.includes(id)) return false;
    p.media.push(id);
    return true;
  }

  // Walk one document. `ctx` = the post we're inside; `inAttach` = inside its attachments.
  function walk(doc, touched, learned) {
    const stack = [[doc, null, false, 0]];
    while (stack.length) {
      const [o, ctx0, attach0, depth] = stack.pop();
      if (!o || typeof o !== 'object' || depth > 120) continue;
      if (Array.isArray(o)) { for (let i = o.length - 1; i >= 0; i--) stack.push([o[i], ctx0, attach0, depth + 1]); continue; }
      let ctx = ctx0, inAttach = attach0;

      const s = storyOf(o);
      if (s?.comment || o.__typename === 'Comment') {
        const cid = o.legacy_fbid || s?.commentId || (typeof o.url === 'string' ? (o.url.match(/[?&]comment_id=(\d+)/) || [])[1] : null);
        if (cid && (o.attachments?.length || o.preferred_body || o.body)) {
          ctx = 'c_' + cid;
          const p = post(ctx);
          const before = JSON.stringify(p);
          p.isReply = true;
          if (o.author?.id) p.actor = p.actor || String(o.author.id);
          if (typeof o.created_time === 'number') p.time = p.time || o.created_time;
          const txt = o.body?.text || o.preferred_body?.text || '';
          if (txt.length > p.text.length) p.text = txt;
          if (typeof o.url === 'string' && !p.url) p.url = o.url;
          if (JSON.stringify(p) !== before) touched.add(ctx);
        } else {
          ctx = null;
        }
      } else if (s) {
        ctx = s.key;
        const p = post(ctx);
        const before = JSON.stringify(p);
        if (s.owner) p.owner = p.owner || s.owner;
        if (s.story) { p.isStory = true; p.rawId = s.rawId || p.rawId; }
        if (typeof o.creation_time === 'number') p.time = p.time || o.creation_time;
        if (typeof o.message?.text === 'string' && o.message.text.length > p.text.length) p.text = o.message.text;
        for (const u of [o.wwwURL, o.permalink_url, o.url]) if (typeof u === 'string' && !p.url && codeFromUrl(u) && !/comment_id=/.test(u)) p.url = u.split('?')[0];
        const a = Array.isArray(o.actors) ? o.actors[0] : (o.story_bucket_owner || o.owner || null);
        if (a?.id) p.actor = p.actor || String(a.id);
        if (JSON.stringify(p) !== before) touched.add(ctx);
      }

      // People: names, profile links and pictures.
      if ((o.__typename === 'User' || o.__typename === 'Page') && o.id && (o.name || o.url)) {
        const id = String(o.id);
        const old = people.get(id) || {};
        const next = {
          name: old.name || o.name || null,
          slug: old.slug || (typeof o.url === 'string' ? slugFromUrl(o.url) : null),
          pic: old.pic || o.profile_picture?.uri || null,
        };
        if (next.name !== old.name || next.slug !== old.slug || next.pic !== old.pic) { people.set(id, next); learned.add(id); }
      }

      // Photos and videos.
      const owningStory = (x) => { const d = x && storyOf(x); return d && !d.comment ? d.key : null; };
      if (o.__typename === 'Photo' && o.id) {
        const id = String(o.id);
        const img = big(o.image, o.photo_image, o.full_image, o.large_share_image);
        const w = img?.width || o.viewer_image?.width || 0, h = img?.height || o.viewer_image?.height || 0;
        if (img && mergeMedia(id, { kind: 'image', url: img.uri, w, h, thumb: o.photo_image?.uri || img.uri }, w * h || 1)) touched.add('m:' + id);
        const home = (inAttach && ctx) || owningStory(o.creation_story) || owningStory(o.container_story);
        if (addMediaTo(home, id)) touched.add(home);
      } else if (o.__typename === 'Video' ? o.id : /^\d+$/.test(o.id || '') && typeof o.publish_time === 'number' && (o.creation_story || o.videoDeliveryLegacyFields || o.videoDeliveryResponseFragment)) {
        // Videos (listings leave out __typename but keep publish_time and the post).
        const id = String(o.id);
        const v = videoUrl(o);
        const thumb = o.preferred_thumbnail?.image?.uri || o.thumbnailImage?.uri || o.image?.uri || null;
        if (mergeMedia(id, { kind: 'video', url: v.url, fallbackUrl: v.fallbackUrl, audioUrl: v.audioUrl, w: v.w || o.width || null, h: v.h || o.height || null, thumb }, v.rank)) touched.add('m:' + id);
        const home = (inAttach && ctx) || owningStory(o.creation_story) || owningStory(o.container_story);
        if (addMediaTo(home, id)) touched.add(home);
        if (home && !media.get(id).kind) media.get(id).kind = 'video';
        if (home) {
          const p = post(home);
          if (!p.time && typeof o.publish_time === 'number') { p.time = o.publish_time; touched.add(home); }
          if (!p.owner && o.owner?.id) { p.owner = String(o.owner.id); touched.add(home); }
        }
      } else if (o.id && (o.browser_native_hd_url || o.browser_native_sd_url || o.dash_manifest_xml_string || o.videoDeliveryResponseFragment)) {
        // Video addresses delivered on their own (no __typename).
        const v = videoUrl(o);
        if (v.url && mergeMedia(String(o.id), { kind: 'video', url: v.url, fallbackUrl: v.fallbackUrl, audioUrl: v.audioUrl, w: v.w || null, h: v.h || null }, v.rank)) touched.add('m:' + o.id);
      }

      for (const k in o) {
        const v = o[k];
        if (!v || typeof v !== 'object') continue;
        // Comments are walked in their own isolated context (never attached to the parent post).
        if (/comment/i.test(k)) { stack.push([v, null, false, depth + 1]); continue; }
        // A shared post: remembered so a share without media of its own saves the original's.
        if (k === 'attached_story' && ctx) {
          const inner = storyOf(v);
          if (inner?.key && inner.key !== ctx && post(ctx).shared !== inner.key) { post(ctx).shared = inner.key; touched.add(ctx); }
        }
        stack.push([v, ctx, inAttach || k === 'attachments' || k === 'attachment' || k === 'all_subattachments', depth + 1]);
      }
    }
  }

  const itemsOf = (p) => p ? p.media.map(id => [id, media.get(id)]).filter(([, m]) => m?.url) : [];

  // -> [native id, post] or null. A post that is a single video (a reel) is filed under the video's
  // id, so the reel's page and the post holding it become one post.
  function build(key, u) {
    let p = posts.get(key);
    let items = itemsOf(p);
    let id = key;
    if (items.length === 1 && items[0][1].kind === 'video') {
      id = items[0][0];
      const group = [...posts].filter(([k, q]) => k === id || (q.media.length === 1 && q.media[0] === id)).map(([, q]) => q);
      p = {
        ...p,
        owner: group.map(q => q.owner).find(Boolean) || null,
        actor: group.map(q => q.actor).find(Boolean) || null,
        time: group.map(q => q.time).find(Boolean) || 0,
        text: group.map(q => q.text).sort((a, b) => b.length - a.length)[0] || '',
        url: group.map(q => q.url).find(x => x && codeFromUrl(x) === id) || `https://www.facebook.com/reel/${id}/`,
      };
    } else if (!items.length && p.shared) {
      items = itemsOf(posts.get(p.shared)); // a share: save what was shared
    }
    if (p.isReply && !items.length) return null; // only emit media-bearing comments
    if (!items.length && !p.text) return null;
    const ownerId = p.owner || p.actor || '';
    const who = people.get(ownerId) || people.get(p.actor || '') || {};
    const username = who.slug || (p.url && slugFromUrl(p.url)) || ownerId;
    if (!username) return null;
    const url = p.url || (p.isStory && p.rawId ? `https://www.facebook.com/stories/${ownerId || username}/${p.rawId}/` : `https://www.facebook.com/${key}`);
    const code = p.isReply ? key : (codeFromUrl(url) || id);
    const keys = [...new Set([key, id, p.rawId, ...items.map(([mid]) => mid)].filter(Boolean))].filter(k => k !== code);
    return [id, {
      code, url, keys,
      user: { username, pk: ownerId, fullName: who.name || '', verified: false, pic: who.pic || '' },
      caption: p.text,
      takenAt: (p.time || 0) * 1000,
      likeCount: null, replyCount: null, repostCount: null,
      isReply: !!p.isReply, isQuote: !!p.shared, isStory: !!p.isStory, sensitive: false, spoiler: false, altText: '',
      media: items.map(([mid, m]) => ({
        kind: m.kind, url: m.url, fallbackUrl: m.fallbackUrl, audioUrl: m.audioUrl,
        assetId: m.kind === 'image' ? (u.assetId(m.url) || mid) : mid,
        w: m.w || 0, h: m.h || 0, thumb: m.thumb || (m.kind === 'image' ? m.url : null), poster: m.kind === 'video' ? m.thumb || null : undefined,
      })),
    }];
  }

  // ---- Videos without an address
  // A post with several photos and videos lists its videos without anything to play (Facebook
  // only sends that when the video is opened). Such a post is held back while the video's own
  // page is read for its address, so it goes out once, complete; if the lookup fails it goes out
  // without the video. Two lookups at a time, so an archive doesn't flood Facebook.
  const lookups = new Map(); // video id -> 'waiting' | 'running' | 'done'
  let running = 0, api = null, util = null;
  // While browsing, a lone video's address comes on its own once the feed plays it. An archive
  // scrolls out of sight where nothing plays, so there the content script asks for every video.
  let everyVideo = false;

  const unresolved = (p) => p.media.length < 2 && !everyVideo ? []
    : p.media.filter(id => { const m = media.get(id); return m?.kind === 'video' && !m.url && lookups.get(id) !== 'done'; });

  // Tells the content script how many lookups are left, so an archive doesn't close its tab early.
  const TAG = '__savex__';
  const report = () => window.postMessage({ [TAG]: true, type: 'lookups', pending: [...lookups.values()].filter(s => s !== 'done').length }, '*');
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data?.[TAG]) return;
    if (e.data.type === 'lookupAll' && !everyVideo) {
      everyVideo = true;
      for (const p of posts.values()) unresolved(p).forEach(lookUp);
    }
    if (e.data.type === 'lookupAll' || e.data.type === 'lookupStatus') report();
  });

  function lookUp(id) {
    if (lookups.has(id)) return;
    lookups.set(id, 'waiting');
    pump();
  }
  function pump() {
    report();
    for (const [id, st] of lookups) {
      if (running >= 2) return;
      if (st !== 'waiting') continue;
      lookups.set(id, 'running'); running++;
      videoPage(id).catch(() => null).then((found) => {
        running--; lookups.set(id, 'done');
        if (found?.url) mergeMedia(id, { kind: 'video', url: found.url, fallbackUrl: found.fallbackUrl, audioUrl: found.audioUrl, w: found.w || null, h: found.h || null }, found.rank);
        // Send every post that was waiting on this video and now has nothing else outstanding.
        for (const [key, p] of posts) {
          if (!p.media.includes(id) || unresolved(p).length) continue;
          const built = build(key, util);
          if (built) api?.send(...built, 'fetch');
        }
        pump();
      });
    }
  }

  // The video's own page, read for its address: Facebook's data blobs in the page, or failing
  // that the first address that follows the video's id in the page's text.
  async function videoPage(id) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20e3);
    try {
      const res = await fetch(`/watch/?v=${id}`, { credentials: 'include', headers: { accept: 'text/html' }, signal: ctl.signal });
      const html = await res.text();
      let best = { url: null, rank: 0 };
      for (const m of html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) {
        if (!m[1].includes(id)) continue;
        let doc;
        try { doc = JSON.parse(m[1]); } catch { continue; }
        const stack = [doc];
        while (stack.length) {
          const o = stack.pop();
          if (!o || typeof o !== 'object') continue;
          if (String(o.id ?? o.videoId ?? o.video_id ?? '') === id) {
            const found = videoUrl(o);
            if (found.rank > best.rank) best = found;
          }
          for (const k in o) if (o[k] && typeof o[k] === 'object') stack.push(o[k]);
        }
      }
      if (best.url) return best;
      const at = html.indexOf(`"${id}"`);
      if (at < 0) return null;
      const near = html.slice(at, at + 20000);
      const m = near.match(/"browser_native_hd_url":"([^"]+)"/) || near.match(/"browser_native_sd_url":"([^"]+)"/);
      return m ? { url: JSON.parse(`"${m[1]}"`), rank: /hd_url/.test(m[0]) ? 2 : 1 } : null;
    } finally {
      clearTimeout(timer);
    }
  }

  api = window.SaveXCapture.register({
    platform: 'facebook',
    requestRx: /\/(api\/graphql|ajax)\//,
    textHint: '__typename',

    scan(doc, send, u) {
      util = u;
      const touched = new Set(), learned = new Set();
      walk(doc, touched, learned);
      // A fragment can complete posts sent earlier: a person's name, a photo's address.
      const changed = (key, p) => touched.has(key) || learned.has(p.owner) || learned.has(p.actor) || p.media.some(id => touched.has('m:' + id));
      for (const [key, p] of posts) {
        if (changed(key, p) || (p.shared && posts.has(p.shared) && changed(p.shared, posts.get(p.shared)))) {
          const waiting = unresolved(p);
          if (waiting.length) { waiting.forEach(lookUp); continue; } // sent when the lookup ends
          const built = build(key, u);
          if (built) send(...built);
        }
      }
    },
  });
})();
