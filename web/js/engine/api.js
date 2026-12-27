// Requests to the server.

import { base64, sha256 } from './bytes.js';

const BASE = '/api/v1';
const TIMEOUT = 30_000;
/** A download that hasn't moved for this long is stuck, as after the phone slept. */
const CHUNK_STALLED = 45_000;
/** The server breaks off a chunk that takes longer, and a download a little later. */
const CHUNK_TIME = 5 * 60_000;

let ownName;

/** This app's name and release, which the server writes into the page. */
export const clientName = () => (ownName ??= `web/${document.querySelector('meta[name="plop-version"]').content}`);

/** Workers have no page to read the name from, so they're told. */
export function setClientName(name) {
    ownName = name;
}

const TEMPORARY = ['unreachable', 'cut_short', 'unavailable', 'internal', 'rate_limited', 'buffer_full', 'digest_mismatch'];

/** A refusal by the server, or a request that didn't get through. `code` says which. */
export class ApiError extends Error {
    constructor(code, message, { status = 0, retryAfter = 0, missing, keepsReceived = false } = {}) {
        super(message);
        Object.assign(this, { code, status, retryAfter, missing, keepsReceived });
    }

    /** Whether the same request may work later. */
    get temporary() {
        return TEMPORARY.includes(this.code);
    }
}

const unreachable = () => new ApiError('unreachable', "Couldn't reach the server.");
const cutShort = () => new ApiError('cut_short', 'The connection was too slow for a chunk.');
/** Why a chunk that was begun at some time broke off. */
const brokenOff = (since) => (Date.now() - since >= CHUNK_TIME ? cutShort() : unreachable());

/** How long a Retry-After says to wait: it's a number of seconds, or a date. */
export function waitOf(retryAfter, now = Date.now()) {
    if (!retryAfter) return 0;
    const seconds = Number(retryAfter);
    return Math.max(0, Number.isNaN(seconds) ? (Date.parse(retryAfter) || now) - now : seconds * 1000);
}

function errorFrom(status, retryAfter, text) {
    let error;
    try {
        ({ error } = JSON.parse(text));
    } catch {
        /* a page from something in between, such as Cloudflare */
    }
    const wait = waitOf(retryAfter);
    if (!error?.code) return new ApiError('unavailable', 'The server is unavailable.', { status, retryAfter: wait });
    return new ApiError(error.code, error.message, { status, retryAfter: wait, missing: error.missing, keepsReceived: error.keep_received === true });
}

/** Sends a JSON request and returns the answer, or null when there's none. */
export async function request(method, path, body) {
    const headers = { 'Plop-Client': clientName() };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response, text;
    try {
        response = await fetch(BASE + path, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            cache: 'no-store',
            signal: AbortSignal.timeout(TIMEOUT),
        });
        text = await response.text();
    } catch {
        throw unreachable();
    }
    if (!response.ok) throw errorFrom(response.status, response.headers.get('Retry-After'), text);
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        throw new ApiError('unavailable', 'The server is unavailable.', { status: response.status });
    }
}

const contentDigest = (hash) => `sha-256=:${base64(hash)}:`;

/** The server has only words for an upload that took too long. */
const isCutShort = ({ code, message }) => code === 'invalid_request' && /cut short/.test(message);

/** Uploads one sealed chunk, which may stand still for `patience`. XMLHttpRequest, unlike fetch, says how far it is. */
export function putChunk(transfer, n, sealed, digest, { signal, onProgress, patience }) {
    return new Promise((resolve, reject) => {
        const since = Date.now();
        const xhr = new XMLHttpRequest();
        let stalled;
        const moving = () => {
            clearTimeout(stalled);
            stalled = setTimeout(() => xhr.abort(), patience);
        };
        const stop = () => xhr.abort();
        xhr.open('PUT', `${BASE}/transfers/${transfer}/chunks/${n}`);
        xhr.setRequestHeader('Plop-Client', clientName());
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('Content-Digest', contentDigest(digest));
        xhr.upload.onprogress = (e) => {
            moving();
            onProgress(e.loaded / sealed.length);
        };
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) return resolve();
            const err = errorFrom(xhr.status, xhr.getResponseHeader('Retry-After'), xhr.responseText);
            reject(isCutShort(err) ? cutShort() : err);
        };
        xhr.onerror = xhr.onabort = () => reject(brokenOff(since));
        xhr.onloadend = () => {
            clearTimeout(stalled);
            signal.removeEventListener('abort', stop);
        };
        signal.addEventListener('abort', stop);
        moving();
        xhr.send(sealed);
        if (signal.aborted) stop();
    });
}

/** Reads an answer's body, or returns null if it's longer than it can be. */
async function readBody(response, most, onProgress) {
    const whole = Number(response.headers.get('Content-Length')) || most;
    const body = new Uint8Array(most);
    let length = 0;
    const reader = response.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) return body.subarray(0, length);
        if (length + value.length > most) return null;
        body.set(value, length);
        length += value.length;
        onProgress(length, whole);
    }
}

/** Downloads one sealed chunk of at most `most` bytes. Returns null when it's longer than that. */
export async function getChunk(transfer, n, most, { signal, onProgress }) {
    const since = Date.now();
    const stop = new AbortController();
    const abort = () => stop.abort();
    let stalled;
    const moving = () => {
        clearTimeout(stalled);
        stalled = setTimeout(abort, CHUNK_STALLED);
    };
    signal.addEventListener('abort', abort);
    moving();
    try {
        const response = await fetch(`${BASE}/transfers/${transfer}/chunks/${n}`, {
            headers: { 'Plop-Client': clientName() },
            cache: 'no-store',
            signal: stop.signal,
        });
        if (!response.ok) throw errorFrom(response.status, response.headers.get('Retry-After'), await response.text());
        const sealed = await readBody(response, most, (length, whole) => {
            moving();
            onProgress(length, whole);
        });
        if (!sealed) return null;
        const expected = response.headers.get('Content-Digest');
        // Bytes changed on the way are asked for again; only what the sender got wrong is final.
        if (expected && expected !== contentDigest(await sha256(sealed))) throw new ApiError('digest_mismatch', 'A chunk arrived damaged.');
        return sealed;
    } catch (err) {
        throw err instanceof ApiError ? err : brokenOff(since);
    } finally {
        clearTimeout(stalled);
        signal.removeEventListener('abort', abort);
        stop.abort();
    }
}
