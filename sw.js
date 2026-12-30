// オフラインでも開けるようにするための Service Worker。
// 画面の部品は先に保存、スポットのデータはネット優先（つながらなければ保存分）、地図のタイルは見た分だけ保存。
const VER = 'v31';
const SHELL = `shell-${VER}`, TILES = 'tiles', MAX_TILES = 3000;
const FILES = ['./', 'index.html', 'style.css', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png',
  'js/app.js', 'js/db.js', 'js/timeline.js', 'js/zip.js', 'js/rules.js', 'js/xlsx.js', 'js/drive.js', 'js/sync.js'];
const CDN = ['https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(SHELL);
    await c.addAll(FILES.map(u => new Request(u, { cache: 'reload' })));  // ブラウザの HTTP キャッシュの古い版を入れない
    await Promise.all(CDN.map(u => c.add(new Request(u, { mode: 'cors' })).catch(() => {})));
    self.skipWaiting();
  })());
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    let legacy = false;
    for (const k of await caches.keys()) if (k.startsWith('shell-') && k !== SHELL) { if (Number(k.slice(7)) < 19) legacy = true; await caches.delete(k); }
    await self.clients.claim();
    // v18 までの画面は、読み込みの途中で切り替わると合図を取りこぼし、新旧の部品が混ざる。こちらから開き直す
    if (legacy) for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate(c.url).catch(() => {});
  })());
});

async function trimTiles() {
  const c = await caches.open(TILES); const keys = await c.keys();
  for (let i = 0; i < keys.length - MAX_TILES; i++) await c.delete(keys[i]);
}

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method === 'POST' && url.origin === location.origin && url.pathname.endsWith('/share')) {  // スマホの「共有」から届いた画像。画面が開いたら受け取る
    e.respondWith((async () => {
      let ok = 1;
      try {
        const c = await caches.open('share-in'); let i = 0;
        for (const f of (await req.formData()).getAll('images')) if (f && f.size) await c.put(new Request(`shared/${Date.now()}-${i++}`), new Response(f, { headers: { 'Content-Type': f.type || 'image/png', 'X-Name': encodeURIComponent(f.name || '') } }));
        if (!i) ok = 0;
      } catch { ok = 0; }
      return Response.redirect(new URL('index.html?shared=' + ok, self.registration.scope).href, 303);
    })());
    return;
  }
  if (req.method !== 'GET') return;
  if (url.origin === location.origin && url.pathname.includes('/local/')) return;  // PC の手元データは保存しない
  if (url.hostname === 'tile.openstreetmap.org') {
    e.respondWith((async () => {
      const c = await caches.open(TILES); const hit = await c.match(req);
      if (hit) return hit;
      try { const r = await fetch(req); if (r.ok) { c.put(req, r.clone()); if (Math.random() < 0.05) trimTiles(); } return r; }
      catch { return new Response('', { status: 504 }); }
    })());
    return;
  }
  if (url.origin === location.origin && url.pathname.endsWith('/data/spots.json')) {
    e.respondWith((async () => {
      const c = await caches.open(SHELL);
      try { const r = await fetch(req); if (r.ok) c.put(req, r.clone()); return r; }
      catch { return (await c.match(req)) || new Response('', { status: 504 }); }
    })());
    return;
  }
  if (url.origin === location.origin || CDN.includes(req.url)) {
    // 画面の部品: 版ごとにそろえて保存した分だけを返す。1 つずつ入れ替えると新旧が混ざるので、直したら必ず VER を上げる
    e.respondWith((async () => {
      const c = await caches.open(SHELL); const hit = await c.match(req, { ignoreSearch: true });
      if (hit) return hit;
      try { const r = await fetch(req); if (r.ok && CDN.includes(req.url)) c.put(req, r.clone()); return r; }
      catch { return new Response('オフラインです', { status: 504 }); }
    })());
  }
});
