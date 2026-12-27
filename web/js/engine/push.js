// Being woken by the server when something arrives and Plop isn't open.

import * as database from './database.js';
import { ApiError } from './api.js';
import { b64, unb64 } from './bytes.js';
import { isApple, isInstalled } from './platform.js';

const WANTED = 'push'; // {key, endpoint} as the server last had them, for as long as the person wants to be told
const HIDDEN = 'hidePreviews';

const isSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** Dispatches "change". */
export class Push extends EventTarget {
    /** "unknown", "server" (it can't), "browser" (it can't), "install" (only from the home screen), "blocked", "off" or "on". */
    state = 'unknown';
    showsWhat = true; // whether a notification says what arrived
    #key = null; // the server's

    constructor(account) {
        super();
        this.account = account;
        account.addEventListener('connected', () => this.#look());
        account.addEventListener('forgotten', () => {
            if (isSupported()) this.#settle('unknown');
            this.#unsubscribe().catch(() => {});
        });
    }

    async start() {
        this.showsWhat = !(await database.get(HIDDEN));
        this.#settle(isSupported() ? 'unknown' : isApple() && !isInstalled() ? 'install' : 'browser');
    }

    #settle(state) {
        this.state = state;
        this.dispatchEvent(new Event('change'));
    }

    /** Learns whether the server can, and subscribes again if it lost this device or changed its key. */
    async #look() {
        const { account } = this;
        if (!isSupported() || account.phase !== 'ready') return;
        try {
            const { features, push_key: key } = await account.call('GET', '/server');
            if (!features?.includes('push') || !key) return this.#settle('server');
            this.#key = key;
            const wanted = await database.get(WANTED);
            if (Notification.permission === 'denied') return this.#settle('blocked');
            if (!wanted || Notification.permission !== 'granted') return this.#settle('off');
            await account.refresh();
            const subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
            const isCurrent = subscription?.endpoint === wanted.endpoint && wanted.key === key && account.own?.push;
            if (!isCurrent) await this.#subscribe();
            this.#settle('on');
        } catch (err) {
            if (!(err instanceof ApiError)) console.warn('Notifications could not be looked after', err);
        }
    }

    /** Asks the person's permission, which a browser allows only straight from a tap, and subscribes. */
    async turnOn() {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') return this.#settle(permission === 'denied' ? 'blocked' : 'off');
        await this.#subscribe();
        this.#settle('on');
    }

    async #subscribe() {
        const { pushManager } = await navigator.serviceWorker.ready;
        const key = this.#key;
        let subscription = await pushManager.getSubscription();
        if (subscription && (await database.get(WANTED))?.key !== key) {
            await subscription.unsubscribe(); // it's bound to another key
            subscription = null;
        }
        subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64(key, 65) });
        await this.account.call('PUT', '/devices/self/push', {
            endpoint: subscription.endpoint,
            p256dh: b64(new Uint8Array(subscription.getKey('p256dh'))),
            auth: b64(new Uint8Array(subscription.getKey('auth'))),
        });
        await database.set(WANTED, { key, endpoint: subscription.endpoint });
    }

    async turnOff() {
        await this.account.call('DELETE', '/devices/self/push');
        await database.remove(WANTED);
        await this.#unsubscribe();
        this.#settle('off');
    }

    async #unsubscribe() {
        if (!isSupported()) return;
        const registration = await navigator.serviceWorker.getRegistration();
        await (await registration?.pushManager.getSubscription())?.unsubscribe();
    }

    async showWhat(shows) {
        await database.set(HIDDEN, !shows);
        this.showsWhat = shows;
        this.dispatchEvent(new Event('change'));
    }
}
