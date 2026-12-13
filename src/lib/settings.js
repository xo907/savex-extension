// Settings, rules evaluation and filename templating shared by the service worker and UI.
import { PLATFORMS, platformOf, DEFAULT_PLATFORM } from '../platforms/registry.js';

// Folder patterns from before SaveX; anyone still on these moves to the new layout.
const LEGACY_TEMPLATES = ['Threads/{username}/{date}_{code}_{index}', 'Threads/Archive/{username}/{date}_{code}_{index}'];
const LEGACY_DDRIVE_NODES = ['https://dd.xo.st', 'http://dd.xo.st', 'dd.xo.st'];

export const DEFAULTS = {
  // Rules (apply to the live feed)
  autoDownload: false,
  kinds: { image: true, video: true, gif: true },
  skipTextOnly: true,
  skipReplies: false,
  nsfwMode: 'any',            // 'any' | 'only' | 'exclude'
  spoilerIsNsfw: true,        // treat "spoiler" media as NSFW
  nsfwUsers: [],              // creators you tag as NSFW; all their posts count as NSFW
  nsfwKeywords: ['nsfw', '18+', 'onlyfans', 'lewd'],
  // On-device image classifier (NSFWJS MobileNetV2, runs locally in the offscreen document)
  ai: { enabled: true, threshold: 0.6, countSexy: true },
  userMode: 'all',            // 'all' | 'allow' (allow-list only)
  allowUsers: [],
  blockUsers: [],
  includeKeywords: [],
  excludeKeywords: [],
  minLikes: 0,
  maxAgeDays: 0,              // 0 = no limit
  minSidePx: 0,               // skip images smaller than this on their longest side

  // Files
  feedTemplate: 'SaveX/{platform}/{username}/{date}_{code}_{index}',
  archiveTemplate: 'SaveX/{platform}/{username}/{date}_{code}_{index}',
  sidecarJson: false,
  webpToJpg: false,
  // Finished downloads are taken off Chrome's download list (chrome://downloads), which would otherwise keep
  // every saved file's name, creator folder and source address. The files themselves stay.
  cleanDownloadList: true,
  concurrency: 3,

  // Password encryption of saved files (lib/sxe.js). 'all' = everything SaveX saves; 'folders' = only
  // files under these paths (relative to Downloads, e.g. "SaveX/Reddit/someone"), a file path also works.
  encryption: { enabled: false, scope: 'folders', folders: [] },
  // The DDrive dashboard that opens encrypted files: drive.xo.st, or the address of your own.
  ddriveNode: 'https://drive.xo.st',

  // De-duplication
  dedupeAsset: true,
  dedupeSha: true,
  dedupePerceptual: true,
  perceptualThreshold: 6,     // max differing bits of 64 (0 = identical look)

  // Hunt mode: actively crawl sources for posts that match the Rules
  hunt: {
    enabled: false,
    platforms: [],            // which sites the hunt visits; each round takes turns between them
    sources: { feed: true, searches: true, links: true, leads: true },
    queries: [],              // keywords / #tags to search
    links: [],                // pages on any supported site: custom feeds, tag pages, subreddits…
    recent: true,             // ask search for newest results
    queriesPerRound: 3,
    depth: 15,                // screens to scroll per source
    restMin: 15,              // pause between rounds (randomised ±25%)
    maxHoursPerDay: 4,        // daily scanning budget (0 = unlimited)
    autoSave: true,           // download matches even if feed auto-download is off
    leadMinHits: 2,           // creators with this many matches become leads
    leadScan: 30,             // posts to check on a lead's profile
    inTab: false,             // pinned tab instead of a separate window
  },

  // Saved creators auto-sync
  sync: { enabled: false, intervalHours: 6, kinds: { image: true, video: true, gif: true }, background: true },
  savedCreators: [],          // [{ platform, username, lastSync, kinds }]

  // Archive defaults
  archiveForeground: false,
  closeArchiveTab: true,

  notifications: true,
  blurNsfw: true,

  // On-page buttons (src/content/content.js reads these straight from storage)
  saveButtons: 'always',      // Save button on each post: 'always' | 'hover' (when you point at the post) | 'off'
  archiveButton: true,        // Archive button in a creator's profile header
  // Quick-save preset folders (keys 1-5 in the built-in Viewer triage mode)
  quickFolders: ['SaveX/Favorites', 'SaveX/Inspo', 'SaveX/Ref', 'SaveX/Memes', 'SaveX/Archive'],
};

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return mergeDefaults(settings || {});
}

