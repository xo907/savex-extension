// Automated regression suite for SaveX's Reddit capture, archiving, external resolvers, and DOM injection.
// Run with: node --test test/reddit.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const archive = await import(pathToFileURL(path.join(ROOT, 'src/platforms/reddit/archive.js')).href);
const settings = await import(pathToFileURL(path.join(ROOT, 'src/lib/settings.js')).href);
const registry = await import(pathToFileURL(path.join(ROOT, 'src/platforms/registry.js')).href);

// ------------------------------------------------------------------ manifest & registry

test('manifest.json is valid and includes Reddit archive, Imgur, and RedGIFs host permissions', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const perms = new Set(manifest.host_permissions || []);
  for (const host of [
    'https://www.reddit.com/*',
    'https://old.reddit.com/*',
    'https://sh.reddit.com/*',
    'https://*.redd.it/*',
    'https://arctic-shift.photon-reddit.com/*',
    'https://api.pullpush.io/*',
    'https://i.imgur.com/*',
    'https://api.imgur.com/*',
    'https://*.redgifs.com/*',
  ]) {
    assert.ok(perms.has(host), `missing host_permission: ${host}`);
  }
});

test('registry resolves Reddit comment URLs, repliesUrl, and post/share links', () => {
  const reddit = registry.PLATFORMS.reddit;
  assert.equal(reddit.postUrl('alice', '1yhj1oc'), 'https://www.reddit.com/comments/1yhj1oc/');
  assert.equal(reddit.postUrl('alice', 'c_1yhj1oc_abc99'), 'https://www.reddit.com/comments/1yhj1oc/_/abc99/');
  assert.equal(reddit.repliesUrl('spez'), 'https://www.reddit.com/user/spez/comments/');
  assert.equal(registry.findPostLink('https://www.reddit.com/r/BoyDinnerDiaries/comments/1yhj1oc/wife_says/')?.code, '1yhj1oc');
  assert.equal(registry.findPostLink('https://www.reddit.com/r/test/s/AbCdEf123')?.platform, 'reddit');
  assert.equal(registry.findPostLink('https://redd.it/1yhj1oc')?.code, '1yhj1oc');
});

// ------------------------------------------------------------------ filename token {postType}

test('renderFilename supports {postType} for posts and comments', () => {
  const base = { id: 'reddit:abc', platform: 'reddit', code: 'abc', takenAt: Date.UTC(2026, 3, 10), caption: 'Hello', user: { username: 'alice' } };
  const postPath = settings.renderFilename('SaveX/{platform}/{username}/{postType}/{code}_{index}', { ...base, isReply: false }, { index: 0, kind: 'image' }, 'jpg');
  const commentPath = settings.renderFilename('SaveX/{platform}/{username}/{postType}/{code}_{index}', { ...base, isReply: true, code: 'c_abc_def' }, { index: 0, kind: 'image' }, 'jpeg');
  assert.equal(postPath, 'SaveX/Reddit/alice/post/abc_01.jpg');
  assert.equal(commentPath, 'SaveX/Reddit/alice/comment/c_abc_def_01.jpeg');
});

// ------------------------------------------------------------------ media extraction

test('postMediaOf preserves ?v=M on media.redd.it/v1/ URLs', () => {
  const media = archive.postMediaOf({
    id: '1yhj1oc',
    url_overridden_by_dest: 'https://media.redd.it/v1/035CI7JD6oRVj8BEM2bTuw.jpg?v=M',
    preview: { images: [{ source: { url: 'https://media.redd.it/v1/slug_035CI7JD6oRVj8BEM2bTuw.jpg?v=M', width: 1200, height: 1600 } }] },
  });
  assert.equal(media.length, 1);
  assert.equal(media[0].url, 'https://media.redd.it/v1/035CI7JD6oRVj8BEM2bTuw.jpg?v=M');
  assert.equal(media[0].assetId, '035CI7JD6oRVj8BEM2bTuw');
  assert.equal(media[0].w, 1200);
});

