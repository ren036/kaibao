const prefix = 'kaibao:' + self.registration.scope + ':';
const cacheName = prefix + '3';
const files = [
  './', './style.css', './app.js', './worker.js', './dzip.js', './zip-export.js',
  './manifest.webmanifest', './assets/icon-192.png', './assets/icon-512.png', './assets/archive.png',
  './assets/example.zip', './vendor/libarchive.js', './vendor/libarchive.wasm', './vendor/zip.js'
];
const resources = new Set(files.map(path => new URL(path, self.registration.scope).href));

self.addEventListener('install', event => {
  const requests = files.map(file => new Request(new URL(file, self.registration.scope), { cache: 'reload' }));
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(requests)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(prefix) && key !== cacheName)
    .map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || !request.url.startsWith(self.registration.scope)) return;
  if (request.mode === 'navigate') {
    event.respondWith(caches.open(cacheName).then(async cache => {
      const cached = await cache.match('./');
      return cached || fetch(request);
    }));
  } else if (resources.has(request.url)) {
    event.respondWith(caches.open(cacheName).then(async cache => {
      const cached = await cache.match(request);
      return cached || fetch(request);
    }));
  }
});
