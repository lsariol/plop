// Lets Plop open without a connection, and tells what arrived while it's closed. The server fills in the
// build and its files, so every new version is a new worker with a cache of its own.

import { setClientName } from '/static/__BUILD__/js/engine/api.js';
import { countUnseen, describeArrival } from '/static/__BUILD__/js/engine/arrival.js';

setClientName('web/__RELEASE__');

const BUILD = '__BUILD__';
const FILES = JSON.parse('__FILES__');

const PREFIX = 'plop-';
const CACHE = PREFIX + BUILD;
const PAGE = '/app';
const PATIENCE = 4_000;
const CHUNK = 4 * 1024 * 1024;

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
    // Otherwise this worker is shown every upload, and holds on to it for a while.
    event.addRoutes?.({ condition: { urlPattern: { pathname: '/api/*' } }, source: 'network' })
        ?.catch((err) => console.warn('Uploads still pass through the service worker', err));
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
    // Without addRoutes, as in Safari, nothing tells the browser how much memory the uploads seen here
    // take: a large file would fill it. Asking for as much makes it clean up.
    if (request.method === 'PUT') new ArrayBuffer(CHUNK);
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== location.origin) return;
    if (request.mode === 'navigate' && url.pathname === PAGE) {
        event.respondWith(openPage(request));
    } else if (FILES.includes(url.pathname)) {
        event.respondWith(caches.match(request, { cacheName: CACHE }).then((kept) => kept ?? fetch(request)));
    }
});

/** Every notification has this, so several things that wait make one. */
const TAG = 'plop-arrived';
/** The browser shows a message of its own if this worker takes too long. */
const LOOK_FOR = 4_000;

/** What to say about one transfer, or null when that can't be found out in time. */
function look(id) {
    return Promise.race([
        describeArrival(id).catch((err) => console.info('A notification says only that something arrived', err)),
        new Promise((resolve) => { setTimeout(resolve, LOOK_FOR); }),
    ]).then((found) => found ?? null);
}

const openWindows = async () => (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .filter((w) => new URL(w.url).pathname === PAGE);

async function tell(id) {
    const { registration } = self;
    // The server wakes this device too when it takes long to get to something. Whoever has Plop in front of
    // them sees it there, but a browser wants every message shown, if only for a moment.
    const isInFront = (await openWindows()).some((w) => w.visibilityState === 'visible');
    const [found, shown] = await Promise.all([look(id), registration.getNotifications({ tag: TAG })]);
    const before = shown.flatMap((n) => n.data?.arrivals ?? []);
    const arrivals = [...before.filter((a) => a.id !== id), { id, from: found?.from }];
    const { from } = arrivals[0];
    const known = from && arrivals.every((a) => a.from === from) ? from : null;
    let title = found ? `${found.what} from ${found.from}` : 'Something new from your devices';
    if (arrivals.length > 1) title = `${arrivals.length} new things from ${known ?? 'your devices'}`;
    await registration.showNotification(title, {
        body: 'Tap to open your Inbox.', tag: TAG, renotify: !isInFront, silent: isInFront, icon: '/static/icons/icon-192.png?v=2', data: { arrivals },
    });
    if (isInFront) return (await registration.getNotifications({ tag: TAG })).forEach((n) => n.close());
    const unseen = await countUnseen(arrivals.map((a) => a.id).filter(Boolean)).catch(() => arrivals.length);
    await navigator.setAppBadge?.(unseen).catch(() => {});
}

self.addEventListener('push', (event) => {
    let id;
    try {
        id = event.data.json().transfer_id;
    } catch { /* a message from a later server still has to be shown */ }
    event.waitUntil(tell(id));
});

/** Brings Plop up at the Inbox, where it is or in a new window. */
async function openInbox() {
    const [app] = await openWindows();
    if (!app) return self.clients.openWindow(`${PAGE}?inbox`);
    app.postMessage('inbox');
    return app.focus();
}

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(openInbox());
});
