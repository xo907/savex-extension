// SaveX needs a key. The key comes from the website (KEY_PAGE); entering it here activates it with the
// key server, which answers with a licence it has signed. The licence is checked here with PUBLIC_KEY
// (Web Crypto, ECDSA P-256), is tied to this browser (a random install id), and works offline until it
// expires (30 days); it's renewed about once a day, which is also how a revoked key stops working.
// See license-server/README.md.

// ---- set these for your site (the README says where each comes from) --------------------------------
export const LICENSE_SERVER = 'https://keys.xo.st';
export const KEY_PAGE = 'https://xo.st/keys/';
const PUBLIC_KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE6v84QGnkymXY/ake/SWzcq2zv3LzlhxmHVj+9ycYkpjyx+7bvq19t+VD2K6eAfSYd3fIJzj0Yj0halDl7S6AVQ=='; // from "node admin.js init" on the server
// -----------------------------------------------------------------------------------------------------

/** Renewed when less than this much of the licence is left (or at most once a day otherwise). */
const RENEW_WHEN_LEFT_MS = 20 * 86400e3;

let current = null; // the checked licence's contents, or null

async function installId() {
  const { installId: id } = await chrome.storage.local.get('installId');
  if (id) return id;
  const made = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
  await chrome.storage.local.set({ installId: made });
  return made;
}

const fromB64 = (s, url) => Uint8Array.from(atob(url ? s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4) : s), c => c.charCodeAt(0));

/** The licence's contents if it's signed by the key server, for this browser, and not expired; else null. */
async function check(licence) {
  if (!PUBLIC_KEY || typeof licence !== 'string') return null;
  try {
    const [body, sig] = licence.split('.');
    const key = await crypto.subtle.importKey('spki', fromB64(PUBLIC_KEY), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromB64(sig, true), new TextEncoder().encode(body));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(fromB64(body, true)));
    return p.v === 1 && p.install === (await installId()) && p.exp * 1000 > Date.now() ? p : null;
  } catch {
    return null;
  }
}

/** Reads and checks the stored licence (at start). */
export async function loadLicense() {
  const { license } = await chrome.storage.local.get('license');
  current = await check(license?.licence);
  return status();
}

/** SaveX may be used: a valid licence, not yet expired. */
export function licensed() {
  return !!current && current.exp * 1000 > Date.now();
}

export function status() {
  return {
    licensed: licensed(),
    configured: !!PUBLIC_KEY,
    tier: current?.tier || null,
    keyEnd: current?.key || null,            // the key's last 5 characters, to recognise it
    until: current ? current.exp * 1000 : null,
    keyExpires: current?.keyExp ? current.keyExp * 1000 : null,
    keyPage: KEY_PAGE,
  };
}

async function call(path, data) {
  let res;
  try {
    res = await fetch(LICENSE_SERVER + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), credentials: 'omit', cache: 'no-store' });
  } catch {
    return { offline: true, error: 'The key server can\'t be reached. Check your connection and try again.' };
  }
  const json = await res.json().catch(() => ({}));
  return res.ok ? json : { error: json.error || `The key server answered with an error (${res.status}).`, code: json.code };
}

/** Activates [key] in this browser. Returns status(), or { error }. */
export async function activate(key) {
  if (!PUBLIC_KEY) return { error: 'This copy of SaveX isn\'t set up for keys yet (PUBLIC_KEY in src/lib/license.js).' };
  const r = await call('/v1/activate', { key: String(key || '').trim(), install: await installId() });
  if (r.error) return { error: r.error };
  const p = await check(r.licence);
  if (!p) return { error: 'The key server\'s answer couldn\'t be checked. Is this the right SaveX for that website?' };
  await chrome.storage.local.set({ license: { key: String(key).trim().toUpperCase(), licence: r.licence, checkedAt: Date.now() } });
  current = p;
  return status();
}

/**
 * Renews the licence when it's due: about once a day, or soon when it's running out. A key the server
 * says is revoked, expired or no longer on this browser locks SaveX at once; no connection changes nothing
 * (the licence keeps working until it expires).
 */
export async function renewIfDue({ force = false } = {}) {
  const { license } = await chrome.storage.local.get('license');
  if (!license?.key) return status();
  const left = current ? current.exp * 1000 - Date.now() : 0;
  if (!force && current && left > RENEW_WHEN_LEFT_MS && Date.now() - (license.checkedAt || 0) < 86400e3) return status();
  const r = await call('/v1/check', { key: license.key, install: await installId() });
  if (r.offline) return status();
  if (r.error) {
    if (['revoked', 'expired', 'not-active', 'unknown'].includes(r.code)) {
      await chrome.storage.local.remove('license');
      current = null;
    }
    return { ...status(), error: r.error };
  }
  const p = await check(r.licence);
  if (p) {
    await chrome.storage.local.set({ license: { ...license, licence: r.licence, checkedAt: Date.now() } });
    current = p;
  }
  return status();
}

/** Takes the key off this browser (and frees its place on the key, so it can be used elsewhere). */
export async function deactivate() {
  const { license } = await chrome.storage.local.get('license');
  if (license?.key) await call('/v1/deactivate', { key: license.key, install: await installId() });
  await chrome.storage.local.remove('license');
  current = null;
  return status();
}
