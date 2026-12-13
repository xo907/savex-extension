// Stand-in for the chrome.* APIs, so the real side panel (src/app) runs in a plain page for store
// screenshots (render.mjs). Answers the panel's messages with a sample state, and draws the sample
// pictures in the page (abstract landscapes: nothing real, nobody's photos).
(() => {
  const now = Date.now(), H = 3600e3;
  const settings = {
    autoDownload: true, kinds: { image: true, video: true, gif: true }, skipTextOnly: true,
    nsfwKeywords: [], ai: { enabled: false, threshold: 0.6, countSexy: true },
    includeKeywords: ['sunset', 'landscape', 'northern lights'], minLikes: 100, maxAgeDays: 30,
    savedCreators: [
      { platform: 'instagram', username: 'studio.mare', lastSync: now - 2 * H, kinds: { image: true, video: true } },
      { platform: 'threads', username: 'aurora.lens', lastSync: now - 5 * H, kinds: { image: true, video: true } },
    ],
    sync: { enabled: true, intervalHours: 6, kinds: { image: true, video: true, gif: true }, background: true },
  };
  const manifest = { version: '2.1.0', host_permissions: ['https://*.cdninstagram.com/*'] };
  const listeners = [];
  const state = async () => {
    const { queue } = await import('/store-assets/stub-db.js');
    const counts = { pending: 0, active: 0, done: 0, dup: 0, error: 0 };
    queue.forEach(i => counts[i.state]++);
    return {
      settings, stats: { saved: 1284, dupes: 211, bytes: 6.1e9 }, paused: false, downloadWarning: null,
      jobs: [
        { id: 'j1', username: 'peaks_and_paths', platform: 'instagram', state: 'running', phase: 'posts', found: 412, queued: 380, saved: 233, dupes: 41, errors: 0 },
        { id: 'j2', username: 'night.trains', platform: 'threads', state: 'done', result: 'caught-up', found: 96, queued: 12, saved: 12, dupes: 84, errors: 0 },
      ],
      queueCounts: counts, hunt: { phase: 'idle', plan: [] }, leads: [], aiPending: 0, apiVersion: 4,
      engine: { running: 1, stalled: false }, indexSize: 1495, queue,
    };
  };
  const answers = {
    licenseStatus: async () => ({ licensed: true, configured: true, tier: 'lifetime', keyEnd: 'DYZP6', until: now + 30 * 24 * H, keyExpires: null, keyPage: 'https://xo.st/keys/' }),
    getState: state,
    aiStatus: async () => ({ enabled: false }),
  };
  window.chrome = {
    runtime: {
      id: 'store-preview',
      getManifest: () => manifest,
      getURL: (p) => '/' + p,
      sendMessage: async (msg) => (answers[msg?.type] ? answers[msg.type](msg) : {}),
      onMessage: { addListener: (f) => listeners.push(f) },
      onConnect: { addListener: () => {} },
    },
    storage: {
      local: { get: async () => ({ settings }), set: async () => {}, remove: async () => {} },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener: () => {} },
    },
    tabs: { create: () => {}, query: async () => [], onActivated: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    permissions: { contains: async () => false, request: async () => false, remove: async () => false },
    sidePanel: { open: async () => {} },
  };

  // ---- the sample pictures: drawn per address, the same each time
  const palettes = [
    ['#0b1d3a', '#1f6f8b', '#a8e6cf', '#57c785'], ['#2b1055', '#7597de', '#ffb88c', '#de6262'], ['#0f2027', '#2c5364', '#f4d03f', '#16a085'],
    ['#3a1c71', '#d76d77', '#ffaf7b', '#ffd8a8'], ['#141e30', '#243b55', '#e0eafc', '#89f7fe'], ['#1d4350', '#a43931', '#f7b733', '#fc4a1a'],
  ];
  function hash(s) { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; }
  function picture(url) {
    const h = hash(url), rnd = (n) => ((h >>> (n * 3)) % 1000) / 1000;
    const avatar = url.includes('/avatar/');
    const c = document.createElement('canvas'); c.width = c.height = avatar ? 96 : 480;
    const g = c.getContext('2d'), W = c.width, p = palettes[h % palettes.length];
    const sky = g.createLinearGradient(0, 0, 0, W); sky.addColorStop(0, p[0]); sky.addColorStop(0.6, p[1]); sky.addColorStop(1, p[2]);
    g.fillStyle = sky; g.fillRect(0, 0, W, W);
    if (avatar) { g.fillStyle = p[3]; g.beginPath(); g.arc(W / 2, W * 0.42, W * 0.2, 0, 7); g.fill(); g.beginPath(); g.arc(W / 2, W * 1.05, W * 0.42, 0, 7); g.fill(); }
    else {
      g.globalAlpha = 0.85; g.fillStyle = p[3]; g.beginPath(); g.arc(W * (0.25 + rnd(1) * 0.5), W * (0.25 + rnd(2) * 0.2), W * (0.08 + rnd(3) * 0.06), 0, 7); g.fill();
      for (let layer = 0; layer < 3; layer++) {
        g.globalAlpha = 0.55 + layer * 0.15; g.fillStyle = layer === 2 ? '#0b0b10' : p[layer % 2 ? 1 : 0];
        g.beginPath(); g.moveTo(0, W);
        for (let x = 0; x <= W; x += W / 8) g.lineTo(x, W * (0.55 + layer * 0.12) + Math.sin(x / W * 6 + rnd(layer + 4) * 6 + layer) * W * 0.06);
        g.lineTo(W, W); g.fill();
      }
      g.globalAlpha = 1;
    }
    return new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
  }
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/sample/')) return new Response(await picture(url), { headers: { 'Content-Type': 'image/jpeg' } });
    return realFetch(input, init);
  };
})();
