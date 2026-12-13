// TikTok adapter, page side (MAIN world). Runs after src/capture/core.js; also used unchanged by
// the Android app's WebView.
//
// TikTok's posts ("items") come in the page's own data: a video's page has it in
// <script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">, feeds load it from /api/…/item_list/.
// An item is either a video or a photo post (imagePost: several pictures).
(() => {
  const num = (a, b) => { const v = a ?? b; return v == null || v === '' ? null : Number(v); };

  // Highest quality H.264 file (plays everywhere); any codec if that's all there is.
  // Keeps a second CDN mirror as fallbackUrl in case the first edge returns 403/410.
  function bestVideo(v) {
    const options = (v.bitrateInfo || []).map(b => {
      const urls = (b.PlayAddr?.UrlList || []).filter(u => typeof u === 'string' && /^https:\/\//.test(u));
      return {
        url: urls[0], fallbackUrl: urls[1] || undefined,
        w: b.PlayAddr?.Width || 0, h: b.PlayAddr?.Height || 0,
        rate: b.Bitrate || 0, h264: !/265|hvc|hev|bytevc1/i.test(b.CodecType || ''),
      };
    }).filter(o => o.url);
    const pick = (list) => list.sort((a, b) => (b.w * b.h - a.w * a.h) || (b.rate - a.rate))[0];
    const best = pick(options.filter(o => o.h264)) || pick(options);
    if (best) return best;
    const raw = v.playAddr || v.downloadAddr; // downloadAddr carries TikTok's watermark
    if (!raw) return null;
    const urls = typeof raw === 'string' ? [raw] : (raw.urlList || []).filter(Boolean);
    return urls[0] ? { url: urls[0], fallbackUrl: urls[1] || undefined, w: v.width || 0, h: v.height || 0 } : null;
  }

  function mediaOf(o) {
    const images = o.imagePost?.images;
    if (Array.isArray(images) && images.length) {
      const out = images.map((img, i) => {
        const urls = (img.imageURL?.urlList || []).filter(u => typeof u === 'string' && /^https:\/\//.test(u));
        const url = urls.find(u => /\.jpe?g|format=jpe?g/i.test(u)) || urls[0];
        if (!url) return null;
        const fallbackUrl = urls.find(u => u !== url);
        return { kind: 'image', url, fallbackUrl, assetId: `${o.id}_${i}`, w: img.imageWidth || 0, h: img.imageHeight || 0, thumb: url };
      }).filter(Boolean);
      const audioUrl = typeof o.music?.playUrl === 'string' && /^https:\/\//.test(o.music.playUrl) ? o.music.playUrl : null;
      if (out.length && audioUrl) {
        out.push({
          kind: 'audio',
          url: audioUrl,
          assetId: `tt_audio_${o.music.id || o.id}`,
          w: 0,
          h: 0,
          thumb: o.music.coverLarge || o.music.coverMedium || out[0].thumb || null,
        });
      }
      return out;
    }
    if (!o.video) return [];
    const best = bestVideo(o.video);
    if (!best?.url) return [];
    const cover = o.video.originCover || o.video.cover || o.video.dynamicCover || null;
    return [{
      kind: 'video', url: best.url, fallbackUrl: best.fallbackUrl, assetId: String(o.video.id || o.id),
      w: best.w || o.video.width || 0, h: best.h || o.video.height || 0, thumb: cover, poster: cover,
    }];
  }

  window.SaveXCapture.register({
    platform: 'tiktok',
    requestRx: /\/api\/.*(item_list|item\/detail|search|recommend|related)/,
    textHint: 'createTime',

    // An item: a video or photo post (ads skipped).
    postId: (o) => (typeof o.id === 'string' && /^\d{8,}$/.test(o.id) && o.createTime && o.author && (o.video || o.imagePost) && !o.isAd) ? o.id : null,

    normalize(o) {
      const a = typeof o.author === 'object' ? o.author : { uniqueId: o.author, nickname: o.nickname, id: o.authorId };
      const username = a.uniqueId || '';
      if (!username) return null;
      const isPhoto = !!o.imagePost?.images?.length;
      return {
        code: o.id,
        url: `https://www.tiktok.com/@${username}/${isPhoto ? 'photo' : 'video'}/${o.id}`,
        user: { username, pk: String(a.id || o.authorId || ''), fullName: a.nickname || '', verified: !!a.verified, pic: a.avatarThumb || a.avatarMedium || '' },
        caption: o.desc || '',
        takenAt: Number(o.createTime) * 1000 || 0,
        likeCount: num(o.stats?.diggCount, o.statsV2?.diggCount),
        replyCount: num(o.stats?.commentCount, o.statsV2?.commentCount),
        repostCount: num(o.stats?.shareCount, o.statsV2?.shareCount),
        isReply: false,
        isQuote: !!o.duetInfo?.duetFromId && o.duetInfo.duetFromId !== '0',
        sensitive: !!(o.isContentClassified || o.maskType),
        spoiler: false,
        altText: '',
        media: mediaOf(o),
      };
    },
  });
})();