export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = mergeDefaults({ ...current, ...patch });
  await chrome.storage.local.set({ settings: next });
  return next;
}

// Fills in anything missing (older saved settings, or an out-of-date service worker).
export function mergeDefaults(s) {
  const out = { ...DEFAULTS, ...s };
  out.kinds = { ...DEFAULTS.kinds, ...(s.kinds || {}) };
  out.hunt = { ...DEFAULTS.hunt, ...(s.hunt || {}) };
  if (LEGACY_TEMPLATES.includes(out.feedTemplate)) out.feedTemplate = DEFAULTS.feedTemplate;
  if (LEGACY_TEMPLATES.includes(out.archiveTemplate)) out.archiveTemplate = DEFAULTS.archiveTemplate;
  if (LEGACY_DDRIVE_NODES.includes(String(out.ddriveNode || '').trim().replace(/\/+$/, '').toLowerCase())) {
    out.ddriveNode = DEFAULTS.ddriveNode;
  }
  out.savedCreators = (out.savedCreators || []).map(c => ({ platform: DEFAULT_PLATFORM, ...c }));
  out.hunt.sources = { ...DEFAULTS.hunt.sources, ...(s.hunt?.sources || {}) };
  // Hunt used to visit one site (hunt.platform): keep hunting that one.
  if (!Array.isArray(s.hunt?.platforms)) out.hunt.platforms = s.hunt?.platform ? [s.hunt.platform] : [];
  delete out.hunt.platform;
  out.hunt.platforms = out.hunt.platforms.filter(id => PLATFORMS[id]);
  if (!s.hunt && s.watch?.enabled) { // migrate the old Watch mode
    Object.assign(out.hunt, { enabled: true, restMin: s.watch.intervalMin || 15, depth: s.watch.pages || 6 });
  }
  delete out.watch;
  out.sync = { ...DEFAULTS.sync, ...(s.sync || {}) };
  out.sync.kinds = { ...DEFAULTS.sync.kinds, ...(s.sync?.kinds || {}) };
  out.ai = { ...DEFAULTS.ai, ...(s.ai || {}) };
  out.encryption = { ...DEFAULTS.encryption, ...(s.encryption || {}) };
  return out;
}

const norm = (u) => String(u || '').trim().replace(/^@/, '').toLowerCase();
const hasAny = (text, words) => {
  const t = text.toLowerCase();
  return words.some(w => w && t.includes(String(w).toLowerCase()));
};

// Highest NSFW probability across a post's images, or null if it hasn't been scanned.
// post.ai.items holds per-image class probabilities: { drawing, hentai, neutral, porn, sexy }.
export function aiScore(post, s) {
  const items = post.ai?.items?.filter(Boolean);
  if (!items?.length) return null;
  let best = 0;
  for (const p of items) best = Math.max(best, p.porn + p.hentai + (s.ai?.countSexy ? p.sexy : 0));
  return best;
}

// Does this post need an image scan before the given NSFW mode can be decided?
export function needsAi(post, s, mode = s.nsfwMode) {
  return !!s.ai?.enabled && mode !== 'any' && !!post.media?.length && !post.ai;
}

export function isNsfw(post, s) {
  if (post.sensitive) return true;
  if (s.ai?.enabled) {
    const score = aiScore(post, s);
    if (score != null && score >= s.ai.threshold) return true;
  }
  if (s.spoilerIsNsfw && post.spoiler) return true;
  if (s.nsfwUsers.map(norm).includes(norm(post.user?.username))) return true;
  if (s.nsfwKeywords.length && hasAny(post.caption || '', s.nsfwKeywords)) return true;
  return false;
}

