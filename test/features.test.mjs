// Automated tests for SaveX v2.7 features:
// - Original-resolution URL upgrader (src/lib/url-upgrade.js)
// - Local duplicate folder cleaner (src/lib/dedupe.js)
// - Whole-thread transcript builder (src/lib/thread.js)
// - Upgraded Offline Gallery with SXE1 decryption (src/lib/gallery.js + src/lib/sxe.js)
// - Reddit subreddit / saved feeds, X bookmarks, Instagram saved
// - 5 new platforms: Pinterest, Tumblr, Pixiv, ArtStation, Mastodon (registry, manifest, capture)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { upgradeImageUrl } from '../src/lib/url-upgrade.js';
import { groupDuplicates } from '../src/lib/dedupe.js';
import { orderThreadPosts, buildThreadMarkdown, buildThreadHtml } from '../src/lib/thread.js';
import { buildGalleryHtml } from '../src/lib/gallery.js';
import { baseKey, encryptBlob, decryptBlob } from '../src/lib/sxe.js';
import { PLATFORMS, parsePostLink } from '../src/platforms/registry.js';
import { clearAllHistory } from '../src/lib/history.js';
import { DEFAULTS, mergeDefaults } from '../src/lib/settings.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('upgradeImageUrl upgrades common CDN/CMS thumbnails and leaves signed URLs intact', () => {
  const pin = upgradeImageUrl('https://i.pinimg.com/474x/ab/cd/ef/abcdef.jpg');
  assert.equal(pin.upgraded, true);
  assert.equal(pin.url, 'https://i.pinimg.com/originals/ab/cd/ef/abcdef.jpg');
  assert.equal(pin.fallbackUrl, 'https://i.pinimg.com/474x/ab/cd/ef/abcdef.jpg');

  const wp = upgradeImageUrl('https://blog.example.com/uploads/photo-1024x768.jpg');
  assert.equal(wp.upgraded, true);
  assert.equal(wp.url, 'https://blog.example.com/uploads/photo.jpg');

  const x = upgradeImageUrl('https://pbs.twimg.com/media/Abc123?format=jpg&name=small');
  assert.equal(x.upgraded, true);
  assert.match(x.url, /name=orig/);

  const rd = upgradeImageUrl('https://preview.redd.it/abc12345.png?width=640&auto=webp');
  assert.equal(rd.upgraded, true);
  assert.equal(rd.url, 'https://i.redd.it/abc12345.png');

  const wiki = upgradeImageUrl('https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Test.jpg/800px-Test.jpg');
  assert.equal(wiki.upgraded, true);
  assert.equal(wiki.url, 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Test.jpg');

  const tumblr = upgradeImageUrl('https://64.media.tumblr.com/abc/tumblr_xyz_540.jpg');
  assert.equal(tumblr.upgraded, true);
  assert.equal(tumblr.url, 'https://64.media.tumblr.com/abc/tumblr_xyz_1280.jpg');

  const imgur = upgradeImageUrl('https://i.imgur.com/AbCdEfGl.jpg');
  assert.equal(imgur.upgraded, true);
  assert.equal(imgur.url, 'https://i.imgur.com/AbCdEfG.jpg');

  const cf = upgradeImageUrl('https://cdn.example.com/cdn-cgi/image/width=400,quality=75/img/hero.jpg');
  assert.equal(cf.upgraded, true);
  assert.equal(cf.url, 'https://cdn.example.com/img/hero.jpg');

  const cdn = upgradeImageUrl('https://shop.example.com/pic.jpg?width=320&quality=70');
  assert.equal(cdn.upgraded, true);
  assert.equal(cdn.url, 'https://shop.example.com/pic.jpg');

  // Signed URLs must NOT have query parameters stripped
  const signed = upgradeImageUrl('https://cdn.example.com/pic.jpg?width=320&sig=deadbeef');
  assert.equal(signed.upgraded, false);
  assert.equal(signed.url, 'https://cdn.example.com/pic.jpg?width=320&sig=deadbeef');
});

