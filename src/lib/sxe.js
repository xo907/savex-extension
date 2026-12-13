// Password encryption for saved files (".sxe"). DDrive's dashboard opens these in the browser
// (ddrive/web/sxe.js reads the same format; change the two together).
//
// A file is encrypted to <name>.sxe:
//
//   0   4   "SXE1"
//   4   1   format version (1)
//   5   1   chunk size, as a power of two (20 = 1 MiB)
//   6   4   PBKDF2 rounds, big-endian
//   10  16  password salt: made when the password is set, the same in every file sealed with it
//   26  16  file salt: new for every file
//   42  4   length of the sealed info that follows, big-endian
//   46  ..  sealed info: JSON {name, type, size} of the original file
//   ..  ..  the content in sealed chunks: each one chunk of the file plus a 16-byte tag
//
// The password is stretched once (PBKDF2-SHA256 with the password salt) into a base key, and each file
// gets its own AES-256-GCM key from that (HKDF-SHA256 with the file salt). Every seal is authenticated
// with bytes 0-45 as associated data. A chunk's nonce is its number (8 bytes) and a flag (4 bytes): 1 on
// the last chunk, so a cut-short file doesn't open; the info's nonce is all 0xff with flag 2.

const enc = new TextEncoder(), dec = new TextDecoder();
export const MAGIC = 'SXE1';
export const EXT = '.sxe';
const VERSION = 1, CHUNK_LOG = 20, HEAD = 46, TAG = 16;
export const ROUNDS = 600000;
const INFO = enc.encode('savex sxe1 file');

const u32 = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
const put32 = (b, at, v) => { b[at] = v >>> 24; b[at + 1] = v >>> 16; b[at + 2] = v >>> 8; b[at + 3] = v; };
export const hex = (b) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');

function nonce(index, flag) {
  const n = new Uint8Array(12);
  put32(n, 0, Math.floor(index / 2 ** 32)); put32(n, 4, index >>> 0); put32(n, 8, flag);
  return n;
}
const INFO_NONCE = (() => { const n = new Uint8Array(12).fill(0xff); put32(n, 8, 2); return n; })();

/** The base key a password makes with this salt (non-extractable, only good for making file keys). */
export async function baseKey(password, salt, rounds = ROUNDS) {
  const pw = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, pw, 256);
  return crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
}

const fileKey = (base, fileSalt) => crypto.subtle.deriveKey(
  { name: 'HKDF', hash: 'SHA-256', salt: fileSalt, info: INFO }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

/** Encrypts a Blob. `key` is {base, salt, rounds} as kept by keyStore. Returns a Blob of the .sxe file. */
export async function encryptBlob(blob, key, name, type = blob.type) {
  const fileSalt = crypto.getRandomValues(new Uint8Array(16));
  const k = await fileKey(key.base, fileSalt);
  const head = new Uint8Array(HEAD);
  head.set(enc.encode(MAGIC), 0);
  head[4] = VERSION; head[5] = CHUNK_LOG;
  put32(head, 6, key.rounds); head.set(key.salt, 10); head.set(fileSalt, 26);
  const info = enc.encode(JSON.stringify({ name, type: type || '', size: blob.size }));
  put32(head, 42, info.length + TAG);
  const aad = head;
  const parts = [head, new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: INFO_NONCE, additionalData: aad }, k, info))];
  const chunk = 1 << CHUNK_LOG, count = Math.max(1, Math.ceil(blob.size / chunk));
  for (let i = 0; i < count; i++) {
    const plain = await blob.slice(i * chunk, (i + 1) * chunk).arrayBuffer();
    parts.push(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce(i, i === count - 1 ? 1 : 0), additionalData: aad }, k, plain)));
  }
  return new Blob(parts, { type: 'application/octet-stream' });
}

/** The parts of an .sxe file's header, or null if it isn't one. */
export function readHead(bytes) {
  if (bytes.length < HEAD || dec.decode(bytes.subarray(0, 4)) !== MAGIC || bytes[4] !== VERSION) return null;
  return { rounds: u32(bytes, 6), salt: bytes.slice(10, 26), fileSalt: bytes.slice(26, 42), infoLen: u32(bytes, 42), chunkLog: bytes[5] };
}

/** Decrypts an .sxe Blob with a base key (see baseKey). Returns {info, blob}; throws if the key is wrong. */
export async function decryptBlob(file, base) {
  const head = new Uint8Array(await file.slice(0, HEAD).arrayBuffer());
  const h = readHead(head);
  if (!h) throw new Error('Not a SaveX encrypted file');
  const k = await fileKey(base, h.fileSalt);
  let info;
  try {
    const sealed = await file.slice(HEAD, HEAD + h.infoLen).arrayBuffer();
    info = JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: INFO_NONCE, additionalData: head }, k, sealed)));
  } catch { throw Object.assign(new Error('Wrong password'), { wrongKey: true }); }
  const step = (1 << h.chunkLog) + TAG, start = HEAD + h.infoLen;
  const count = Math.max(1, Math.ceil((file.size - start) / step)), parts = [];
  for (let i = 0; i < count; i++) {
    const sealed = await file.slice(start + i * step, start + (i + 1) * step).arrayBuffer();
    parts.push(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(i, i === count - 1 ? 1 : 0), additionalData: head }, k, sealed)));
  }
  return { info, blob: new Blob(parts, { type: info.type || '' }) };
}

// ---------------------------------------------------------------- the key, kept on this computer
// The password itself is never kept. What is kept is the base key it makes, as a non-extractable
// CryptoKey in the extension's IndexedDB: it can seal new files but can't be read out or turned back
// into the password. The offscreen page (which saves files) and the side panel both see it.
const DB = 'savex-encryption';
function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('keys');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction('keys', mode);
      const req = fn(t.objectStore('keys'));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = t.onabort = () => reject(t.error);
    });
  } finally { db.close(); }
}
export const keyStore = {
  /** {base, salt, rounds, setAt} or undefined */
  get: () => tx('readonly', s => s.get('current')),
  async set(password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const base = await baseKey(password, salt, ROUNDS);
    const key = { base, salt, rounds: ROUNDS, setAt: Date.now() };
    await tx('readwrite', s => s.put(key, 'current'));
    return key;
  },
  /** Is this the password the kept key was made from? */
  async check(password) {
    const key = await keyStore.get();
    if (!key) return false;
    const probe = await encryptBlob(new Blob(['check']), key, 'check');
    try { await decryptBlob(probe, await baseKey(password, key.salt, key.rounds)); return true; } catch { return false; }
  },
  clear: () => tx('readwrite', s => s.delete('current')),
};

// ---------------------------------------------------------------- which files are encrypted
const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/^downloads\//i, '').toLowerCase();

/** Should a file saved at `path` (relative to the Downloads folder) be encrypted under these settings? */
export function wantsEncryption(path, e) {
  if (!e?.enabled) return false;
  if (e.scope === 'all') return true;
  const p = normPath(path);
  return (e.folders || []).some(f => { const n = normPath(f); return n && (p === n || p.startsWith(n + '/')); });
}