// Returns { ok, reason, media } where media is the subset of post.media to download.
export function evaluate(post, s, { kinds = s.kinds, ignoreUserLists = false } = {}) {
  const user = norm(post.user?.username);
  if (!ignoreUserLists) {
    if (s.blockUsers.map(norm).includes(user)) return { ok: false, reason: 'blocked user' };
    if (s.userMode === 'allow' && !s.allowUsers.map(norm).includes(user)) return { ok: false, reason: 'not on allow-list' };
  }
  if (!post.media?.length) return { ok: !s.skipTextOnly, reason: 'text only', media: [] };
  if (s.skipReplies && post.isReply) return { ok: false, reason: 'reply' };

  const nsfw = isNsfw(post, s);
  if (s.nsfwMode === 'only' && !nsfw) return { ok: false, reason: 'not NSFW' };
  if (s.nsfwMode === 'exclude' && nsfw) return { ok: false, reason: 'NSFW' };

  const caption = post.caption || '';
  if (s.includeKeywords.length && !hasAny(caption, s.includeKeywords)) return { ok: false, reason: 'missing keyword' };
  if (s.excludeKeywords.length && hasAny(caption, s.excludeKeywords)) return { ok: false, reason: 'excluded keyword' };
  if (s.minLikes && (post.likeCount ?? 0) < s.minLikes) return { ok: false, reason: 'too few likes' };
  if (s.maxAgeDays && post.takenAt && Date.now() - post.takenAt > s.maxAgeDays * 864e5) return { ok: false, reason: 'too old' };

  const media = post.media
    .map((m, index) => ({ ...m, index }))
    .filter(m => kinds[m.kind] !== false)
    .filter(m => !s.minSidePx || m.kind !== 'image' || Math.max(m.w || 0, m.h || 0) === 0 || Math.max(m.w, m.h) >= s.minSidePx);
  if (!media.length) return { ok: false, reason: 'media type filtered' };
  return { ok: true, media, nsfw };
}

const pad = (n, l = 2) => String(n).padStart(l, '0');
const clean = (s) => String(s)
  .replace(/[\u0000-\u001f<>:"\\|?*]+/g, '')
  .replace(/[\/]+/g, '-')
  .replace(/\s+/g, ' ')
  .replace(/^[.\s]+|[.\s]+$/g, '')
  .slice(0, 80);

export function renderFilename(template, post, item, ext) {
  const d = new Date(post.takenAt || Date.now());
  const tokens = {
    platform: platformOf(post.platform).name,
    username: post.user?.username || 'unknown',
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`,
    year: d.getFullYear(),
    month: pad(d.getMonth() + 1),
    code: post.code,
    id: post.id,
    index: item.index === 'meta' ? 'meta' : pad((item.index ?? 0) + 1),
    type: item.kind || 'meta',
    postType: post.isReply ? 'comment' : 'post',
    caption: (post.caption || '').split('\n')[0].slice(0, 40) || 'untitled',
    nsfw: item.nsfw ? 'nsfw' : 'sfw',
  };
  const path = template
    .split('/')
    .map(seg => clean(seg.replace(/\{(\w+)\}/g, (m, k) => (k in tokens ? String(tokens[k]) : m))))
    .filter(Boolean)
    .join('/');
  return `${path || 'SaveX/' + post.code}.${ext}`;
}

export function extFor(mime, kind, url) {
  const map = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
    // (from any site: told from the file's own bytes in the offscreen document)
    'image/avif': 'avif', 'image/bmp': 'bmp', 'image/tiff': 'tif', 'image/svg+xml': 'svg', 'video/x-matroska': 'mkv', 'video/ogg': 'ogv', 'video/x-msvideo': 'avi',
    'video/x-flv': 'flv', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/flac': 'flac', 'audio/webm': 'weba' };
  if (map[mime]) return map[mime];
  const m = (url || '').match(/\.([a-z0-9]{3,4})(\?|$)/i);
  if (m) return m[1].toLowerCase();
  return kind === 'video' ? 'mp4' : kind === 'audio' ? 'mp3' : 'jpg';
}
