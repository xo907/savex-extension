# Platform adapters

SaveX is one shared core plus a small adapter per platform. The core handles everything that doesn't care where media came from:
- the download queue
- duplicate detection
- rules and the NSFW check
- the library, hunt, archive and UI

An adapter only knows how to find and read posts on its site.

## Files for a platform

| File | Runs in | Job |
|---|---|---|
| `registry.js` (one entry) | Service worker and panel | Name, URL patterns, and how to build post, profile, replies and search links |
| `<id>/capture.js` | Page, MAIN world (also the Android WebView) | Recognizes post objects in the data the page loads and converts them to the common post format |
| `<id>/page.js` | Page, isolated world | Tells the shared content script where posts are in the page and which post each one is, for the Save button |

Then add two `content_scripts` entries in `manifest.json`:
- the MAIN-world entry: `src/capture/core.js` followed by `<id>/capture.js`
- the isolated entry: `<id>/page.js` followed by `src/content/content.js`

Add the site's media CDN hosts to `host_permissions`.

## `capture.js` contract

```js
window.SaveXCapture.register({
  platform: 'instagram',          // registry id
  requestRx: /\/graphql\//,       // network requests that carry post data
  textHint: 'taken_at',           // cheap substring check before JSON.parse
  postId(obj)  { return isPost(obj) ? nativeId : null; },
  normalize(obj, util) { return post; },
});
```

`util` offers `bestImage`, `thumbImage`, `bestVideo`, `assetId` and `findUrl`. The core namespaces ids itself (`instagram:<nativeId>`) and sets `platform`.

A site that splits a post over many fragments (Facebook) can register `scan(doc, send, util)` instead of `postId`/`normalize`. It sees each whole parsed document and calls `send(nativeId, post)`; it may send a post again when a later fragment completes it, and the core passes it on only when it changed. A site that sends no data at all (logged-out X) can read posts from the page: `register()` returns `{ send(nativeId, post) }` for that. A platform whose media servers need the site's cookies and Referer declares `mediaFetch` in `registry.js`. A media item may carry `audioUrl` when the site keeps a video's sound in a separate file (Reddit). The extension (`src/lib/mux.js`) and the Android app (`Mux.kt`) join the two.

A post may also list `keys`: other ids the page shows for it (a photo's or video's id), which the Save button accepts too.

The `post` returned by `normalize` looks like this:

```js
{
  code, url,                                   // shortcode and permalink
  user: { username, pk, fullName, verified, pic },
  caption, takenAt /* ms */, likeCount, replyCount, repostCount,
  isReply, isQuote, sensitive, spoiler, altText,
  media: [{ kind: 'image' | 'video' | 'gif', url, assetId, w, h, thumb, poster? }],
}
```

## `page.js` contract

```js
globalThis.SaveXPage = {
  platform: 'instagram',
  postSelector: 'article',         // outer element of each post
  isNested: (el) => false,         // true for posts embedded inside another post
  keyOf: (el) => shortcode,        // must equal `code` from capture.js
  profileOf: (location) => username or null,  // enables the Archive button on profiles
  profileAnchor: (username) => el, // the profile's name; the Archive button goes under the whole line it sits on
  profileAnchorExact: false,       //   true: right after that element itself, not under its line
  // Optional placement hooks:
  saveBeside: (el) => element,     // the Save button sits just left of this element (e.g. the post's ⋯ or bookmark)
  clearTopRight: true,             // otherwise keep it left of whatever buttons sit in the post's top-right corner
  saveInRow: (el) => element,      // or insert it into the post's action row right after this element (may be in a shadow root)
  rowButtonClass: '…',             //   …wearing the site's own button classes ('ts-icononly' for a row of bare icons),
  rowButtonStyle: '…',             //   …and this inline style. Either may be a function of the element it follows.
  saveBelow: (el) => element,      // or put it in this element's bottom-right corner (when the top bar can't be seen into)
  railAnchor: (location) => el,    // reels viewers: the Like button; a round Save button sits above it
  railCode: (location) => code,    //   the post on screen, when the address doesn't name it (TikTok's For You)
  railOnly: (el) => true,          //   this post is served by the round button: no button on the post itself
  matchPost: (el, posts) => post,  // recognise a post with no usable link (e.g. by author and text)
};
```

Links to single posts (for **Save from a link**) are recognized by `parsePostLink()` in `registry.js`, using the same link rules as `Platforms.kt` in the Android app.

## Native apps

`src/capture/core.js` and every `<id>/capture.js` have no `chrome.*` dependencies. The Android app loads the post in a WebView, injects both files, and receives posts through `window.SaveXNative.postMessage(json)` when it defines that bridge. Fixing an adapter therefore fixes the extension and the app together.
