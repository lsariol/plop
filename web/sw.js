// Service Worker for Plop PWA
// Registered at /sw.js (root scope) via a dedicated route in routes.go

const CACHE_PREFIX = 'plop-';
const CACHE_NAME = CACHE_PREFIX + '__ASSET_HASH__';
const OFFLINE_PAGE = '/static/offline.html';

const PRECACHE = [
    OFFLINE_PAGE,
    '/static/style.css',
    '/static/app.js',
    '/static/settings.js',
    '/static/auth.js',
    '/static/manifest.json',
    '/static/favicon.svg',
    '/static/icons/icon-192.png',
    '/static/icons/plop1.png',
];

// Install — precache the static files and the offline page.
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE))
    );
    self.skipWaiting();
});

// Activate — remove Plop's older caches, and only Plop's.
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(
                keys
                    .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
                    .map((k) => caches.delete(k))
            )
        )
    );
    self.clients.claim();
});

// Fetch strategy:
//   navigate         → network, so session checks and redirects work; the offline page if unreachable
//   GET /static/...  → cache first, then network
//   everything else  → not intercepted: the API always goes to the network
//
// Non-GET requests (uploads) must never be passed through respondWith: re-sending
// a streamed body from the service worker truncated uploads on iOS Safari.
self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') {
        return;
    }
    if (req.mode === 'navigate') {
        event.respondWith(
            fetch(req).catch(() =>
                caches.match(OFFLINE_PAGE).then((page) => page || new Response('Offline', { status: 503 }))
            )
        );
        return;
    }

    const url = new URL(req.url);
    if (url.origin !== self.location.origin || !url.pathname.startsWith('/static/')) {
        return;
    }
    event.respondWith(
        caches.match(req).then((cached) => {
            if (cached) return cached;
            return fetch(req).then((response) => {
                if (response.ok && !response.redirected) {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
                }
                return response;
            });
        })
    );
});
