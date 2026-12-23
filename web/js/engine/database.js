// What this device keeps in the browser: named values, and a record of each send and of everything it received.

import { ApiError } from './api.js';

const NAME = 'plop';
const VERSION = 2;
const VALUES = 'values';
const SENDS = 'sends';
const RECEIVED = 'received';
const PIECES = 'pieces'; // the hash of each piece that's safely in a file, by [transfer, chunk]
const CANCEL = 'cancel ';
/** Opening takes a moment, but sometimes a browser never answers. */
const PATIENCE = 3_000;
/** For what the server is told right afterwards: it has to be here even if the power fails. */
const SAFELY = { durability: 'strict' };

let connection;

/** Adds what a version brought. Nothing an earlier one uses may ever be changed or removed here. */
function upgrade(db, from) {
    if (from < 1) {
        db.createObjectStore(VALUES);
        db.createObjectStore(SENDS, { keyPath: 'key' });
    }
    if (from < 2) {
        db.createObjectStore(RECEIVED, { keyPath: 'id' });
        db.createObjectStore(PIECES);
    }
}

function open(version) {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(NAME, version);
        let late = false;
        const patience = setTimeout(() => {
            late = true;
            reject(new Error('storage: the browser did not answer'));
        }, PATIENCE);
        request.onupgradeneeded = ({ oldVersion }) => upgrade(request.result, oldVersion);
        request.onerror = () => {
            clearTimeout(patience);
            reject(request.error);
        };
        request.onsuccess = () => {
            clearTimeout(patience);
            const db = request.result;
            if (late) return db.close();
            db.onclose = () => { connection = undefined; };
            db.onversionchange = () => { db.close(); connection = undefined; };
            resolve(db);
        };
    });
}

function connect() {
    connection ??= open(VERSION).catch((err) => {
        // A later Plop was here, before the server went back to this one or in another tab. It only added to what's there.
        if (err?.name === 'VersionError') return open();
        throw err;
    }).catch((err) => {
        connection = undefined;
        throw err;
    });
    return connection;
}

async function attempt(stores, mode, act, options) {
    const db = await connect();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(stores, mode, options);
        const request = act(transaction);
        transaction.oncomplete = () => resolve(request?.result);
        transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('storage: the change was stopped'));
    });
}

/** Tries again on a new connection: an iPhone drops the old one while the app sleeps. */
async function run(stores, mode, act, options) {
    try {
        return await attempt(stores, mode, act, options);
    } catch {
        connection = undefined;
    }
    try {
        return await attempt(stores, mode, act, options);
    } catch (err) {
        connection = undefined;
        if (err?.name === 'QuotaExceededError') throw new ApiError('storage_full', "This device's storage is full.");
        console.warn('storage:', err);
        throw new ApiError('no_keys', "This browser can't keep this device's keys.");
    }
}

export const get = (key) => run(VALUES, 'readonly', (t) => t.objectStore(VALUES).get(key));
export const set = (key, value) => run(VALUES, 'readwrite', (t) => t.objectStore(VALUES).put(value, key));
export const remove = (...keys) => run(VALUES, 'readwrite', (t) => {
    keys.forEach((key) => t.objectStore(VALUES).delete(key));
});

export const allSends = () => run(SENDS, 'readonly', (t) => t.objectStore(SENDS).getAll());
export const saveSend = (record) => run(SENDS, 'readwrite', (t) => t.objectStore(SENDS).put(record));
export const removeSend = (key) => run(SENDS, 'readwrite', (t) => t.objectStore(SENDS).delete(key));

/** The records of sends whose transfers the server must still be told to cancel. */
export const cancels = () => run(VALUES, 'readonly', (t) => t.objectStore(VALUES).getAll(IDBKeyRange.bound(CANCEL, `${CANCEL}\uffff`)));
export const saveCancel = (record) => set(CANCEL + record.transfer, record);
export const removeCancel = (transfer) => remove(CANCEL + transfer);

export const clearSends = () => run(SENDS, 'readwrite', (t) => { t.objectStore(SENDS).clear(); });

/** A record of everything ever received, also of what was deleted since. */
export const allReceived = () => run(RECEIVED, 'readonly', (t) => t.objectStore(RECEIVED).getAll());

const piecesOf = (id) => IDBKeyRange.bound([id], [id, []]);

/**
 * Changes one received record in a single step, so two tabs can't undo each other's changes. `change` gets
 * the record as it is now, or undefined, and returns the new one, null to remove it, or undefined to
 * leave it. Returns what's there afterwards. A record that isn't being received any more needs no pieces.
 */
export async function changeReceived(id, change) {
    let now;
    await run([RECEIVED, PIECES], 'readwrite', (t) => {
        const records = t.objectStore(RECEIVED);
        records.get(id).onsuccess = ({ target }) => {
            const next = change(target.result);
            now = next === undefined ? target.result : next ?? undefined;
            if (next) records.put(next);
            else if (next === null) records.delete(id);
            if (next !== undefined && next?.state !== 'receiving') t.objectStore(PIECES).delete(piecesOf(id));
        };
    }, SAFELY);
    return now;
}

/** Sets the same values for several things in the Inbox in a single step. Returns their records. */
export async function setReceived(ids, values) {
    const changed = [];
    await run(RECEIVED, 'readwrite', (t) => {
        changed.length = 0; // it may run twice
        const records = t.objectStore(RECEIVED);
        for (const id of ids) {
            records.get(id).onsuccess = ({ target: { result: record } }) => {
                if (record?.state !== 'saved' || record.gone) return;
                changed.push({ ...record, ...values });
                records.put(changed.at(-1));
            };
        }
    }, SAFELY);
    return changed;
}

export const oneReceived = (id) => run(RECEIVED, 'readonly', (t) => t.objectStore(RECEIVED).get(id));

/** The [chunk, hash] pairs of a transfer's pieces that are safely in its files. */
export async function piecesHere(id) {
    const [keys, hashes] = await Promise.all([
        run(PIECES, 'readonly', (t) => t.objectStore(PIECES).getAllKeys(piecesOf(id))),
        run(PIECES, 'readonly', (t) => t.objectStore(PIECES).getAll(piecesOf(id))),
    ]);
    return keys.map(([, chunk], i) => [chunk, hashes[i]]);
}

export const savePieces = (id, pieces) => run(PIECES, 'readwrite', (t) => {
    for (const [chunk, hash] of pieces) t.objectStore(PIECES).put(hash, [id, chunk]);
}, SAFELY);

export const removePieces = (id, chunks) => run(PIECES, 'readwrite', (t) => {
    for (const chunk of chunks) t.objectStore(PIECES).delete([id, chunk]);
});

/** Erases the keys, all other values and the sends, and puts in these. What was received is separate. */
export const clear = (values = {}) => run([VALUES, SENDS], 'readwrite', (t) => {
    [VALUES, SENDS].forEach((store) => t.objectStore(store).clear());
    Object.entries(values).forEach(([key, value]) => t.objectStore(VALUES).put(value, key));
}, SAFELY);
export const clearReceived = () => run([RECEIVED, PIECES], 'readwrite', (t) => {
    [RECEIVED, PIECES].forEach((store) => t.objectStore(store).clear());
});
