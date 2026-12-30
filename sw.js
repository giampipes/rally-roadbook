/* =====================================================================
 * sw.js - service worker: makes the app start without a signal.
 *
 * App files: answered from the cache at once, refreshed in the background.
 *   A new version installs in the background; the app then restarts itself,
 *   but not during a ride (useNewVersion in app.js).
 * CDN files: versioned, so cached for good.
 * ===================================================================== */

const CACHE = 'rally-roadbook-v7';       // change the number to publish, and VERSION in js/config.js

const APP = ['./', 'index.html', 'manifest.json', 'css/style.css',
  'js/app.js', 'js/config.js', 'js/geo.js', 'js/trackingEngine.js', 'js/strip.js', 'js/gpxEngine.js', 'js/simulator.js', 'js/storage.js', 'js/parser.js', 'js/tulip.js', 'js/demo.js', 'js/pdfview.js',
  'icons/icon-192.png', 'icons/apple-touch-icon.png'];
const LIBS = [                           // keep in step with js/config.js
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'];

self.addEventListener('install', e => e.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll(APP.map(u => new Request(u, { cache: 'reload' })));
  // A CDN hiccup must not block the installation: they are cached on first use too.
  await Promise.allSettled(LIBS.map(u => cache.add(new Request(u, { mode: 'cors' }))));
  await self.skipWaiting();
})()));

self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('rally-roadbook-') && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

self.addEventListener('fetch', e => {
  const { request } = e;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const own = url.origin === location.origin;
  const cdn = url.hostname === 'cdnjs.cloudflare.com' || url.hostname === 'cdn.jsdelivr.net';
  if (!own && !cdn) return;

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(request, { ignoreSearch: own });
    const refresh = () => fetch(own ? new Request(request.url, { cache: 'no-cache' }) : request).then(r => {
      if (r.ok) cache.put(request, r.clone());
      return r;
    });
    if (hit) { if (own) e.waitUntil(refresh().catch(() => {})); return hit; }
    return refresh();
  })());
});
