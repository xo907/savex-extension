// Stand-in for src/lib/db.js when the real panel is rendered for store screenshots (render.mjs):
// the same functions, answering from the sample library below instead of IndexedDB. Fictional accounts;
// the pictures are drawn in the page (stub-chrome.js), so nothing real or anyone else's appears.

const H = 3600e3, D = 24 * H, now = Date.now();
const u = (name) => ({ username: name, pic: `https://scontent.cdninstagram.com/sample/avatar/${name}.jpg` });
const img = (id, i = 0) => ({ index: i, kind: 'image', url: `https://scontent.cdninstagram.com/sample/${id}-${i}.jpg`, thumb: `https://scontent.cdninstagram.com/sample/${id}-${i}.jpg` });
const vid = (id) => ({ index: 0, kind: 'video', url: `https://scontent.cdninstagram.com/sample/${id}.mp4`, thumb: `https://scontent.cdninstagram.com/sample/${id}-0.jpg` });

const sample = [
  ['threads', 'aurora.lens', 'Northern lights over the fjord last night', [img('p1')], 2 * H, 2410, 1],
  ['instagram', 'studio.mare', 'Tide pools at golden hour', [img('p2'), img('p2', 1), img('p2', 2)], 5 * H, 18200, 3],
  ['reddit', 'citylights_daily', 'Rainy evening downtown', [vid('p3')], 8 * H, 931, 1],
  ['tiktok', 'slow.kitchen', 'Sunday bread, start to finish', [vid('p4')], 12 * H, 40200, 0],
  ['x', 'peaks_and_paths', 'Summit at sunrise', [img('p5')], 20 * H, 3120, 1],
  ['facebook', 'garden.notes', 'First blooms of the season', [img('p6'), img('p6', 1)], 1 * D, 512, 2],
  ['threads', 'aurora.lens', 'Long exposure, harbour lights', [img('p7')], 1.4 * D, 1880, 0],
  ['instagram', 'paper.and.ink', 'New sketchbook spread', [img('p8')], 2 * D, 7600, 1],
  ['reddit', 'oceanfloor', 'Kelp forest, 12 m down', [img('p9')], 2.5 * D, 2290, 0],
  ['tiktok', 'studio.mare', 'Wave timelapse', [vid('p10')], 3 * D, 15400, 1],
  ['threads', 'night.trains', 'Last train out', [img('p11')], 3.5 * D, 640, 0],
  ['instagram', 'peaks_and_paths', 'Ridge line in the fog', [img('p12'), img('p12', 1)], 4 * D, 9800, 2],
];

const posts = sample.map(([platform, user, caption, media, ago, likes, saved], n) => ({
  id: `${platform}:${1000 + n}`, platform, code: `S${1000 + n}`, user: u(user), username: user, caption, media,
  takenAt: now - ago, firstSeen: now - ago + 600e3, likeCount: likes, savedCount: saved, sensitive: false,
}));

export const queue = [
  { key: 'q1', postId: posts[3].id, platform: 'tiktok', username: 'slow.kitchen', code: posts[3].code, kind: 'video', index: 0, state: 'active', downloadId: 7, thumb: posts[3].media[0].thumb, addedAt: now - 20e3 },
  { key: 'q2', postId: posts[6].id, platform: 'threads', username: 'aurora.lens', code: posts[6].code, kind: 'image', index: 0, state: 'pending', thumb: posts[6].media[0].thumb, addedAt: now - 15e3 },
  { key: 'q3', postId: posts[8].id, platform: 'reddit', username: 'oceanfloor', code: posts[8].code, kind: 'image', index: 0, state: 'pending', thumb: posts[8].media[0].thumb, addedAt: now - 12e3 },
  { key: 'q4', postId: posts[1].id, platform: 'instagram', username: 'studio.mare', code: posts[1].code, kind: 'image', index: 1, state: 'done', note: 'SaveX/Instagram/studio.mare/2026-10-27_S1001_02.jpg', thumb: posts[1].media[1].thumb, addedAt: now - 300e3, doneAt: now - 240e3 },
  { key: 'q5', postId: posts[1].id, platform: 'instagram', username: 'studio.mare', code: posts[1].code, kind: 'image', index: 0, state: 'done', note: 'SaveX/Instagram/studio.mare/2026-10-27_S1001_01.jpg', thumb: posts[1].media[0].thumb, addedAt: now - 310e3, doneAt: now - 250e3 },
  { key: 'q6', postId: posts[0].id, platform: 'threads', username: 'aurora.lens', code: posts[0].code, kind: 'image', index: 0, state: 'dup', note: 'same file as 2026-10-26_S0912_01.jpg', thumb: posts[0].media[0].thumb, addedAt: now - 600e3, doneAt: now - 590e3 },
  { key: 'q7', postId: posts[5].id, platform: 'facebook', username: 'garden.notes', code: posts[5].code, kind: 'image', index: 0, state: 'done', note: 'SaveX/Facebook/garden.notes/2026-10-26_S1005_01.jpg', thumb: posts[5].media[0].thumb, addedAt: now - 900e3, doneAt: now - 880e3 },
];

export async function openDB() { return null; }
export async function recentPosts(limit = 400) { return posts.slice(0, limit); }
export async function getAll(name) { return name === 'posts' ? posts : name === 'queue' ? queue : []; }
export async function byIndex(name, index, value) { return (await getAll(name)).filter(x => x[index] === value); }
export async function firstByIndex(name, index, value) { return (await byIndex(name, index, value))[0]; }
export async function get(name, key) { return (await getAll(name)).find(x => (x.id ?? x.key ?? x.sha256) === key); }
export async function getMany(name, keys) { return Promise.all(keys.map(k => get(name, k))); }
export async function count(name) { return (await getAll(name)).length; }
export async function put() {}
export async function putMany() {}
export async function del() {}
export async function clear() {}
export async function prunePosts() {}
