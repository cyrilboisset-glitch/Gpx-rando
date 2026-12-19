// Service worker : met l'application en cache pour un lancement instantané et hors ligne.
// Les tuiles de carte et les appels de routage / météo ne sont jamais interceptés.
const CACHE = 'rando-calme-v15';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/main.js',
  'js/map.js',
  'js/geo.js',
  'js/gpx.js',
  'js/router.js',
  'js/overpass.js',
  'js/profile.js',
  'js/store.js',
  'js/analysis.js',
  'js/brf.js',
  'js/brf-template.js',
  'js/mud.js',
  'js/weather.js',
  'js/alti.js',
  'js/wxchart.js',
  'js/filters.js',
  'js/poi.js',
  'js/library.js',
  'js/update.js',
  'js/navigation.js',
  'vendor/leaflet/leaflet.js',
  'vendor/leaflet/leaflet.css',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Stale-while-revalidate pour les fichiers de l'application (même origine uniquement).
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const network = fetch(req)
        .then((res) => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
