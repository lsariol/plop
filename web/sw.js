// Lets Plop open without a connection. The server fills in the build and its files, so every new
// version is a new worker with a cache of its own.

const BUILD = '__BUILD__';
const FILES = JSON.parse('__FILES__');

const PREFIX = 'plop-';
const CACHE = PREFIX + BUILD;
const PAGE = '/app';
const PATIENCE = 4_000;

/** Keeps this version's files and its page, or nothing at all if one of them can't be had. */
async function keepEverything() {
    const cache = await caches.open(CACHE);
    const page = await fetch(PAGE, { cache: 'reload' });
    if (!page.ok || !(await page.clone().text()).includes(`/static/${BUILD}/`)) {
        throw new Error('The server already has another version.');
    }
    await cache.addAll(FILES.map((file) => new Request(file, { cache: 'reload' })));
    await cache.put(PAGE, page);
}

self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil(keepEverything());
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        for (const name of await caches.keys()) {
            if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
        }
        await self.clients.claim();
    })());
});

/** The page from the server, so a new version shows at once, or the kept one if the server is slow or away. */
async function openPage(request) {
    const kept = await caches.match(PAGE, { cacheName: CACHE });
    if (!kept) return fetch(request);
    try {
        const page = await Promise.race([
            fetch(request),
            new Promise((_, reject) => { setTimeout(reject, PATIENCE, new Error('The server is slow.')); }),
        ]);
        return page.ok ? page : kept;
    } catch {
        return kept;
    }
}

// Only the app's page and this version's files go through here. Uploads mustn't: passed on by a
// service worker, their bodies were cut short on an iPhone.
self.addEventListener('fetch', (event) => {
    const { request } = event;
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== location.origin) return;
    if (request.mode === 'navigate' && url.pathname === PAGE) {
        event.respondWith(openPage(request));
    } else if (FILES.includes(url.pathname)) {
        event.respondWith(caches.match(request, { cacheName: CACHE }).then((kept) => kept ?? fetch(request)));
    }
});
