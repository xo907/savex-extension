# SaveX

A rule-based media downloader and archiver, built as a Chrome extension (Manifest V3). It supports Threads, Instagram, Facebook, X, Reddit, TikTok, Bluesky, Pinterest, Tumblr, Pixiv, ArtStation and Mastodon, and is built so more platforms can be added as plug-ins. On any other site it finds a page's photos, videos, sound and video streams for you to save (see [Any site](#any-site)).

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Pin the extension and click it (or press `Alt+Shift+T`) to open the side panel. It has three tabs: **Library** (what you've seen and saved, plus a box to paste a post link), **Creators** (save a whole profile) and **Auto** (save as you scroll, and find new posts). Settings sit behind the gear; the status chip at the top opens Downloads.
4. Open any supported site and scroll. Posts show up in the Library as you go.

## How it works

- **Capture.** `src/capture/core.js` runs in the page and reads the data the site already loads (server-rendered JSON plus API responses). The platform's adapter (`src/platforms/threads/capture.js`) picks out the posts. Nothing is scraped from the screen, so it gets full-resolution URLs, every carousel item, videos, and the sensitive-content flags.
- **Files** go to `Downloads/SaveX/<Platform>/<creator>/` by default. You can change the pattern in Settings, with tokens including `{platform}` and `{postType}` (`post` or `comment`).
- **Library** (side panel). Lists every post you've scrolled past, with filters for type, site (when multiple platforms are captured), NSFW and saved state, plus search. You can select posts and download them, block or allow a creator, tag one as NSFW, or start an archive.
- **On the feed.** Each post with media gets a **Save** button. Hover a post and press **D** to save it. Saved posts get a check mark. Where it goes:
  - **Reddit, X, Threads and Bluesky:** in the post's own action row, after Share. On X, profile `/media` grid tiles also get Save buttons, and quoted-tweet media, X Articles and HLS-only videos are captured.
  - **Instagram:** beside the bookmark (in any UI language), a round button on profile/tag/explore tiles, and a round button in the Reels, Stories and Highlights viewers (including HD `video_dash_manifest` Reels).
  - **Facebook:** left of the post's ⋯ (or on the photo/video corner), in the Reels and Stories viewers, on media-bearing comments, and with HD DASH video + audio muxing when progressive HD isn't served.
  - **TikTok:** on profile grids and in the For You / video / photo-slideshow viewer (with CDN mirror fallbacks and slideshow background audio).
  - **Threads:** photos, videos, carousels, GIFs, quoted media, and voice posts (`audio`).
  - **Pinterest, Tumblr, Pixiv, ArtStation & Mastodon:** original-resolution pins & boards (`i.pinimg.com/originals/`), Tumblr NPF photosets/videos/audio, Pixiv multi-page illustrations (`Referer`-authenticated), ArtStation 4K plates, and Mastodon/Fediverse media attachments.
  - **Settings → Save buttons on posts** chooses *Always*, *On hover* (only while you point at a post) or *Off*. **D** works either way, and **Shift+D** on X, Threads, Bluesky, Reddit or Mastodon saves the entire visible thread (media + `thread.html` & `thread.md` transcript).
- **Save from a link.** Paste one or more post links into the box at the top of the Library, or right-click a post link anywhere (or a post's own page) and choose **Save with SaveX**. This works like sharing a post to the Android app. The post opens in a minimized window just long enough to be read, and every photo and video in it is saved, whatever your Rules say. Share and short links such as `fb.watch`, `vm.tiktok.com` and `reddit.com/r/…/s/…` are followed to the post they lead to. If the site asks you to log in first, SaveX tells you.
- **Reddit videos, comments & external hosts.** Reddit keeps a video's sound in a separate file (both legacy `DASH_AUDIO_*` and modern `CMAF_AUDIO_*`); SaveX joins the two into one MP4 without re-encoding, and falls back to HLS streams when needed. Save buttons also appear on Reddit comments that include images (including comments with text + images) and on tall text+image posts, and linked **RedGIFs** videos and **Imgur** albums/images are resolved automatically.
- **Rules.** Auto-download, media types, skip text-only posts and replies, NSFW mode (everything / NSFW only / no NSFW), allow-list and block-list, caption keywords, minimum likes, maximum age and minimum image size.
- **Hunt mode.** Actively searches the sites you pick for posts that match your Rules (see below).
- **Archive.** Archives a creator's whole profile, optionally with their replies, filtered by media type and NSFW. **Only new posts** stops once it reaches posts you've already saved, which turns re-runs into quick incremental syncs.
- **Hidden Reddit posts & comments.** In **Creators**, select **Reddit** to either turn on **Find hidden posts & comments** when archiving or open **Browse hidden posts & comments** directly in the side panel (Seddit/Rosint-style). Curated/hidden Reddit profiles are auto-detected with a one-click **Hidden history** option right on the profile button. You can also archive subreddits (`r/<name>`), your Reddit **Saved / Upvoted** feeds (`me:saved`, `me:upvoted`), X **Bookmarks** (`i/bookmarks`), and Instagram **Saved** posts (`<user>/saved`). SaveX merges Reddit's profile & `author:` search with the Arctic Shift and PullPush public archives, resolves RedGIFs and Imgur albums, queues discovered media from both posts and comments, and optionally exports an offline searchable HTML viewer plus a JSON archive into `Downloads/SaveX/Reddit/<username>/`.
- **Viewer keyboard triage & quick folders.** Open any Library post in the Viewer to triage quickly with the keyboard: **S** save, **X** dismiss from Library, **N** tag creator NSFW, **B** block creator, and **1–5** to save straight into your customizable preset folders (Settings → File names → Quick-save folders).
- **Upgraded Offline Gallery with local `.sxe` unlock.** Settings → Advanced → **Offline gallery** generates a self-contained HTML viewer with platform/creator/type/NSFW/sort filters, full-text caption search, a lightbox viewer, and built-in client-side Web Crypto `.sxe` decryption so encrypted archives can be unlocked offline right in your browser.
- **Local duplicate folder cleaner.** Settings → Duplicates → **Find duplicates in a folder** scans any local folder with SHA-256 + 64-bit perceptual dHash, recommends the highest-resolution copy to keep, and lets you safely delete exact and visually similar duplicates.
- **Full portable backup (`.savex`).** Settings → Advanced → **Full portable backup (.savex)** exports and restores settings, saved creators, allow/block/NSFW lists, and your duplicate hash index in one file.
- **Archive button on profiles.** On any creator's profile, an **Archive with SaveX** button sits under the line with their name in the profile header (it can be turned off in Settings). Choose All media, Photos only or Videos only. It shows live progress while archiving, and becomes **Sync with SaveX** once the creator is saved. Opening the **Creators** tab on a profile also auto-fills that creator.
- **Saved creators.** One-click sync, Sync all, or auto-sync every N hours.
- **Live download progress.** Every file being saved shows a progress bar in **Activity**, with how much has arrived, the speed and the time left (or the amount so far, when the server doesn't give a size). It also says what SaveX is doing at each step: connecting, downloading, checking for duplicates, writing to your Downloads folder. If nothing new has arrived for 10 seconds, it says so and keeps trying, so you never have to guess whether it's still working.

## Any site

Everything above is for the twelve supported platforms. On **any other site** (news, blogs, shops, galleries, forums),
SaveX finds what the page has and lets you pick what to save:

- **Library → Find photos and videos on this page**, or right-click the page → *Find photos and videos on
  this page*. You see every photo, video, sound file and video stream, with sizes and lengths. Tick what you
  want, then press **Save**. Small pictures (icons, buttons) are hidden unless you ask for them.
- **Paste a link to any page** into the box at the top of the Library. SaveX opens it out of sight, scrolls it and starts its videos so everything loads, then shows what it found to pick from. (Links to posts on the six platforms are saved straight away, as before.)
- **View before saving.** The enlarge button on a tile (or a double-click) opens it big, in the panel: pictures fit,
  and a click shows them full size; videos and sound play, with picture-in-picture for a bigger player; arrow
  keys go to the next and previous. Select it or save it from there. HLS streams play through
  [hls.js](https://github.com/video-dev/hls.js) (`vendor/hlsjs`, Apache-2.0); DASH streams can't play in the
  panel, but save as usual. In the Library, a card's **View** button shows its post's photos and videos the same way.
- **Look through the whole page** scrolls the page for you and gathers what it finds on the way: a chat back to
  its first message (it starts at the bottom, so it scrolls up), a feed or gallery down to its end. Turn on
  **Follow Next pages** to also crawl multi-page galleries automatically across pagination links. Thumbnail URLs
  from common CDNs and CMS platforms (WordPress, Pinterest, Tumblr, Imgur, Wikimedia, Cloudflare, etc.) are
  automatically upgraded to full-resolution originals with seamless fallback.
- **Right-click a picture or video → Save with SaveX** saves just that one. For a player that streams its
  video, SaveX saves the stream it is playing.
- Files go to `Downloads/SaveX/Web/<site>/<date>_<page title>_<n>.<ext>`, and the page shows up in your
  Library like a post. Duplicate checks and [encryption](#encryption) work as usual.

**What it finds:** `<img>` and `<picture>` (the largest size in a `srcset`), `<video>` and `<audio>` and
their posters, big background pictures, links to media files, the page's share tags (`og:image`,
`og:video`) and structured data, and every stream the page's player loaded.

**Left out:** emoji, stickers, reactions and profile pictures, recognised by their class names (`emoji`,
`sticker`, `reaction`, `avatar`, …) or by an alt text that is only an emoji.

**Media only the page can read.** Some apps never give media a normal address. Telegram Web, for example,
downloads photos and videos over its own encrypted connection and shows them from `blob:` addresses, or from
`/stream/` addresses its own service worker answers. SaveX reads those inside the page itself, and the bytes
come back to SaveX in pieces, so duplicate checks and encryption still apply. The list shows a small preview
made in the page. Keep the tab open until they've saved. A pasted link can't do this, because its page
closes after reading.

**Telegram Web** (web.telegram.org, versions K and A): files are named after the open chat. Use **Look
through the whole page** to gather the whole chat. Photos come at the size Telegram showed them in the chat
(open one first for its full size), and a video that hasn't played yet isn't loaded, so play it for a moment.

**Telling what a file is.** Many addresses don't end in `.jpg` or `.mp4`. SaveX reads each file's first
bytes to tell what it really is: JPEG, PNG, GIF, WebP, AVIF, HEIC, BMP, TIFF and SVG pictures; MP4, MOV,
WebM, MKV, Ogg, AVI and FLV videos; MP3, AAC, M4A, Ogg, WAV and FLAC sound. A server that answers with a
web page instead is caught, and nothing is saved.

**Video streams.** Most players don't use a single file. They stream the video in pieces, as HLS (`.m3u8`)
or DASH (`.mpd`), often with the sound separate. SaveX takes the best quality, downloads its pieces, and
joins them, sound included, into one MP4 without re-encoding. HLS `.ts` pieces are converted with
[mux.js](https://github.com/videojs/mux.js) (`vendor/muxjs`, Apache-2.0). Streams that are protected (DRM,
or encrypted with a key) and live streams aren't saved, and up to 2 GB is joined at once. If a video
plays from a stream SaveX hasn't seen yet, play it for a few seconds, then press **Look again**.

**Sites that refuse SaveX.** Some sites only hand a file to their own page. Their videos sit behind a bot check
such as Cloudflare's, they only accept requests that come "from" the page, or they use signed links that
redirect to a separate file server with a token good for a few seconds. When a site refuses SaveX's own
request, SaveX gets the file through the page instead, using an open tab of it or opening it out of sight
until it's done. In order:

1. **A fresh link.** Signed links expire, so SaveX looks at the page again for the same file's current address.
2. **Streams** (HLS / DASH): the page asks for the playlist and every piece, the way its player does.
3. **Files:** SaveX has the page ask for the link and catches where it redirects to (for example
   `example.com/video/…` → `files.example.com/…`), then reads the file from there itself, with the usual progress bar
   and duplicate checks.
4. **The page reads the file itself**, for files on the page's own server.
5. **The browser's own downloader**, with the page as the Referer, as a last step. It sends the site's cookies
   and its bot-check pass like a tab does. Files saved this way skip the duplicate checks, and never happen for
   files that should be encrypted.

If every step fails, the error says what each one got, so you can see where it stopped.


**Permission.** SaveX may only look at a page you ask it to. Chrome's "active tab" covers the page you're
on, and Chrome asks once to let SaveX read files from that site, and from all of that site's own servers
(`example.com` and `*.example.com`), since a site often keeps its files on another host. If SaveX was allowed on
the page's address only, a file it needs from another of the site's servers is saved through the browser's
downloader, and its row in **Activity** gets an **Allow** button (**Retry** asks too) so SaveX can read it
itself next time. If you set SaveX to a specific site from the browser's extension menu, set it back to
**Ask** (or **On all sites**), or the browser won't show SaveX's request. **Settings → Any site** gives
SaveX every site at once. It then also finds streams from the moment a page opens, and the toolbar button
counts the photos and videos on each page. Without that permission, a photo or video whose server doesn't
let SaveX read it is still saved, as Chrome saves a link. It just skips the duplicate checks, and it can't
be encrypted.

**Not saved:** YouTube (its pages, its player and its embeds on other sites), anything protected with DRM,
and anything on your own computer or local network.

## Hunt mode

In the **Auto** tab, under **Find new posts**, pick one or more sites and turn on the switch. It opens a small separate window and works in rounds. Each round visits, on every site you picked:

1. **Home feed**
2. **Searches**: your keywords or #tags, a few per round, rotated. The same keywords are searched on every site (Instagram searches the matching hashtag page). "Newest first" works on Threads, X and Reddit.
3. **Links**: pages such as a custom feed, your Following feed, a tag page or a subreddit. A link is visited only if its site is picked. Links to unsupported sites are ignored.
4. **Discovered creators**: profiles of creators whose posts keep matching.

The round takes turns between sites (Threads feed, Reddit feed, Threads search, Reddit search…), so no one site is scrolled for long at a stretch. On each source it scrolls up to the depth you set. It moves on early once it only sees posts it has already seen ("stale"), so repeat rounds stay quick. Matches are saved using your **Rules**, including the on-device NSFW check, even if Auto-download is off (you can turn that off). Then it rests for a randomised interval before the next round.

- **Leads.** A creator becomes a lead after N matches during hunts. The hunt then checks their profile, and you can keep them, save their whole profile, or dismiss them from the Auto tab.
- **Pacing.** Pauses are randomised, there's a daily limit on scanning hours, and each source has a timeout so a stuck page can't stall a round. More sites means longer rounds; lower **Searches per round** if rounds run long.
- **Stopping.** Use the Stop button on the page, the toggle, or just close the hunt window.
- Leave the hunt window open behind your other windows. If it's minimized or fully hidden, the sites stop loading posts. The hunt restores it from minimized automatically and notifies you if it stalls.
- Automated browsing can still trigger a site's rate limits on your account, so keep the pace reasonable.

## Encryption

**Settings → Encryption** locks saved files with a password before they reach your disk. An encrypted file is
saved as `<name>.sxe` (`2024-05-01_abc_01.jpg.sxe`). Without the password it's unreadable, to other people and
to other apps on your computer. File and folder names stay readable.

1. **Set a password.** SaveX doesn't keep the password itself. It keeps a key made from it, which can lock
   files but can't be read back out. Nobody can recover a forgotten password, so write it down. If you change
   it, files you already encrypted still need the old one.
2. **Choose what's encrypted as it's saved:** *everything SaveX saves*, or *only these folders*. A folder is a
   path inside Downloads, such as `SaveX/Reddit/someone`, and it covers everything under it. A file path works
   too. The post info `.json` is encrypted under the same rules.
3. **Files already on your computer:** *Encrypt files already on my computer* → pick a folder, then tick the
   files and folders to encrypt (a folder means everything in it). Each file is written again as `name.sxe`.
   The original is deleted only after its encrypted copy has been read back and opened with the password.
   SaveX still recognizes these files as duplicates.

### Opening them: DDrive

Encrypted files are opened in a [DDrive](https://github.com/xo907/ddrive) dashboard, in your browser. Click an
`.sxe` file and type your SaveX password. Photos and videos show as usual, and **Download decrypted** gives
you the original. Right-click a folder and choose **Save SaveX files decrypted…** to decrypt a whole folder.
Decryption happens in your browser: the password never leaves your computer.

**Where to open them** (in Settings → Encryption) is the dashboard to use. It's **`https://drive.xo.st`** unless
you change it.

- **drive.xo.st** is a public DDrive node run by XO, the maker of SaveX, for SaveX users who don't run their own.
  **You need an account there first:** open it and make one. An account is 24 words with no name or password,
  and it is end-to-end encrypted, so the server can't read what's in it. Write the words down: they're the
  only way back in.
- Then either upload your `.sxe` files to your account, or open one straight from your computer with
  right-click → **Open an encrypted file…**, which uploads nothing.
- **Running DDrive yourself?** Put your own dashboard's address there instead.

The file format is described at the top of `src/lib/sxe.js` (AES-256-GCM in 1 MB chunks, with a key per file
from PBKDF2-SHA256 and HKDF). DDrive's `ddrive/web/sxe.js` reads it, so change the two together.

## Duplicate detection

Each file goes through up to four checks:

1. **Post and index.** The same item of the same post is never queued twice.
2. **CDN asset ID.** If the file name on Instagram's CDN matches something already saved, the file is skipped before it's downloaded.
3. **SHA-256** of the downloaded bytes, which catches exact copies.
4. **Perceptual hash** (64-bit dHash). This catches the same photo after it has been re-uploaded, resized, recompressed or converted from WebP to JPG. The tolerance is adjustable. Videos are compared by their cover frame.

**Settings → Index an existing folder…** hashes media you already have on disk so it won't be downloaded again.

## NSFW detection

A post counts as NSFW if any of these is true:
- Threads put its own sensitive-content screen on it (`media_overlay_info`)
- **the on-device image check flags it**
- it's marked as spoiler media (optional)
- you tagged its creator as NSFW
- its caption matches an NSFW keyword

### On-device image check

- Every captured photo (and each video's cover frame) is scanned with the [NSFWJS](https://github.com/infinitered/nsfwjs) MobileNetV2 model running on TensorFlow.js in the extension's offscreen page. It uses the GPU (WebGL) when available and falls back to the CPU.
- Images never leave your computer. The model ships inside the extension (`vendor/`, about 3.7 MB).
- It scans the 320px thumbnails, which are usually already in the browser cache. The first scan takes a few seconds while the model loads; after that it's about 50 ms per image on a GPU.
- The model outputs five probabilities per image: drawing, hentai, neutral, porn, sexy. A post's score is the highest `porn + hentai (+ sexy, optional)` across its images, compared against the threshold you set in **Rules**.
- Changing the threshold or the "suggestive" toggle re-scores posts instantly, with no re-scan needed.
- When a rule depends on NSFW ("NSFW only" or "No NSFW"), posts are scanned before the decision is made. Other posts are scanned in the background so the Library's NSFW filter works.
- Hover the **AI 87%** badge in the Library to see the class breakdown.
- It's a small model. Expect some false positives (skin-heavy beach or fitness photos) and misses (stylised art). Tune the threshold, and use NSFW creator tags for accounts you already know about.

Licenses: TensorFlow.js (Apache-2.0) and NSFWJS (MIT); see `vendor/`.

## If something isn't working

- **The status chip under the name** always says what's going on (Ready, Saving, Paused, Downloads stuck, Needs a restart, Chrome is blocking downloads). Click it to fix or see the problem.
- **Settings > Check for problems** tests each step of downloading on your computer, fixes what it can, and tells you what to change for the rest. "Technical report" holds details you can copy.
- **A failed file says why.** When a site refuses a file, the message lists each way SaveX tried and what it got. A file that needs your OK for one of the site's servers has an **Allow** button.
- **After updating the extension**, open Threads pages show a "Refresh this page" bar. If the panel says SaveX needs a restart, click Restart.
- Chrome's **"Ask where to save each file before downloading"** (Edge: "Ask me where to save each file before downloading") overrides extensions and holds every download for a dialog. SaveX warns only when a file has waited 25 seconds without a name, or after three cancelled downloads in a row, and the warning clears by itself once files save again.

## Project layout

| Path | What it is |
|---|---|
| `src/background.js` | Service worker: queue, duplicates, rules, hunt, archive, getting files through their page when a site refuses (shared by all platforms) |
| `src/app/` | Side panel UI |
| `src/capture/core.js` | Page-side capture core (shared; also used by the Android app) |
| `src/content/content.js` | Save buttons, auto-scrolling, toasts on supported sites (shared) |
| `src/platforms/registry.js` | The list of supported platforms and their URLs |
| `src/platforms/threads/`, `src/platforms/instagram/` | The Threads and Instagram adapters |
| `src/lib/` | Settings and rules, database, hashing, MP4 sound joining (`mux.js`), password encryption (`sxe.js`), video streams (`streams.js`), allowed hosts and site permissions (`hosts.js`) |
| `src/web/` | Any site: the page scan (`scan.js`) and the stream watcher used with *Any site* (`early.js`) |
| `android/` | The SaveX Android app: share a post to save it (see [android/README.md](android/README.md)) |

To add a platform, see [src/platforms/README.md](src/platforms/README.md).

## Upgrading from Threadsaver

Your library, download history, duplicate memory, saved creators and settings carry over automatically. New files go to `SaveX/Threads/…`. Files you saved before stay where they are, and SaveX still recognizes them as duplicates. If you had changed the folder pattern yourself, it's kept as is.

## Notes

- Files are saved inside your Downloads folder, using the filename templates in Settings.
- Threads' media links expire after a while. If a queued item fails with "link expired", open the post again and use **Retry failed**. On other sites, SaveX looks for a fresh link on the page by itself when one has expired.
- Archiving needs the profile to keep loading. Threads stops lazy-loading in hidden windows, so the archive runs in its own small window. If it stalls, you'll get a notification asking you to bring that window to the front.
- Only download content you have the right to keep, and respect creators' rights and Threads' terms.