test('commentMediaOf preserves .jpeg extension and sets signed preview fallbackUrl', () => {
  const raw = 'https://preview.redd.it/abc123xyz.jpeg?width=1080&amp;format=pjpg&amp;auto=webp&amp;s=deadbeef';
  const media = archive.commentMediaOf({
    id: 'com1',
    body: 'Here is the photo https://preview.redd.it/abc123xyz.jpeg?width=1080&s=deadbeef',
    media_metadata: {
      abc123xyz: {
        status: 'valid',
        e: 'Image',
        m: 'image/jpeg',
        s: { x: 800, y: 600, u: raw },
      },
    },
  });
  assert.equal(media.length, 1);
  assert.equal(media[0].url, 'https://i.redd.it/abc123xyz.jpeg');
  assert.equal(media[0].fallbackUrl, 'https://preview.redd.it/abc123xyz.jpeg?width=1080&format=pjpg&auto=webp&s=deadbeef');
});

test('postMediaOf chooses CMAF_AUDIO_128 for CMAF videos and DASH_AUDIO_128 for DASH videos', () => {
  const cmaf = archive.postMediaOf({
    id: 'v1',
    secure_media: { reddit_video: { fallback_url: 'https://v.redd.it/vidcmaf1/CMAF_1080.mp4?source=fallback', width: 1080, height: 1920, has_audio: true } },
  });
  assert.equal(cmaf[0].audioUrl, 'https://v.redd.it/vidcmaf1/CMAF_AUDIO_128.mp4');

  const dash = archive.postMediaOf({
    id: 'v2',
    secure_media: { reddit_video: { fallback_url: 'https://v.redd.it/viddash1/DASH_720.mp4?source=fallback', width: 720, height: 1280, has_audio: true } },
  });
  assert.equal(dash[0].audioUrl, 'https://v.redd.it/viddash1/DASH_AUDIO_128.mp4');
});

test('postMediaOf handles RedditVideo in media_metadata, bare v.redd.it HLS, galleries, and self-post previews', () => {
  const inlineVid = archive.postMediaOf({
    id: 'p_rv',
    media_metadata: {
      rv1: { status: 'valid', e: 'RedditVideo', hlsUrl: 'https://v.redd.it/rv1/HLSPlaylist.m3u8?a=1', x: 640, y: 480, isGif: false },
    },
  });
  assert.equal(inlineVid.length, 1);
  assert.equal(inlineVid[0].stream, 'hls');
  assert.equal(inlineVid[0].kind, 'video');

  const bareV = archive.postMediaOf({ id: 'p_bare', url: 'https://v.redd.it/abc987def' });
  assert.equal(bareV[0].url, 'https://v.redd.it/abc987def/HLSPlaylist.m3u8');
  assert.equal(bareV[0].stream, 'hls');

  const gallery = archive.postMediaOf({
    id: 'p_gal',
    is_gallery: true,
    gallery_data: { items: [{ media_id: 'second' }, { media_id: 'first' }] },
    media_metadata: {
      first: { status: 'valid', e: 'Image', m: 'image/png', s: { x: 100, y: 100, u: 'https://preview.redd.it/first.png?s=1' } },
      second: { status: 'valid', e: 'Image', m: 'image/jpeg', s: { x: 200, y: 200, u: 'https://preview.redd.it/second.jpeg?s=2' } },
    },
  });
  assert.deepEqual(gallery.map(m => m.url), ['https://i.redd.it/second.jpeg', 'https://i.redd.it/first.png']);

  const selfPreview = archive.postMediaOf({
    id: 'p_self',
    is_self: true,
    selftext: 'Long story with preview image',
    preview: { images: [{ id: 'prev1', source: { url: 'https://preview.redd.it/selfimg1.png?s=xyz', width: 900, height: 700 } }] },
  });
  assert.equal(selfPreview.length, 1);
  assert.equal(selfPreview[0].url, 'https://i.redd.it/selfimg1.png');
});

test('commentMediaOf converts i.imgur.com .gifv to video .mp4', () => {
  const media = archive.commentMediaOf({ id: 'c_img', body: 'Look at this https://i.imgur.com/AbCdE12.gifv!' });
  assert.equal(media.length, 1);
  assert.equal(media[0].kind, 'video');
  assert.equal(media[0].url, 'https://i.imgur.com/AbCdE12.mp4');
});

// ------------------------------------------------------------------ external links & resolvers

