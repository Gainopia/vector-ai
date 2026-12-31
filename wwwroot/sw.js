const CACHE = 'vector-ai-core-__VERSION__';
const CORE_ASSETS = [
  './index.html',
  './style.css',
  './app.js',
  './ui.js',
  './engine.js',
  './edit.js',
  './export.js',
  './geometry.js',
  './ai.js',
  './canvas.js',
  './psd.js',
  './refine.js',
  './sound.js',
  './text.js',
  './upload.js',
  './update.js',
  './worker.js',
  './icon.svg',
  './manifest.webmanifest',
];
const CORE_URLS = new Set(CORE_ASSETS.map((asset) => new URL(asset, self.registration.scope).href));
const INDEX_URL = new URL('./index.html', self.registration.scope).href;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(CORE_ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith('vector-ai-core-') && key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/api/')) return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => caches.open(CACHE).then((cache) => cache.match(INDEX_URL))));
    return;
  }
  if (!CORE_URLS.has(url.href)) return;
  event.respondWith(caches.open(CACHE).then((cache) => cache.match(request).then((cached) => cached || fetch(request))));
});
