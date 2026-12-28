// Network-first: always try for the latest plan and routes; fall back to the cache offline.
const CACHE = 'ba-v4', MAPS = 'ba-maps';
const FILES = ['./', 'index.html', 'plan.json', 'manifest.webmanifest', 'icon-180.png',
  ...['app', 'area', 'checks', 'engine', 'library', 'lock', 'map', 'store', 'worker', 'vendor/parquet'].map(f => `routes/${f}.js`), 'routes/packs/index.json', 'routes/trailheads.json', 'routes/closures.json'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== MAPS).map(k => caches.delete(k))))); self.clients.claim(); });

// Area maps never change under one version, so they come from the phone once saved.
async function areaMap(request) {
  const maps = await caches.open(MAPS), saved = await maps.match(request);
  if (saved) return saved;
  const r = await fetch(request);
  if (r.ok) {
    for (const old of await maps.keys()) if (new URL(old.url).pathname === new URL(request.url).pathname) await maps.delete(old);
    await maps.put(request, r.clone());
  }
  return r;
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  // Other sites, such as the raw map downloads for a new area, are left alone: they are big and come in pieces.
  const font = /^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname);
  if (e.request.method !== 'GET' || url.origin !== location.origin && !font) return;
  if (/\/routes\/packs\/.*\.gz$/.test(url.pathname)) return e.respondWith(areaMap(e.request));
  e.respondWith(
    fetch(e.request).then(r => { if (r.ok || r.type === 'opaque') { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy))); } return r; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