test('extractExternalLinks normalizes RedGIFs and Imgur album/gallery/single URLs', () => {
  const links = archive.extractExternalLinks(
    'Check https://v3.redgifs.com/ifr/CoolVideoName and https://imgur.com/gallery/cool-photos-AbCd123 and https://imgur.com/a/Zz99887',
    'Also https://m.imgur.com/Single9 and ignore https://imgur.com/signin and https://imgur.com/user/someone',
  );
  assert.deepEqual(links, [
    'https://www.redgifs.com/watch/coolvideoname',
    'https://imgur.com/gallery/AbCd123',
    'https://imgur.com/a/Zz99887',
    'https://imgur.com/Single9',
  ]);
});

test('resolveExternalRedditMedia resolves RedGIFs (with 401 token refresh) and Imgur albums', async () => {
  const origFetch = globalThis.fetch;
  let rgAuthCalls = 0;
  let rgGifCalls = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('api.redgifs.com/v2/auth/temporary')) {
      rgAuthCalls++;
      return new Response(JSON.stringify({ token: `tok_${rgAuthCalls}` }), { status: 200 });
    }
    if (u.includes('api.redgifs.com/v2/gifs/testgif99')) {
      rgGifCalls++;
      if (rgGifCalls === 1) return new Response(JSON.stringify({ error: 'expired' }), { status: 401 });
      assert.equal(opts.headers?.Authorization, 'Bearer tok_2');
      return new Response(JSON.stringify({
        gif: {
          id: 'testgif99',
          width: 1080,
          height: 1920,
          urls: {
            hd: 'https://media.redgifs.com/TestGif99.mp4',
            sd: 'https://media.redgifs.com/TestGif99-mobile.mp4',
            poster: 'https://thumbs4.redgifs.com/TestGif99-poster.jpg',
          },
        },
      }), { status: 200 });
    }
    if (u.includes('api.imgur.com/post/v1/albums/AlbTest1')) {
      return new Response(JSON.stringify({
        media: [
          { id: 'imgA', type: 'image', url: 'https://i.imgur.com/imgA.jpg', width: 1000, height: 800 },
          { id: 'vidB', type: 'video', url: 'https://i.imgur.com/vidB.mp4', width: 720, height: 1280 },
        ],
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  try {
    const items = [
      { id: 'reddit:rg1', media: [], externalLinks: ['https://www.redgifs.com/watch/testgif99'] },
      { id: 'reddit:im1', media: [], externalLinks: ['https://imgur.com/a/AlbTest1'] },
    ];
    const updated = await archive.resolveExternalRedditMedia(items);
    assert.equal(updated.length, 2);
    assert.equal(items[0].media[0].url, 'https://media.redgifs.com/TestGif99.mp4');
    assert.equal(items[0].media[0].fallbackUrl, 'https://media.redgifs.com/TestGif99-mobile.mp4');
    assert.equal(items[1].media.length, 2);
    assert.equal(items[1].media[0].kind, 'image');
    assert.equal(items[1].media[1].kind, 'video');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ------------------------------------------------------------------ source summary & offline HTML export

test('formatSourceSummary renders compact per-source counts and error codes', () => {
  const s = archive.formatSourceSummary({
    redditProfile: { posts: 0, comments: 0, error: 'HTTP 403' },
    redditSearch: { posts: 3, comments: 1, error: null },
    arcticShift: { posts: 12, comments: 40, error: null },
    pullPush: { posts: 0, comments: 0, error: 'request timeout' },
  });
  assert.equal(s, 'Reddit 403 · Search 3p/1c · Arctic Shift 12p/40c · PullPush timeout');
});

test('buildRedditTranscriptHtml embeds relative local media links with remote fallback', () => {
  const post = archive.normalizeRedditPost({
    id: 'p1',
    author: 'alice',
    subreddit: 'pics',
    title: 'Offline test',
    selftext: 'Hello',
    created_utc: 1775000000,
    url: 'https://i.redd.it/pic1.jpg',
  }, 'alice', { sources: ['arctic-shift'], hidden: true, deleted: false });
  const localPaths = new Map([[post.id, ['./2026-04-01_p1_01.jpg']]]);
  const html = archive.buildRedditTranscriptHtml('alice', [post], [], {
    redditProfile: { posts: 0, comments: 0, error: 'HTTP 403' },
    arcticShift: { posts: 1, comments: 0, error: null },
  }, localPaths);
  assert.match(html, /src="\.\/2026-04-01_p1_01\.jpg"/);
  assert.match(html, /data-remote="https:\/\/i\.redd\.it\/pic1\.jpg"/);
  assert.match(html, />Local<\/a> · <a href="https:\/\/i\.redd\.it\/pic1\.jpg"/);
  assert.match(html, /Reddit 403 · Arctic Shift 1p\/0c/);
});

// ------------------------------------------------------------------ headless Chrome DOM regression test

function findChrome() {
  const candidates = process.platform === 'win32'
    ? [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  return candidates.find(p => fs.existsSync(p)) || null;
}

test('Reddit DOM injection: shadow action-row, offscreen floating pill, comment images, 403 circuit-breaker, and postMedia update', async (t) => {
  const chrome = findChrome();
  if (!chrome) {
    t.skip('No local Chrome/Edge binary found for headless DOM check');
    return;
  }

  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/<\/script>/gi, '<\\/script>');
  const coreJs = read('src/capture/core.js');
  const captureJs = read('src/platforms/reddit/capture.js');
  const pageJs = read('src/platforms/reddit/page.js');
  const contentJs = read('src/content/content.js');

  const html = `<!doctype html><html><body style="margin:0;height:2600px">
<div id="mount"></div>
<script>
window.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 16);
let runtimeListener = null;
window.chrome = {
  runtime: {
    id: 'test-ext',
    sendMessage: (m, cb) => {
      let res = {};
      if (m.type === 'hello') res = { mode: null };
      else if (m.type === 'posts') res = { statuses: Object.fromEntries((m.posts || []).map(p => [p.code, 'idle'])) };
      if (cb) setTimeout(() => cb(res), 0);
      return Promise.resolve(res);
    },
    onMessage: { addListener: (fn) => { runtimeListener = fn; } },
  },
  storage: {
    local: { get: (k, cb) => { const r = { settings: { saveButtons: 'always' } }; if (cb) cb(r); return Promise.resolve(r); } },
    onChanged: { addListener: () => {} },
  },
};
const mount = document.getElementById('mount');

// 1. Tall post with media.redd.it/v1/...jpg?v=M and Shadow DOM action-row below the fold
const post = document.createElement('shreddit-post');
post.id = 't3_1yhj1oc';
post.setAttribute('post-type', 'image');
post.setAttribute('author', 'alice');
post.setAttribute('permalink', '/r/Test/comments/1yhj1oc/tall_post/');
post.setAttribute('content-href', 'https://media.redd.it/v1/035CI7JD6oRVj8BEM2bTuw.jpg?v=M');
post.style.cssText = 'display:block;height:1400px;';
const pShadow = post.attachShadow({ mode: 'open' });
pShadow.innerHTML = '<div style="height:1300px"><slot></slot></div><div data-testid="action-row" style="display:flex;width:435px;height:48px"><button slot="comments-action-button">10</button><slot name="share-button"></slot></div>';
const pImg = document.createElement('img');
pImg.id = 'post-image';
pImg.src = 'https://media.redd.it/v1/slug_035CI7JD6oRVj8BEM2bTuw.jpg?v=M';
post.appendChild(pImg);
mount.appendChild(post);

// 2. Comment with text + preview.redd.it .jpeg image and Shadow DOM comment action row
const com = document.createElement('shreddit-comment');
com.setAttribute('thingid', 't1_com99');
com.setAttribute('author', 'bob');
com.setAttribute('permalink', '/r/Test/comments/1yhj1oc/tall_post/com99/');
const cShadow = com.attachShadow({ mode: 'open' });
cShadow.innerHTML = '<slot name="comment"></slot><slot name="actionRow"></slot>';
const cBody = document.createElement('div');
cBody.setAttribute('slot', 'comment');
cBody.innerHTML = '<p>Here is text with the image</p><img src="https://preview.redd.it/comimg99.jpeg?width=640&s=abc">';
const cActHost = document.createElement('shreddit-comment-action-row');
cActHost.setAttribute('slot', 'actionRow');
const cActShadow = cActHost.attachShadow({ mode: 'open' });
cActShadow.innerHTML = '<div style="display:flex;width:300px;height:32px"><button>Reply</button><slot name="comment-share"></slot></div>';
com.appendChild(cBody);
com.appendChild(cActHost);
mount.appendChild(com);

// 3. RedGIFs link post (initially no direct Reddit media; resolved later via postMedia message)
const rgPost = document.createElement('shreddit-post');
rgPost.id = 't3_rgpost1';
rgPost.setAttribute('post-type', 'link');
rgPost.setAttribute('author', 'carol');
rgPost.setAttribute('permalink', '/r/Test/comments/rgpost1/video_link/');
rgPost.setAttribute('content-href', 'https://www.redgifs.com/watch/coolclip42');
const rgShadow = rgPost.attachShadow({ mode: 'open' });
rgShadow.innerHTML = '<div data-testid="action-row" style="display:flex;width:400px;height:40px"><button>Share</button></div>';
mount.appendChild(rgPost);
</script>
<script>${coreJs}</script>
<script>${captureJs}</script>
<script>${pageJs}</script>
<script>${contentJs}</script>
<script>
setTimeout(() => {
  // Add a 4th post after 403 circuit-breaker tripped to ensure /by_id/ is NOT called again.
  const p4 = document.createElement('shreddit-post');
  p4.id = 't3_after403';
  p4.setAttribute('post-type', 'image');
  p4.setAttribute('author', 'dave');
  p4.setAttribute('permalink', '/r/Test/comments/after403/ok/');
  p4.setAttribute('content-href', 'https://i.redd.it/after403img.jpg');
  const s4 = p4.attachShadow({ mode: 'open' });
  s4.innerHTML = '<div data-testid="action-row" style="display:flex;width:400px;height:40px"><button>Share</button></div>';
  mount.appendChild(p4);

  // Simulate background pushing resolved RedGIFs media via postMedia message
  runtimeListener?.({
    type: 'postMedia',
    posts: [{
      id: 'reddit:rgpost1', platform: 'reddit', code: 'rgpost1',
      url: 'https://www.reddit.com/r/Test/comments/rgpost1/video_link/',
      user: { username: 'carol' },
      media: [{ kind: 'video', url: 'https://media.redgifs.com/CoolClip42.mp4', assetId: 'redgifs_coolclip42', w: 720, h: 1280 }],
      _status: 'idle',
    }],
  }, {}, () => {});

  setTimeout(() => {
    const out = {
      nativeFetchPreserved: /\[native code\]/.test(Function.prototype.toString.call(window.fetch)),
      postInlineBtn: !!pShadow.querySelector('.ts-inrow'),
      floatingPill: !!document.querySelector('.sx-postpill'),
      commentInlineBtn: !!cActShadow.querySelector('.ts-inrow'),
      redgifsResolvedBtn: !!rgShadow.querySelector('.ts-inrow'),
      after403Btn: !!s4.querySelector('.ts-inrow'),
    };
    const el = document.createElement('pre');
    el.id = 'TEST_RESULT';
    el.textContent = JSON.stringify(out);
    document.body.appendChild(el);
  }, 800);
}, 900);
</script></body></html>`;

  let byIdCalls = 0;
  const server = http.createServer((req, res) => {
    if ((req.url || '').startsWith('/by_id/')) {
      byIdCalls++;
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const { stdout: dumped } = await execFileAsync(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--window-size=1280,800',
      '--virtual-time-budget=4500',
      '--dump-dom',
      `http://127.0.0.1:${port}/r/Test/comments/1yhj1oc/tall_post/`,
    ], { encoding: 'utf8', timeout: 25000, maxBuffer: 10 * 1024 * 1024 });
    const m = dumped.match(/<pre id="TEST_RESULT">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'TEST_RESULT missing from headless DOM output');
    const res = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
    assert.equal(res.nativeFetchPreserved, true, 'expected Reddit adapter to leave window.fetch native (no preload warning attribution)');
    assert.equal(res.postInlineBtn, true, 'expected inline Save button inside shadow action-row');
    assert.equal(res.floatingPill, true, 'expected floating bottom-right Save pill when action-row is offscreen');
    assert.equal(res.commentInlineBtn, true, 'expected inline Save button inside comment shadow action row');
    assert.equal(res.redgifsResolvedBtn, true, 'expected Save button after background postMedia resolution');
    assert.equal(res.after403Btn, true, 'expected Save button from DOM even after 403 circuit-breaker tripped');
    assert.equal(byIdCalls, 1, `expected /by_id/ circuit-breaker to stop after first 403 (got ${byIdCalls} calls)`);
  } finally {
    server.close();
  }
});
