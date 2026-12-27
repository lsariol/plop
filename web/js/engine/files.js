// The files this device received, in the browser's private storage. The worker beside this writes them.

import { ApiError, clientName } from './api.js';
import { Unfit } from './opening.js';

const FOLDER = 'received';
/** How long to wait for a browser to show that it can keep files. */
const PATIENCE = 5_000;
/** To remove something, a tenth of a second apart: a worker that was just stopped keeps its files locked for a moment. */
const MOST_TRIES = 20;

export const available = () => Boolean(navigator.storage?.getDirectory && navigator.locks && window.Worker);

/** Runs the worker. "progress" is dispatched as a chunk comes in. */
export class FileWorker extends EventTarget {
    #worker = null;
    #calls = new Map();
    #next = 0;

    #start() {
        this.#worker = new Worker(new URL('./files-worker.js', import.meta.url), { type: 'module' });
        this.#worker.onmessage = ({ data }) => {
            if (data.progress) return this.dispatchEvent(new CustomEvent('progress', { detail: data.progress }));
            const { resolve, reject } = this.#calls.get(data.call) ?? {};
            this.#calls.delete(data.call);
            if (!data.error) return resolve?.(data.result);
            const { reason, code, message, ...more } = data.error;
            reject?.(reason ? new Unfit(reason) : new ApiError(code, message, more));
        };
        this.#worker.onerror = (event) => {
            console.warn('The worker for received files stopped', event.message);
            this.stop();
        };
    }

    /** What's in `moved` is handed over instead of copied. */
    call(operation, values = {}, moved = []) {
        if (!this.#worker) this.#start();
        const call = this.#next++;
        return new Promise((resolve, reject) => {
            this.#calls.set(call, { resolve, reject });
            this.#worker.postMessage({ call, operation, values }, moved);
        });
    }

    open(id, manifest, contentKey = null) {
        return this.call('open', { id, manifest, contentKey, client: clientName() });
    }

    /** Ends it at once. The browser closes the files it had open. */
    stop() {
        this.#worker?.terminate();
        this.#worker = null;
        for (const { reject } of this.#calls.values()) reject(new ApiError('stopped', 'Receiving stopped.'));
        this.#calls.clear();
    }
}

/**
 * Whether this browser can keep received files. Private windows and older browsers can't. One that's full or
 * slow right now can: that shows, and passes, when something is received.
 */
export async function canKeepFiles() {
    if (!available()) return false;
    const worker = new FileWorker();
    let timer;
    const patience = new Promise((resolve) => { timer = setTimeout(resolve, PATIENCE, true); });
    try {
        return await Promise.race([worker.call('probe'), patience]);
    } catch (err) {
        if (err.code === 'storage_full') return true;
        console.info("This browser can't keep received files", err);
        return false;
    } finally {
        clearTimeout(timer);
        worker.stop();
    }
}

async function folderOf(id) {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER);
    return root.getDirectoryHandle(id);
}

/** A received file, or a small one kept beside it. It's read only when something uses it. */
export async function fileOf(id, name) {
    return (await (await folderOf(id)).getFileHandle(String(name))).getFile();
}

async function removeQuietly(folder, name) {
    for (let tries = 1; ; tries++) {
        try {
            return await folder.removeEntry(name, { recursive: true });
        } catch (err) {
            if (err.name === 'NotFoundError') return;
            if (tries === MOST_TRIES) return console.warn(`storage: ${name} is left for the next cleanup`, err);
        }
        await new Promise((resolve) => { setTimeout(resolve, 100); });
    }
}

export async function removeFiles(id) {
    const storage = await navigator.storage.getDirectory();
    const root = await storage.getDirectoryHandle(FOLDER, { create: true });
    await removeQuietly(root, id);
}

/** Removes one file from beside a transfer's others. */
export const removeFile = async (id, name) => removeQuietly(await folderOf(id), name);

export async function removeAllFiles() {
    if (available()) await removeQuietly(await navigator.storage.getDirectory(), FOLDER);
}

/**
 * How much Plop may still keep here besides the bytes it holds, or infinity where the browser doesn't say.
 * Safari's own count can't be trusted: it includes several times what was written to files that were just open.
 */
export async function freeSpace(held) {
    const { quota, usage } = await navigator.storage.estimate?.() ?? {};
    return quota === undefined ? Infinity : Math.max(0, quota - Math.min(usage, held));
}
