// Requests to the server.

import { base64 } from './bytes.js';

const BASE = '/api/v1';
const TIMEOUT = 30_000;
/** A chunk that hasn't moved for this long is stuck, as after the phone slept. */
const CHUNK_STALLED = 45_000;

/** This app's name and release, which the server writes into the page. */
export const clientName = () => 'web/' + document.querySelector('meta[name="plop-version"]').content;

const TEMPORARY = ['unreachable', 'unavailable', 'internal', 'rate_limited', 'buffer_full', 'digest_mismatch'];

/** A refusal by the server, or a request that didn't get through. `code` says which. */
export class ApiError extends Error {
    constructor(code, message, { status = 0, retryAfter = 0, missing } = {}) {
        super(message);
        Object.assign(this, { code, status, retryAfter, missing });
    }

    /** Whether the same request may work later. */
    get temporary() {
        return TEMPORARY.includes(this.code);
    }
}

const unreachable = () => new ApiError('unreachable', "Couldn't reach the server.");

function errorFrom(status, retryAfter, text) {
    let error;
    try {
        ({ error } = JSON.parse(text));
    } catch { /* a page from something in between, such as Cloudflare */ }
    const wait = Math.max(0, Number(retryAfter) || 0) * 1000;
    if (!error?.code) return new ApiError('unavailable', 'The server is unavailable.', { status, retryAfter: wait });
    return new ApiError(error.code, error.message, { status, retryAfter: wait, missing: error.missing });
}

/** Sends a JSON request and returns the answer, or null when there's none. */
export async function request(method, path, body) {
    const headers = { 'Plop-Client': clientName() };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response, text;
    try {
        response = await fetch(BASE + path, {
            method, headers, body: body === undefined ? undefined : JSON.stringify(body),
            cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT),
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

/** Uploads one sealed chunk. XMLHttpRequest, unlike fetch, says how far it is. */
export function putChunk(transfer, n, sealed, digest, { signal, onProgress }) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        let stalled;
        const moving = () => {
            clearTimeout(stalled);
            stalled = setTimeout(() => xhr.abort(), CHUNK_STALLED);
        };
        const stop = () => xhr.abort();
        xhr.open('PUT', `${BASE}/transfers/${transfer}/chunks/${n}`);
        xhr.setRequestHeader('Plop-Client', clientName());
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('Content-Digest', `sha-256=:${base64(digest)}:`);
        xhr.upload.onprogress = (e) => {
            moving();
            onProgress(e.loaded / sealed.length);
        };
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) resolve();
            else reject(errorFrom(xhr.status, xhr.getResponseHeader('Retry-After'), xhr.responseText));
        };
        xhr.onerror = xhr.onabort = () => reject(unreachable());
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
