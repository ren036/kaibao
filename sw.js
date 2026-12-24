// Keep the classic worker updatable for previously installed versions.
const classic = !self.KAIBAO_REVISION;
if (classic) importScripts('./web-version.js');
const prefix = 'kaibao:' + self.registration.scope + ':';
const cacheName = prefix + self.KAIBAO_REVISION;
const files = [
  './', './style.css', './app.js', './library.js', './library-store.js', './worker.js', './dzip.js', './zip-compat.js', './diagnostics.js',
  './preview.js', './video-player.js', './player-media.js', './pdf-preview.js', './save.js', './native-store.js', './web-version.js', './web-updates.js', './update-dialog.js',
  './formats.js', './memory.js', './decoders.js', './vendor/7zip/7zz.es6.js', './vendor/7zip/7zz.wasm', './vendor/codecs.wasm',
  './manifest.webmanifest', './assets/icon-192.png', './assets/icon-512.png', './assets/archive.png',
  './assets/example.zip', './vendor/libarchive.js', './vendor/libarchive.wasm', './vendor/zip.js',
  './vendor/pdf/pdf.min.mjs', './vendor/pdf/pdf.worker.min.mjs', './vendor/pdf/font-data.zip',
  './vendor/pdf/iccs/CGATS001Compat-v2-micro.icc',
  './vendor/pdf/wasm/jbig2.wasm', './vendor/pdf/wasm/openjpeg.wasm', './vendor/pdf/wasm/qcms_bg.wasm',
  './vendor/pdf/wasm/jbig2_nowasm_fallback.js', './vendor/pdf/wasm/openjpeg_nowasm_fallback.js'
];
const resources = new Set(files.map(path => new URL(path, self.registration.scope).href));

self.addEventListener('message', event => {
  if (event.data === 'get-revision') {
    event.source.postMessage({ type: 'kaibao-revision', revision: self.KAIBAO_REVISION });
  }
});

async function cacheRelease() {
  const requests = files.map(file => new Request(new URL(file, self.registration.scope), { cache: 'reload' }));
  const existing = await caches.has(cacheName);
  const cache = await caches.open(cacheName);
  // A same-revision reinstall must replace the live cache atomically.
  if (existing || !self.registration.active) return cache.addAll(requests);
  let done = 0;
  const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  function report() {
    for (const page of pages) {
      if (page.url.startsWith(self.registration.scope)) {
        page.postMessage({ type: 'kaibao-progress', revision: self.KAIBAO_REVISION, done, total: requests.length });
      }
    }
  }
  report();
  try {
    await Promise.all(requests.map(async request => {
      await cache.add(request);
      done++;
      report();
    }));
  } catch (error) {
    await caches.delete(cacheName);
    throw error;
  }
}

self.addEventListener('install', event => {
  event.waitUntil(cacheRelease().then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(prefix) && key !== cacheName)
    .map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const request = event.request;
  if (classic && request.method === 'POST' && request.url === new URL('./receive-files', self.registration.scope).href) {
    event.respondWith(Response.redirect(new URL('./?received=error', self.registration.scope), 303));
    return;
  }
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
