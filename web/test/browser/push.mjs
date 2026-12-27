// What the tests of notifications share.

import crypto from 'node:crypto';

/** What a page asks of the server, as its device. */
export const as = (page, method, path, body) =>
    page.evaluate(
        async ([m, p, b]) => {
            const r = await fetch(`/api/v1${p}`, {
                method: m,
                headers: { 'Plop-Client': 'web/0.7.0', 'Content-Type': 'application/json' },
                body: b && JSON.stringify(b),
            });
            return r.status === 204 ? null : r.json();
        },
        [method, path, body],
    );
export const subscribed = async (page, name = 'iPhone') => (await as(page, 'GET', '/devices')).devices.find((d) => d.name === name).push;
/** A public key for a subscription. */
export const point = () => {
    const e = crypto.createECDH('prime256v1');
    return e.generateKeys();
};

/** Chromium has no push service here, so the browser's part is played by the page. */
export const playPush = (publicPoint) => {
    const key = (what) => Uint8Array.from(what === 'p256dh' ? publicPoint : Array(16).fill(7)).buffer;
    let current = JSON.parse(localStorage.getItem('test-push') ?? 'null');
    const make = (s) =>
        s && {
            ...s,
            getKey: key,
            unsubscribe: async () => {
                current = null;
                localStorage.removeItem('test-push');
                return true;
            },
        };
    const manager = {
        getSubscription: async () => make(current),
        subscribe: async ({ applicationServerKey }) => {
            current = { endpoint: `https://fcm.googleapis.com/fcm/send/${Math.random()}`, key: [...applicationServerKey].join() };
            localStorage.setItem('test-push', JSON.stringify(current));
            return make(current);
        },
    };
    Object.defineProperty(ServiceWorkerRegistration.prototype, 'pushManager', { get: () => manager });
};
