// Where media may be fetched from: the hosts the manifest grants (the sites and their media servers).
// Post data comes from web pages, and a script on one could make up a post that names any other server:
// downloads (background.js) and the Library's thumbnails (app.js) both go through this.
// (The offscreen document has no chrome.runtime.getManifest: it only uses the web-media rules below.)
const MEDIA_HOSTS = (globalThis.chrome?.runtime?.getManifest?.().host_permissions || [])
  .map(p => p.match(/^https:\/\/([^/]+)\//)?.[1]).filter(Boolean);

/** An empty address is allowed (nothing will be fetched); anything else must be https on a granted host. */
export function allowedMediaUrl(u) {
  if (!u) return true;
  let url;
  try { url = new URL(u); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return MEDIA_HOSTS.some(h => h.startsWith('*.') ? (host === h.slice(2) || host.endsWith(h.slice(1))) : host === h);
}

// ---------------------------------------------------------------- media from any site ("This page")
// Media found on any page the user asks SaveX to look at. Any public web server is allowed, never one on this
// computer or the local network (a page could name a router's or printer's address), and never YouTube, whose
// videos SaveX doesn't save.
const YOUTUBE = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|googlevideo\.com|ytimg\.com|youtubekids\.com)$/i;

/** Is this address on YouTube (the pages, the player's video servers or its pictures)? */
export function isYouTube(u) {
  try { return YOUTUBE.test(new URL(u).hostname); } catch { return false; }
}

function privateHost(host) {
  host = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.') && !host.includes(':')) return true;
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || a >= 224;
  }
  if (host.includes(':')) return host === '::1' || host === '::' || /^(fc|fd|fe8|fe9|fea|feb)/.test(host) || host.startsWith('::ffff:');
  return /^\d+$/.test(host) || /^0x/i.test(host);    // a whole address written as one number
}

/** An address of a photo, video or stream on a public web server (http or https), not YouTube. */
export function allowedWebMediaUrl(u) {
  if (!u) return true;
  let url;
  try { url = new URL(u); } catch { return false; }
  // A blob: address a page made (blob:https://site/…): read in that page when saved (background.js, pullFromTab).
  if (url.protocol === 'blob:') { try { url = new URL(u.slice(5)); } catch { return false; } }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
  return !privateHost(url.hostname) && !YOUTUBE.test(url.hostname);
}

/** The permission patterns for a whole site: the page's host and every host under its domain. A site often keeps
 *  its files on another host of its own (example.com's videos on files.example.com). */
export function siteOrigins(url) {
  let u;
  try { u = new URL(url); } catch { return []; }
  const parts = u.hostname.split('.');
  if (parts.length < 2 || /^[\d.]+$/.test(u.hostname) || u.hostname.includes(':')) return [u.origin + '/*'];
  // example.co.uk, example.com.au: three parts make the site; otherwise two.
  const n = parts.length > 2 && /^(co|com|net|org|gov|edu|ac|or|ne)$/.test(parts[parts.length - 2]) && parts[parts.length - 1].length === 2 ? 3 : 2;
  return [u.origin + '/*', `${u.protocol}//*.${parts.slice(-n).join('.')}/*`];
}
