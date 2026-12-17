// Service worker: rende l'app installabile e utilizzabile offline.
// Strategia "stale-while-revalidate": risponde subito dalla cache e aggiorna in background.
// Quando cambi i file, aumenta il numero di versione qui sotto.
const CACHE = 'br-v26';
const ASSETS = [
  './', 'index.html', 'styles.css', 'app.js', 'audio.js', 'audio-worker.js', 'config.js', 'manifest.webmanifest',
  'vendor/jszip.min.js', 'vendor/epub.min.js', 'vendor/supabase.js', 'vendor/lame.min.js', 'vendor/hyphen/hyphen.js', 'vendor/hyphen/patterns/it.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Supabase & co. passano diretti
  e.respondWith(
    caches.open(CACHE).then(async cache => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const network = fetch(req).then(res => {
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
