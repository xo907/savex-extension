// Tiny promise wrapper around IndexedDB. Shared by the service worker and the UI
// (both run on the extension origin, so they see the same database).

// The name predates the SaveX rename; keeping it keeps everyone's library and history.
const DB_NAME = 'threadsaver';
const DB_VERSION = 2;
let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (event.oldVersion < 1) {
        // Every post we have seen.
        const posts = db.createObjectStore('posts', { keyPath: 'id' });
        posts.createIndex('code', 'code');
        posts.createIndex('username', 'username');
        posts.createIndex('firstSeen', 'firstSeen');
        // Every file we have saved (or seeded from disk), keyed by content hash.
        const files = db.createObjectStore('files', { keyPath: 'sha256' });
        files.createIndex('assetId', 'assetId');
        files.createIndex('postId', 'postId');
        files.createIndex('username', 'username');
        // Download queue.
        const queue = db.createObjectStore('queue', { keyPath: 'key' });
        queue.createIndex('state', 'state');
        queue.createIndex('addedAt', 'addedAt');
      }
      if (event.oldVersion >= 1 && event.oldVersion < 2) migrateToPlatforms(req.transaction);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

// v1 -> v2: everything saved before SaveX supported several platforms came from Threads.
// Post ids become "threads:<id>" so they can never collide with another platform's ids.
function migrateToPlatforms(tx) {
  const ns = (id) => (id == null || String(id).includes(':') ? id : `threads:${id}`);
  const rewrite = (name, fix) => {
    const store = tx.objectStore(name);
    const all = store.getAll();
    all.onsuccess = () => {
      store.clear().onsuccess = () => { for (const rec of all.result) store.put(fix(rec)); };
    };
  };
  rewrite('posts', (p) => ({ ...p, id: ns(p.id), nativeId: p.nativeId || String(p.id).replace(/^threads:/, ''), platform: p.platform || 'threads' }));
  rewrite('files', (f) => ({ ...f, postId: ns(f.postId), platform: f.platform || (f.source === 'seed' ? null : 'threads') }));
  rewrite('queue', (q) => {
    const postId = ns(q.postId);
    return {
      ...q, postId, key: `${postId}_${q.index}`, platform: q.platform || 'threads',
      post: q.post ? { ...q.post, id: postId, platform: 'threads' } : q.post,
    };
  });
}

const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

async function store(name, mode = 'readonly') {
  const db = await openDB();
  return db.transaction(name, mode).objectStore(name);
}

export async function get(name, key) { return wrap((await store(name)).get(key)); }
export async function put(name, value) { return wrap((await store(name, 'readwrite')).put(value)); }
export async function del(name, key) { return wrap((await store(name, 'readwrite')).delete(key)); }
export async function getAll(name) { return wrap((await store(name)).getAll()); }
export async function count(name) { return wrap((await store(name)).count()); }
export async function clear(name) { return wrap((await store(name, 'readwrite')).clear()); }
export async function byIndex(name, index, value) { return wrap((await store(name)).index(index).getAll(value)); }
export async function firstByIndex(name, index, value) { return wrap((await store(name)).index(index).get(value)); }

export async function putMany(name, values) {
  if (!values.length) return;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, 'readwrite');
    const s = tx.objectStore(name);
    for (const v of values) s.put(v);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getMany(name, keys) {
  const db = await openDB();
  const s = db.transaction(name).objectStore(name);
  return Promise.all(keys.map(k => wrap(s.get(k))));
}

// Newest-first page of posts.
export async function recentPosts(limit = 400) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const out = [];
    const req = db.transaction('posts').objectStore('posts').index('firstSeen').openCursor(null, 'prev');
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur || out.length >= limit) return resolve(out);
      out.push(cur.value);
      cur.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

// Delete oldest posts that were never downloaded, keeping the store bounded.
export async function prunePosts(keep = 6000) {
  const total = await count('posts');
  if (total <= keep) return 0;
  let toDrop = total - keep;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    let dropped = 0;
    const tx = db.transaction('posts', 'readwrite');
    const req = tx.objectStore('posts').index('firstSeen').openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur || toDrop <= 0) return;
      if (!cur.value.savedCount) { cur.delete(); toDrop--; dropped++; }
      cur.continue();
    };
    tx.oncomplete = () => resolve(dropped);
    tx.onerror = () => reject(tx.error);
  });
}
