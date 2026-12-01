'use strict';

const CACHE_PREFIX = 'sanguo-shell-';
const VERSION = '2.4.5';
const CACHE_NAME = CACHE_PREFIX + VERSION;
const HOME = '/';
const VERSIONED_ASSETS = ['/style.css', '/app.js', '/event-sequence.js'].map(path => path + '?v=' + VERSION);
const ASSETS = [
  ...VERSIONED_ASSETS,
  '/images/wolf-seal.png', '/images/river-fortress.webp', '/voice-unlock.wav',
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const home = await fetch(HOME, { cache: 'reload' });
    if (!home.ok || !home.headers.has('X-Sanguo-App-Shell')) throw new Error('游戏页面暂不可用');
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(ASSETS);
    await cache.put(HOME, home);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

async function loadWithFallback(request, cacheKey, accepts, waitMs) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(cacheKey);
  const controller = new AbortController();
  const timeout = cached && setTimeout(() => controller.abort(), waitMs);
  try {
    const online = await fetch(request, { cache: 'no-cache', signal: controller.signal });
    return online.ok && accepts(online) ? online : cached ?? online;
  } catch {
    return cached ?? Response.error();
  } finally {
    clearTimeout(timeout);
  }
}

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate' && (url.pathname === HOME || url.pathname === '/index.html')) {
    event.respondWith(loadWithFallback(request, HOME, response => response.headers.has('X-Sanguo-App-Shell'), 2500));
    return;
  }
  const key = url.pathname + url.search;
  if (VERSIONED_ASSETS.includes(key)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      return (await cache.match(request)) ?? fetch(request);
    })());
  } else if (ASSETS.includes(key)) {
    event.respondWith(loadWithFallback(
      request, request, response => !response.headers.get('Content-Type')?.startsWith('text/html'), 1200,
    ));
  }
});
