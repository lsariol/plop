// Service Worker for Plop PWA
// Registered at /sw.js (root scope) via a dedicated route in routes.go

const VERSION = '__ASSET_HASH__';
const CACHE_PREFIX = 'plop-';
const CACHE_NAME = CACHE_PREFIX + VERSION;
const OFFLINE_PAGE = '/static/offline.html';

// The pages ask for these with ?v=VERSION, so a page and its files always match.
const VERSIONED = [
    '/static/style.css',
    '/static/app.js',
    '/static/settings.js',
    '/static/auth.js',
    '/static/manifest.json',
    '/static/favicon.svg',
    '/static/icons/icon-192.png',
    '/static/icons/plop1.png',
].map((path) => path + '?v=' + VERSION);

// The offline page links its stylesheet without a version.
const PRECACHE = [OFFLINE_PAGE, '/static/style.css', ...VERSIONED];

// Install — precache straight from the server, past any HTTP cache that could hold an older copy.
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) =>
            cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' })))
        )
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
//   navigate                 → network, so session checks and redirects work; the offline page if unreachable
//   GET /static/...?v=...    → cache first: a versioned address never changes
//   GET /static/... (other)  → network first, the cache only when offline
//   everything else          → not intercepted: the API always goes to the network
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
    if (url.searchParams.has('v')) {
        event.respondWith(caches.match(req).then((cached) => cached || fetchAndKeep(req)));
        return;
    }
    event.respondWith(fetchAndKeep(req).catch(() => caches.match(req).then((cached) => cached || Response.error())));
});

// fetchAndKeep fetches req and stores a good response in this version's cache.
function fetchAndKeep(req) {
    return fetch(req).then((response) => {
        if (response.ok && !response.redirected) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return response;
    });
}
