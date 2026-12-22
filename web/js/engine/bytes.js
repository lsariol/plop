// Encodings shared by everything signed, sealed or sent.

const subtle = crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

export const utf8 = (text) => encoder.encode(text);
export const fromUtf8 = (bytes) => decoder.decode(bytes);

/** Replaces halves of surrogate pairs, which not every receiver can read. */
export const wellFormed = (text) => fromUtf8(utf8(text));

export function concat(...parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p instanceof Uint8Array ? p : new Uint8Array(p), at);
        at += p.byteLength;
    }
    return out;
}

export function randomBytes(n) {
    return crypto.getRandomValues(new Uint8Array(n));
}

export async function sha256(bytes) {
    return new Uint8Array(await subtle.digest('SHA-256', bytes));
}

/** Compares without stopping at the first difference. */
export function equal(a, b) {
    if (a.length !== b.length) return false;
    let difference = 0;
    for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
    return difference === 0;
}

/** Plain base64, for the Content-Digest header. */
export function base64(bytes) {
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(text);
}

/** Unpadded base64url. */
export function b64(bytes) {
    return base64(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** Reads unpadded base64url, refusing every other spelling of the same bytes. */
export function unb64(text, length) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
        throw new Error('not base64url');
    }
    const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    if (b64(bytes) !== text) throw new Error('not base64url');
    if (length !== undefined && bytes.length !== length) throw new Error(`expected ${length} bytes, got ${bytes.length}`);
    return bytes;
}

function u32(n) {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, n);
    return out;
}

/** An 8-byte big-endian integer. */
export function u64(n) {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${n} isn't a whole number this can encode`);
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, BigInt(n));
    return out;
}

const LABELS = 'plop/v1/';
export const label = (purpose) => utf8(LABELS + purpose);

/** A label and its fields, each after its length, so two inputs never encode the same. */
export function tuple(purpose, ...fields) {
    return concat(...[label(purpose), ...fields].flatMap((f) => [u32(f.byteLength), f]));
}

export async function hkdf(secret, salt, purpose) {
    const key = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: label(purpose) }, key, 256));
}

export async function hmac(key, data) {
    const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await subtle.sign('HMAC', k, data));
}
