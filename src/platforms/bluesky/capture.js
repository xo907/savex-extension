// Bluesky adapter, page side (MAIN world). Runs after src/capture/core.js; also used unchanged by
// the Android app's WebView.
//
// Bluesky's web app fetches ATProto JSON responses from /xrpc/app.bsky.feed.* (feeds, threads,
// profiles, searches). Each post carries its full-res CDN images, HLS video playlist, or Tenor GIF.
(() => {
  const NSFW_LABELS = new Set(['porn', 'sexual', 'nudity', 'graphic-media', 'nsfw']);
  const TENOR_RX = /^https:\/\/media\.tenor\.com\/[^\s]+\.(gif|mp4|webm)(?:[?#].*)?$/i;

  function mediaFromEmbed(embed, u) {
    if (!embed || typeof embed !== 'object') return [];
    const type = embed.$type || '';
    if (type.startsWith('app.bsky.embed.images') && Array.isArray(embed.images)) {
      return embed.images.map((img) => {
        const url = img.fullsize || img.thumb;
        if (!url || !/^https:\/\//.test(url)) return null;
        return {
          kind: 'image',
          url,
          assetId: u.assetId(url),
          w: img.aspectRatio?.width || 0,
          h: img.aspectRatio?.height || 0,
          thumb: img.thumb || url,
        };
      }).filter(Boolean);
    }
    if (type.startsWith('app.bsky.embed.video') && embed.playlist && /^https:\/\//.test(embed.playlist)) {
      const aid = embed.cid || (embed.playlist.match(/\/watch\/[^/]+\/([^/]+)\//) || [])[1] || u.assetId(embed.playlist);
      return [{
        kind: 'video',
        url: embed.playlist,
        stream: 'hls',
        assetId: aid,
        w: embed.aspectRatio?.width || 0,
        h: embed.aspectRatio?.height || 0,
        thumb: embed.thumbnail || null,
        poster: embed.thumbnail || null,
      }];
    }
    if (type.startsWith('app.bsky.embed.recordWithMedia')) {
      const own = mediaFromEmbed(embed.media, u);
      if (own.length) return own;
      const quoted = embed.record?.record;
      if (Array.isArray(quoted?.embeds)) {
        for (const e of quoted.embeds) {
          const qm = mediaFromEmbed(e, u);
          if (qm.length) return qm;
        }
      }
      return [];
    }
    if (type.startsWith('app.bsky.embed.record')) {
      const quoted = embed.record;
      if (Array.isArray(quoted?.embeds)) {
        for (const e of quoted.embeds) {
          const qm = mediaFromEmbed(e, u);
          if (qm.length) return qm;
        }
      }
      return [];
    }
    if (type.startsWith('app.bsky.embed.external') && embed.external?.uri && TENOR_RX.test(embed.external.uri)) {
      const url = embed.external.uri;
      return [{
        kind: 'gif',
        url,
        assetId: u.assetId(url),
        w: 0,
        h: 0,
        thumb: embed.external.thumb || url,
      }];
    }
    return [];
  }

  function altFromEmbed(embed) {
    if (!embed || typeof embed !== 'object') return '';
    if (Array.isArray(embed.images)) return embed.images.map(i => i.alt).filter(Boolean).join(' · ');
    if (embed.alt) return String(embed.alt);
    if (embed.media) return altFromEmbed(embed.media);
    return '';
  }

  window.SaveXCapture.register({
    platform: 'bluesky',
    requestRx: /\/xrpc\/app\.bsky\.(feed|actor|unspecced)\./,
    textHint: 'app.bsky.feed.post',

    postId(o) {
      if (typeof o.uri !== 'string' || !o.uri.startsWith('at://') || !o.uri.includes('/app.bsky.feed.post/')) return null;
      if (!o.author?.handle || o.record?.$type !== 'app.bsky.feed.post') return null;
      const rkey = o.uri.split('/').pop();
      return rkey ? `${o.author.did || o.author.handle}_${rkey}` : null;
    },

    normalize(o, u) {
      const rkey = o.uri.split('/').pop();
      const handle = o.author.handle;
      const did = o.author.did || '';
      const media = mediaFromEmbed(o.embed, u);
      const labels = (o.labels || []).map(l => String(l?.val || '').toLowerCase());
      const sensitive = labels.some(v => NSFW_LABELS.has(v));
      const isQuote = !!o.embed?.$type?.startsWith('app.bsky.embed.record');
      return {
        code: rkey,
        keys: [did && `${did}/${rkey}`, `${handle}/${rkey}`].filter(Boolean),
        url: `https://bsky.app/profile/${handle}/post/${rkey}`,
        user: {
          username: handle,
          pk: did,
          fullName: o.author.displayName || '',
          verified: false,
          pic: o.author.avatar || '',
        },
        caption: o.record?.text || '',
        takenAt: Date.parse(o.record?.createdAt || o.indexedAt || '') || 0,
        likeCount: o.likeCount ?? null,
        replyCount: o.replyCount ?? null,
        repostCount: o.repostCount ?? null,
        isReply: !!o.record?.reply,
        isQuote,
        sensitive,
        spoiler: false,
        overlayTitle: sensitive ? 'NSFW' : '',
        altText: altFromEmbed(o.embed),
        media,
      };
    },
  });
})();
