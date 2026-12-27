// Fetches, opens and writes what's received. It's a worker because Safari writes to a website's private
// files only there, and so the page stays quick.

import { ApiError, getChunk, setClientName } from './api.js';
import { equal, sha256 } from './bytes.js';
import { Sealer, mostSealed, piecesOf } from './content.js';
import { Unfit, openPiece } from './opening.js';

/** Holds a folder for each transfer, with its files under their numbers: a sender's name is never used for one. */
const FOLDER = 'received';
const PROGRESS_INTERVAL = 200;

const root = async (create) => (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER, { create });

/** A transfer being received: how to open it, and its files that are open for writing. */
class Incoming {
    #open = new Map(); // by number, promises of handles
    stopped = new AbortController();

    constructor(id, manifest, sealer) {
        Object.assign(this, { id, manifest, sealer, pieces: piecesOf(manifest) });
    }

    async #folder() {
        this.folder ??= await (await root(true)).getDirectoryHandle(this.id, { create: true });
        return this.folder;
    }

    async #openFile(number) {
        const file = await (await this.#folder()).getFileHandle(String(number), { create: true });
        return file.createSyncAccessHandle();
    }

    /** Runs something with an open file, which stays open until the next flush. */
    async #with(number, act) {
        for (;;) {
            this.stopped.signal.throwIfAborted(); // nothing would close a file opened from here on
            if (!this.#open.has(number)) this.#open.set(number, this.#openFile(number));
            const opening = this.#open.get(number);
            let handle;
            try {
                handle = await opening;
            } catch (err) {
                if (this.#open.get(number) === opening) this.#open.delete(number);
                throw err;
            }
            if (this.#open.get(number) === opening) return act(handle); // else it was closed meanwhile
        }
    }

    /** Fetches a chunk, checks it and writes its piece. Returns the piece's hash, and how long the chunk was. */
    async fetch(chunk) {
        const piece = this.pieces[chunk];
        const { signal } = this.stopped;
        let told = 0;
        const sealed = await getChunk(this.id, chunk, mostSealed(piece), {
            signal,
            onProgress: (length, whole) => {
                if (Date.now() - told < PROGRESS_INTERVAL) return;
                told = Date.now();
                postMessage({ progress: { id: this.id, chunk, done: Math.min(length / whole, 1) * piece.length, sealed: length } });
            },
        });
        if (!sealed) throw new Unfit('invalid_chunk');
        return this.store(chunk, sealed);
    }

    /** Checks a sealed chunk and writes its piece. Returns the same. */
    async store(chunk, sealed) {
        const piece = this.pieces[chunk];
        const { signal } = this.stopped;
        const data = await openPiece(this.sealer, piece, sealed);
        const hash = await sha256(data);
        signal.throwIfAborted();
        await this.#with(piece.file, (handle) => {
            if (handle.write(data, { at: piece.offset }) !== data.length) throw new ApiError('storage_full', 'The storage is full.');
        });
        return { hash, sealed: sealed.length };
    }

    /** Puts everything written so far safely on the device. */
    async flush() {
        for (const [number, opening] of [...this.#open]) {
            const handle = await opening.catch(() => null);
            if (this.#open.get(number) !== opening) continue;
            this.#open.delete(number);
            try {
                handle?.flush();
            } finally {
                handle?.close();
            }
        }
    }

    /** Finds the chunks that aren't in the files as they were recorded. */
    async check(recorded) {
        const lost = [];
        for (const [chunk, hash] of recorded) {
            const piece = this.pieces[chunk];
            const data = new Uint8Array(piece.length);
            const read = await this.#with(piece.file, (handle) => handle.read(data, { at: piece.offset }));
            if (read !== piece.length || !equal(await sha256(data), hash)) lost.push(chunk);
        }
        await this.flush();
        return lost;
    }

    /** Makes the empty files, and returns whether every file has its size. */
    async finish() {
        let right = true;
        for (const [number, { size }] of this.manifest.files.entries()) {
            right &&= await this.#with(number, (handle) => handle.getSize()) === size;
            await this.flush();
        }
        return right;
    }

    async close() {
        this.stopped.abort();
        await this.flush();
    }
}

const incoming = new Map();

async function forget(id) {
    const transfer = incoming.get(id);
    incoming.delete(id);
    await transfer?.close();
}

async function removeFolder(id) {
    try {
        await (await root(false)).removeEntry(id, { recursive: true });
    } catch (err) {
        if (err.name !== 'NotFoundError') throw err;
    }
}

const operations = {
    /** Whether this browser can do everything receiving takes. */
    async probe() {
        if (typeof DecompressionStream === 'undefined') return false;
        const folder = await navigator.storage.getDirectory();
        const name = `probe ${Math.random()}`; // several tabs may do this at once
        const file = await folder.getFileHandle(name, { create: true });
        const handle = await file.createSyncAccessHandle();
        handle.write(new Uint8Array(1), { at: 0 });
        handle.flush();
        const works = handle.getSize() === 1;
        handle.close();
        await folder.removeEntry(name);
        return works;
    },

    /** Without a content key, what's here can only be checked. */
    async open({ id, manifest, contentKey, client }) {
        setClientName(client);
        await forget(id);
        incoming.set(id, new Incoming(id, manifest, contentKey && await Sealer.create(id, contentKey)));
    },

    fetch: ({ id, chunk }) => incoming.get(id).fetch(chunk),
    store: ({ id, chunk, sealed }) => incoming.get(id).store(chunk, sealed),
    flush: ({ id }) => incoming.get(id).flush(),
    check: ({ id, recorded }) => incoming.get(id).check(recorded),
    finish: ({ id }) => incoming.get(id).finish(),
    close: ({ id }) => forget(id),

    async remove({ id }) {
        await forget(id);
        await removeFolder(id);
    },

    /** Removes the folders of transfers nobody knows any more. */
    async sweep({ keep }) {
        for await (const name of (await root(true)).keys()) {
            if (!keep.has(name)) await removeFolder(name);
        }
    },

    /** Keeps a small file beside a transfer's own. */
    async write({ id, name, data }) {
        const folder = await (await root(false)).getDirectoryHandle(id);
        const handle = await (await folder.getFileHandle(name, { create: true })).createSyncAccessHandle();
        try {
            handle.truncate(0);
            handle.write(data, { at: 0 });
            handle.flush();
        } finally {
            handle.close();
        }
    },
};

/** What of an error the page needs, since only plain values survive the way there. */
function describe(err) {
    if (err instanceof Unfit) return { reason: err.reason };
    if (err instanceof ApiError) return { code: err.code, message: err.message, status: err.status, retryAfter: err.retryAfter };
    return { code: err.name === 'QuotaExceededError' ? 'storage_full' : 'storage_failed', message: `storage: ${err.name}: ${err.message}` };
}

addEventListener('message', async ({ data: { call, operation, values } }) => {
    try {
        postMessage({ call, result: await operations[operation](values) });
    } catch (err) {
        postMessage({ call, error: describe(err) });
    }
});