test('groupDuplicates clusters exact SHA-256 and perceptual dHash matches and keeps highest quality', () => {
  const records = [
    { path: 'a/small.webp', name: 'small.webp', kind: 'image', size: 80000, w: 640, h: 480, sha256: 'sha1', phash: '0000000000000000' },
    { path: 'a/orig.jpg', name: 'orig.jpg', kind: 'image', size: 420000, w: 1920, h: 1080, sha256: 'sha2', phash: '0000000000000003' }, // hamming distance 2
    { path: 'b/exact1.mp4', name: 'exact1.mp4', kind: 'video', size: 5000000, w: 0, h: 0, sha256: 'samevideo', phash: null },
    { path: 'b/exact2.mp4', name: 'exact2.mp4', kind: 'video', size: 5000000, w: 0, h: 0, sha256: 'samevideo', phash: null },
    { path: 'c/unique.jpg', name: 'unique.jpg', kind: 'image', size: 200000, w: 1000, h: 1000, sha256: 'sha3', phash: 'ffffffffffffffff' },
  ];
  const groups = groupDuplicates(records, 6);
  assert.equal(groups.length, 2);

  const exactGrp = groups.find(g => g.reason === 'exact');
  assert.ok(exactGrp);
  assert.equal(exactGrp.items.length, 2);
  assert.equal(exactGrp.reclaimBytes, 5000000);

  const simGrp = groups.find(g => g.reason === 'similar');
  assert.ok(simGrp);
  assert.equal(simGrp.keep.path, 'a/orig.jpg');
  assert.deepEqual(simGrp.dupes.map(d => d.path), ['a/small.webp']);
});

