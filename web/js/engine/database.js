// What this device keeps in the browser: named values, and a record of each send.

const NAME = 'plop';
const VALUES = 'values';
const SENDS = 'sends';

let connection;

function connect() {
    connection ??= new Promise((resolve, reject) => {
        const request = indexedDB.open(NAME, 1);
        request.onupgradeneeded = () => {
            request.result.createObjectStore(VALUES);
            request.result.createObjectStore(SENDS, { keyPath: 'key' });
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            db.onclose = () => { connection = undefined; };
            db.onversionchange = () => { db.close(); connection = undefined; };
            resolve(db);
        };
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
        return attempt(stores, mode, act);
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

export const clear = () => run([VALUES, SENDS], 'readwrite', (t) => {
    t.objectStore(VALUES).clear();
    t.objectStore(SENDS).clear();
});
