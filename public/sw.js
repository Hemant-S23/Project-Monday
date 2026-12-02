/**
 * PROJECT MONDAY — PWA SERVICE WORKER (v10.0)
 * Guarantees fresh deployments (never stale JS/CSS), Chrome PWA installability,
 * and instant loading for hashed bundles & app icons.
 */

const CACHE_NAME = 'monday-app-v10.0';

const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/terminal.html',
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

async function networkFirstWithTimeout(req, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(req, { cache: 'no-cache', signal: controller.signal });
    clearTimeout(timer);
    if (res && res.status === 200 && res.type === 'basic') {
      const clone = res.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
    }
    return res;
  } catch (_) {
    clearTimeout(timer);
    const cached = await caches.match(req);
    if (cached) return cached;
    if (req.mode === 'navigate') {
      return (await caches.match('/terminal.html')) || (await caches.match('/index.html')) || Response.error();
    }
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }

  // Never intercept cross-origin APIs (Coinbase, Binance, Supabase, TradingView, CDNs, WebSockets)
  if (url.origin !== self.location.origin) {
    return;
  }

  const isNavigation = req.mode === 'navigate' || req.headers.get('accept')?.includes('text/html');
  const isImmutableAsset = url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/');

  if (isNavigation) {
    event.respondWith(networkFirstWithTimeout(req, 2500));
    return;
  }

  if (isImmutableAsset) {
    // Cache-First for content-hashed Vite bundles and static PNG app icons
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.status === 200) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
          }
          return res;
        });
      })
    );
    return;
  }

  // Network-First for manifest, un-hashed stylesheets, or root files
  event.respondWith(networkFirstWithTimeout(req, 2000));
});