test('thread transcript builder orders chronologically and links local media with remote fallback', () => {
  const posts = [
    { id: 'x:2', code: '2', user: { username: 'alice' }, caption: 'Second tweet', takenAt: 2000, url: 'https://x.com/alice/status/2', media: [{ kind: 'image', url: 'https://pbs.twimg.com/media/2.jpg' }] },
    { id: 'x:1', code: '1', user: { username: 'alice' }, caption: 'First tweet', takenAt: 1000, url: 'https://x.com/alice/status/1', media: [] },
    { id: 'x:3', code: '3', user: { username: 'bob' }, caption: 'Other user reply', takenAt: 3000, url: 'https://x.com/bob/status/3', media: [] },
  ];
  const ordered = orderThreadPosts(posts, '1');
  assert.deepEqual(ordered.map(p => p.code), ['1', '2']);

  const locals = new Map([['x:2', ['./2_01.jpg']]]);
  const md = buildThreadMarkdown(ordered, { platformName: 'X', localPaths: locals });
  assert.match(md, /# Thread by @alice \(X\)/);
  assert.match(md, /First tweet/);
  assert.match(md, /!\[media 1\]\(\.\/2_01\.jpg\)/);

  const html = buildThreadHtml(ordered, { platformName: 'X', localPaths: locals });
  assert.match(html, /Thread by @alice/);
  assert.match(html, /\.\/2_01\.jpg/);
  assert.match(html, /pbs\.twimg\.com\/media\/2\.jpg/);
});

test('Offline Gallery HTML includes filters, lightbox, and SXE1 roundtrip matches src/lib/sxe.js', async () => {
  const files = [
    { path: 'SaveX/X/alice/2026-01-01_1.jpg', postId: 'x:1', platform: 'x', username: 'alice', kind: 'image', nsfw: false, size: 12345, savedAt: 1700000000000 },
    { path: 'SaveX/Reddit/bob/2026-01-02_2.jpg.sxe', postId: 'reddit:2', platform: 'reddit', username: 'bob', kind: 'image', nsfw: true, size: 54321, savedAt: 1700000100000 },
  ];
  const posts = new Map([
    ['x:1', { id: 'x:1', caption: 'Sunny day', url: 'https://x.com/alice/status/1', takenAt: 1700000000000 }],
    ['reddit:2', { id: 'reddit:2', caption: 'Secret art', url: 'https://www.reddit.com/comments/2/', takenAt: 1700000100000, sensitive: true }],
  ]);
  const html = buildGalleryHtml('all', files, posts);
  assert.match(html, /id="fPlat"/);
  assert.match(html, /id="sxeUnlock"/);
  assert.match(html, /id="lb"/);
  assert.match(html, /savex sxe1 file/);
  assert.match(html, /Secret art/);

  // Verify SXE1 encryption/decryption roundtrip works with small test rounds
  const salt = new Uint8Array(16).fill(7);
  const key = { base: await baseKey('test-password-123', salt, 1000), salt, rounds: 1000 };
  const plain = new Blob(['hello encrypted gallery'], { type: 'text/plain' });
  const sealed = await encryptBlob(plain, key, 'note.txt', 'text/plain');
  const opened = await decryptBlob(sealed, key.base);
  assert.equal(opened.info.name, 'note.txt');
  assert.equal(await opened.blob.text(), 'hello encrypted gallery');
});

test('registry supports subreddits, saved/upvoted, bookmarks, and all 5 new platforms', () => {
  // Reddit subreddits & saved/upvoted
  assert.equal(PLATFORMS.reddit.parseUsername('r/EarthPorn'), 'r/EarthPorn');
  assert.equal(PLATFORMS.reddit.profileUrl('r/EarthPorn'), 'https://www.reddit.com/r/EarthPorn/');
  assert.equal(PLATFORMS.reddit.parseUsername('https://www.reddit.com/r/pics/top'), 'r/pics/top');
  assert.equal(PLATFORMS.reddit.profileUrl('r/pics/top'), 'https://www.reddit.com/r/pics/top/');
  assert.equal(PLATFORMS.reddit.parseUsername('saved'), 'me:saved');
  assert.equal(PLATFORMS.reddit.profileUrl('me:saved'), 'https://www.reddit.com/user/me/saved/');
  assert.equal(PLATFORMS.reddit.parseUsername('upvoted'), 'me:upvoted');
  assert.equal(PLATFORMS.reddit.profileUrl('me:upvoted'), 'https://www.reddit.com/user/me/upvoted/');

  // X Bookmarks & IG Saved
  assert.equal(PLATFORMS.x.parseUsername('bookmarks'), 'i/bookmarks');
  assert.equal(PLATFORMS.x.profileUrl('i/bookmarks'), 'https://x.com/i/bookmarks');
  assert.equal(PLATFORMS.instagram.parseUsername('https://www.instagram.com/alice/saved/all-posts/'), 'alice/saved');
  assert.equal(PLATFORMS.instagram.profileUrl('alice/saved'), 'https://www.instagram.com/alice/saved/all-posts/');

  // 5 new platforms: manifest + registry + post link parsing
  const manifest = JSON.parse(read('manifest.json'));
  for (const id of ['pinterest', 'tumblr', 'pixiv', 'artstation', 'mastodon']) {
    assert.ok(PLATFORMS[id], `PLATFORMS.${id} exists`);
    assert.ok(manifest.content_scripts.some(cs => cs.js?.includes(`src/platforms/${id}/capture.js`)), `manifest has ${id} capture`);
    assert.ok(manifest.content_scripts.some(cs => cs.js?.includes(`src/platforms/${id}/page.js`)), `manifest has ${id} page`);
  }

  assert.equal(parsePostLink('https://www.pinterest.com/pin/123456789/')?.platform, 'pinterest');
  assert.equal(parsePostLink('https://www.tumblr.com/myblog/9876543210')?.platform, 'tumblr');
  assert.equal(parsePostLink('https://www.pixiv.net/en/artworks/11223344')?.platform, 'pixiv');
  assert.equal(parsePostLink('https://www.artstation.com/artwork/AbCdEf')?.platform, 'artstation');
  assert.equal(parsePostLink('https://mastodon.social/@alice/112233445566')?.platform, 'mastodon');
  assert.equal(PLATFORMS.pinterest.parseUsername('https://www.pinterest.com/alice/cool-board/'), 'alice/cool-board');
  assert.equal(PLATFORMS.pixiv.mediaFetch?.referer, 'https://www.pixiv.net/');
});

test('new platform capture adapters normalize Pinterest, Tumblr, Pixiv, ArtStation, and Mastodon JSON', () => {
  function runAdapter(adapterRel, payload, hostname = 'example.com') {
    let registered = null;
    const sandbox = {
      location: { hostname, pathname: '/', href: `https://${hostname}/` },
      setInterval: () => 0,
      fetch: () => Promise.resolve({ ok: false }),
      URL,
      window: {
        SaveXCapture: {
          register(cfg) { registered = cfg; return { send() {} }; },
        },
      },
    };
    vm.runInNewContext(read(adapterRel), sandbox);
    assert.ok(registered, `${adapterRel} registered`);
    const u = { assetId: (url) => url.split('/').pop().split('?')[0] };
    assert.ok(registered.postId(payload), `${adapterRel} recognized payload`);
    return registered.normalize(payload, u);
  }

  // Pinterest: upgrades 474x to originals with fallbackUrl
  const pin = runAdapter('src/platforms/pinterest/capture.js', {
    type: 'pin', id: '123456789', title: 'Cabin', pinner: { username: 'nordic' },
    images: { '474x': { url: 'https://i.pinimg.com/474x/aa/bb/cc.jpg', width: 474, height: 700 } },
  });
  assert.equal(pin.media[0].url, 'https://i.pinimg.com/originals/aa/bb/cc.jpg');
  assert.equal(pin.media[0].fallbackUrl, 'https://i.pinimg.com/474x/aa/bb/cc.jpg');

  // Tumblr: NPF photoset chooses highest resolution
  const tb = runAdapter('src/platforms/tumblr/capture.js', {
    objectType: 'post', idString: '9876543210', blogName: 'artblog', timestamp: 1700000000,
    content: [
      { type: 'text', text: 'Sketchbook' },
      { type: 'image', media: [{ url: 'https://64.media.tumblr.com/small_540.jpg', width: 540, height: 400 }, { url: 'https://64.media.tumblr.com/big_1280.jpg', width: 1280, height: 960 }] },
    ],
  });
  assert.equal(tb.media[0].url, 'https://64.media.tumblr.com/big_1280.jpg');
  assert.equal(tb.caption, 'Sketchbook');

  // Pixiv: multi-page illustration expands _p0.._p2 and flags R-18
  const px = runAdapter('src/platforms/pixiv/capture.js', {
    illustId: '11223344', illustTitle: 'Starlight', userId: '999', userName: 'hana', pageCount: 3, xRestrict: 1,
    urls: { original: 'https://i.pximg.net/img-original/img/2026/01/01/11223344_p0.png', small: 'https://i.pximg.net/small.jpg' },
    width: 2000, height: 3000,
  });
  assert.equal(px.media.length, 3);
  assert.equal(px.media[2].url, 'https://i.pximg.net/img-original/img/2026/01/01/11223344_p2.png');
  assert.equal(px.sensitive, true);

  // ArtStation: upgrades large plate to 4k with fallbackUrl
  const as = runAdapter('src/platforms/artstation/capture.js', {
    hash_id: 'AbCdEf', title: 'Cyber City', user: { username: 'conceptguy' }, adult_content: false,
    assets: [{ id: 1, asset_type: 'image', image_url: 'https://cdna.artstation.com/p/assets/images/images/001/large/city.jpg', width: 3840, height: 2160 }],
  });
  assert.equal(as.media[0].url, 'https://cdna.artstation.com/p/assets/images/images/001/4k/city.jpg');
  assert.equal(as.media[0].fallbackUrl, 'https://cdna.artstation.com/p/assets/images/images/001/large/city.jpg');

  // Mastodon: captures image + alt text + sensitive flag
  const masto = runAdapter('src/platforms/mastodon/capture.js', {
    id: '1122334455', account: { id: '42', acct: 'alice', username: 'alice', display_name: 'Alice' },
    content: '<p>Look at this!</p>', created_at: '2026-01-01T00:00:00Z', sensitive: true, spoiler_text: 'spoiler',
    media_attachments: [{ id: 'm1', type: 'image', url: 'https://files.mastodon.social/media/1.png', description: 'Mountain', meta: { original: { width: 1600, height: 900 } } }],
  }, 'mastodon.social');
  assert.equal(masto.user.username, 'alice@mastodon.social');
  assert.equal(masto.media[0].url, 'https://files.mastodon.social/media/1.png');
  assert.equal(masto.altText, 'Mountain');
  assert.equal(masto.sensitive, true);
});

test('clearAllHistory clears logs, posts, stats, finished jobs, leads, and problems without touching files or active work', async () => {
  const stores = {
    posts: new Map([['x:1', { id: 'x:1' }], ['reddit:2', { id: 'reddit:2' }]]),
    files: new Map([['sha-abc', { sha256: 'sha-abc', path: 'SaveX/X/alice/1.jpg' }]]),
    queue: new Map([
      ['k-active', { key: 'k-active', state: 'active' }],
      ['k-pending', { key: 'k-pending', state: 'pending' }],
      ['k-done', { key: 'k-done', state: 'done' }],
      ['k-dup', { key: 'k-dup', state: 'dup' }],
      ['k-err', { key: 'k-err', state: 'error' }],
    ]),
  };
  let jobs = [
    { id: 'j1', state: 'running' },
    { id: 'j2', state: 'queued' },
    { id: 'j3', state: 'done' },
    { id: 'j4', state: 'cancelled' },
    { id: 'j5', state: 'error' },
  ];
  let hunt = {
    phase: 'resting',
    round: 4,
    totals: { rounds: 4, seen: 200, fresh: 150, matches: 30 },
    usage: { day: '2026-12-13', ms: 90000 },
    lastRound: { at: 123, matches: 5 },
    lastStep: { label: 'X · Home feed' },
    note: 'Done for today',
  };
  const removedStorageKeys = [];
  const problems = ['12:00:00 failed @alice'];

  const db = {
    async clear(name) { stores[name].clear(); },
    async getAll(name) { return [...stores[name].values()]; },
    async del(name, key) { stores[name].delete(key); },
  };

  const res = await clearAllHistory({
    db,
    getJobs: async () => jobs,
    setJobs: async (next) => { jobs = next; },
    getHunt: async () => hunt,
    setHunt: async (patch) => { hunt = { ...hunt, ...patch }; },
    removeStorage: async (keys) => { removedStorageKeys.push(...keys); },
    clearProblems: () => { problems.length = 0; },
  });

  assert.deepEqual(res, { ok: true, queueCleared: 3, jobsCleared: 3 });
  assert.equal(stores.posts.size, 0, 'Library posts cleared');
  assert.equal(stores.files.size, 1, 'Duplicate hash index untouched');
  assert.deepEqual([...stores.queue.keys()], ['k-active', 'k-pending'], 'Only active/pending queue items remain');
  assert.deepEqual(jobs.map(j => j.id), ['j1', 'j2'], 'Only running/queued archive jobs remain');
  assert.deepEqual(removedStorageKeys, ['stats', 'leads', 'problems']);
  assert.equal(problems.length, 0);
  assert.deepEqual(hunt.totals, { rounds: 0, seen: 0, fresh: 0, matches: 0 });
  assert.equal(hunt.lastRound, null);
  assert.equal(hunt.lastStep, null);
  assert.equal(hunt.note, null);

  // Verify UI controls and wiring exist and never invoke chrome.downloads.removeFile
  const html = read('src/app/app.html');
  const appJs = read('src/app/app.js');
  const bgJs = read('src/background.js');
  assert.match(html, /id="libClearHistory"/);
  assert.match(html, /id="qClearHistory"/);
  assert.match(html, /id="clearHistory"/);
  assert.match(appJs, /#libClearHistory.*clearAllHistory/);
  assert.match(appJs, /#qClearHistory.*clearAllHistory/);
  assert.match(appJs, /#clearHistory.*clearAllHistory/);
  assert.match(bgJs, /async clearHistory\(/);
  assert.doesNotMatch(bgJs, /downloads\.removeFile/);
});

test('ddriveNode defaults to drive.xo.st and migrates legacy dd.xo.st', () => {
  assert.equal(DEFAULTS.ddriveNode, 'https://drive.xo.st');
  assert.equal(mergeDefaults({ ddriveNode: 'https://dd.xo.st' }).ddriveNode, 'https://drive.xo.st');
  assert.equal(mergeDefaults({ ddriveNode: 'https://dd.xo.st/' }).ddriveNode, 'https://drive.xo.st');
  assert.equal(mergeDefaults({ ddriveNode: 'https://my.selfhosted.drive' }).ddriveNode, 'https://my.selfhosted.drive');
});
