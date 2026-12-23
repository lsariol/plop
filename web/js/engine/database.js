// What this device keeps in the browser: named values, and a record of each send.

import { ApiError } from './api.js';

const NAME = 'plop';
const VALUES = 'values';
const SENDS = 'sends';
const CANCEL = 'cancel ';
/** Opening takes a moment, but sometimes a browser never answers. */
const PATIENCE = 3_000;

let connection;

function open(version) {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(NAME, version);
        let late = false;
        const patience = setTimeout(() => {
            late = true;
            reject(new Error('storage: the browser did not answer'));
        }, PATIENCE);
        request.onupgradeneeded = () => {
            request.result.createObjectStore(VALUES);
            request.result.createObjectStore(SENDS, { keyPath: 'key' });
        };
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
    connection ??= open(1).catch((err) => {
        // A later Plop was here, before the server went back to this one or in another tab. It only added to what's there.
        if (err?.name === 'VersionError') return open();
        throw err;
    }).catch((err) => {
        connection = undefined;
        throw err;
    });
    return connection;
}

async function attempt(stores, mode, act) {
    const db = await connect();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(stores, mode);
        const request = act(transaction);
        transaction.oncomplete = () => resolve(request?.result);
        transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('storage: the change was stopped'));
    });
}

/** Tries again on a new connection: an iPhone drops the old one while the app sleeps. */
async function run(stores, mode, act) {
    try {
        return await attempt(stores, mode, act);
    } catch {
        connection = undefined;
    }
    try {
        return await attempt(stores, mode, act);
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

export const clear = () => run([VALUES, SENDS], 'readwrite', (t) => {
    t.objectStore(VALUES).clear();
    t.objectStore(SENDS).clear();
});
