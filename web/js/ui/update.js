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

    function reload() {
        if (!waiting || !canReload()) return;
        // Once for each version, in case the server and what's kept here don't agree.
        if (session.get(TRIED) === waiting || !session.set(TRIED, waiting)) return;
        location.reload();
    }

    async function look() {
        if (document.visibilityState !== 'visible') return;
        const version = await newest();
        waiting = version === own ? null : version;
        reload();
    }

    document.addEventListener('visibilitychange', look);
    window.addEventListener('pageshow', look);
    navigator.serviceWorker?.register('/sw.js', { type: 'module' }).then((registration) => {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') registration.update().catch(() => {});
        });
    }).catch((err) => console.warn("Plop won't open without a connection", err));

    return { reload };
}
