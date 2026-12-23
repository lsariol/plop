// Taking a new version of Plop by itself, but only when nothing would be lost.

import { session } from './storage.js';

const TRIED = 'plop-tried-version';

/** This page's version, which is part of its scripts' address. */
const own = new URL(import.meta.url).pathname.split('/')[2];

async function newest() {
    try {
        const response = await fetch('/app/version', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
        const version = response.ok ? await response.text() : own;
        return /^[0-9a-f]{8}$/.test(version) ? version : own;
    } catch {
        return own;
    }
}

export function createUpdater({ canReload }) {
    let waiting = null; // a newer version
    let registration = null;

    /** Whether a reload would bring it. Tried once for each version, in case the server and what's kept here don't agree. */
    const isDue = () => waiting !== null && session.get(TRIED) !== waiting;

    function reload() {
        if (isDue() && canReload() && session.set(TRIED, waiting)) location.reload();
    }

    async function look() {
        if (document.visibilityState !== 'visible') return;
        const version = await newest();
        waiting = version === own ? null : version;
        if (isDue()) reload();
        else registration?.update().catch(() => {});
    }

    /**
     * Only for a page that stays, and a page about to reload leaves the new service worker to the next one:
     * Safari never finishes installing a worker if its page goes away meanwhile.
     */
    async function start() {
        document.addEventListener('visibilitychange', look);
        window.addEventListener('pageshow', ({ persisted }) => { if (persisted) look(); });
        try {
            registration = await navigator.serviceWorker?.register('/sw.js', { type: 'module' });
        } catch (err) {
            console.warn("Plop won't open without a connection", err);
        }
        look();
    }

    return { start, reload };
}
