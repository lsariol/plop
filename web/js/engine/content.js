// What a transfer holds, and how it's sealed.

import { b64, concat, fromUtf8, hkdf, randomBytes, sha256, tuple, u64, unb64, utf8 } from './bytes.js';
import * as hpke from './hpke.js';
import { verify } from './keys.js';

const subtle = crypto.subtle;
const EMPTY = new Uint8Array(0);

export const CHUNK_SIZE = 4 * 1024 * 1024;
export const MAX_TEXT = 256 * 1024;
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 50;
export const MAX_FILES = 1000;

const SEAL_OVERHEAD = 12 + 16;
export const CODEC_STORED = 0;
export const CODEC_GZIP = 1;

// ─── Keys and signatures ──────────────────────────────────────────────────

/** The fields every seal and signature of a transfer is bound to. A route's IDs are in text form. */
const routeFields = (r) => [r.account, r.transfer, r.sender, r.destination].map((id) => unb64(id, 16));

const keyInfo = (r) => tuple('transfer-key', ...routeFields(r), u64(r.keyNo));

export const sealKey = (route, encPub, contentKey) => hpke.seal(encPub, keyInfo(route), EMPTY, contentKey);

export const openKey = (route, identity, sealed) => hpke.open(identity.encKey, identity.encPub, keyInfo(route), EMPTY, sealed);

async function transferBytes(route, sealedKey, sealedManifest) {
    return tuple('transfer', ...routeFields(route), u64(route.keyNo), await sha256(sealedKey), await sha256(sealedManifest));
}

export async function signTransfer(route, identity, sealedKey, sealedManifest) {
    return identity.sign(await transferBytes(route, sealedKey, sealedManifest));
}

export async function transferIsSigned(route, senderSignPub, sealedKey, sealedManifest, signature) {
    return verify(senderSignPub, await transferBytes(route, sealedKey, sealedManifest), signature);
}

const receiptBytes = (route, manifestHash, result) => tuple('receipt', ...routeFields(route), manifestHash, utf8(result));

export const signReceipt = (route, identity, manifestHash, result) => identity.sign(receiptBytes(route, manifestHash, result));

/** Whether the destination itself signed what became of a transfer. */
export async function receiptIsValid(route, destinationSignPub, manifestHash, result, receipt) {
    return verify(destinationSignPub, receiptBytes(route, manifestHash, result), receipt);
}

// ─── Sealing ──────────────────────────────────────────────────────────────

/** Seals and opens one transfer's manifest, chunks and trailer. */
export class Sealer {
    static async create(transfer, contentKey) {
        const sealer = new Sealer();
        sealer.transfer = unb64(transfer, 16);
        for (const purpose of ['manifest', 'chunk', 'trailer']) {
            const raw = await hkdf(contentKey, sealer.transfer, purpose);
            sealer[purpose] = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
        }
        return sealer;
    }

    aad(purpose, place) {
        if (purpose !== 'chunk') return tuple(purpose, this.transfer);
        return tuple('chunk', this.transfer, u64(place.chunk), u64(place.file), u64(place.piece), new Uint8Array([place.last ? 1 : 0]));
    }

    /** Seals under a random nonce, written in front. A chunk needs its place. */
    async seal(purpose, plain, place) {
        const iv = randomBytes(12);
        return concat(iv, await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.aad(purpose, place) }, this[purpose], plain));
    }

    async open(purpose, sealed, place) {
        const iv = sealed.subarray(0, 12);
        const plain = await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: this.aad(purpose, place) }, this[purpose], sealed.subarray(12));
        return new Uint8Array(plain);
    }

    sealJSON(purpose, value) {
        return this.seal(purpose, utf8(JSON.stringify(value)));
    }

    async openJSON(purpose, sealed) {
        return JSON.parse(fromUtf8(await this.open(purpose, sealed)));
    }
}

// ─── Pieces ───────────────────────────────────────────────────────────────

/** Every chunk of a manifest's files, in order. An empty file has none. */
export function piecesOf(manifest) {
    const pieces = [];
    manifest.files?.forEach(({ size }, file) => {
        for (let offset = 0; offset < size; offset += manifest.chunk_size) {
            const length = Math.min(manifest.chunk_size, size - offset);
            pieces.push({ chunk: pieces.length, file, piece: offset / manifest.chunk_size, last: offset + length === size, offset, length });
        }
    });
    return pieces;
}

/** The most a sealed piece can come to: nothing is compressed unless that makes it smaller. */
export const mostSealed = (piece) => piece.length + 1 + SEAL_OVERHEAD;

export const mostSealedBytes = (pieces) => pieces.reduce((n, p) => n + mostSealed(p), 0);

/** What sending some files counts for against the account's limits: a little more than the files themselves. */
export const bytesToSend = (files) => mostSealedBytes(piecesOf({ files, chunk_size: CHUNK_SIZE }));

async function through(bytes, stream) {
    const response = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await response.arrayBuffer());
}

/** How much of a piece is tried before all of it is compressed: two slices this long. */
const SAMPLE = 32 * 1024;
const gzip = (bytes) => through(bytes, new CompressionStream('gzip'));

/** Whether a piece gets smaller, from a little of it. That costs next to nothing, and compressing all of it does. */
async function seemsWorthIt(data) {
    if (data.length <= 2 * SAMPLE) return true;
    const from = (part) => Math.floor((data.length - SAMPLE) * part);
    const sample = concat(...[0.25, 0.75].map((part) => data.subarray(from(part), from(part) + SAMPLE)));
    return (await gzip(sample)).length < sample.length * 0.9;
}

/** Puts the codec in front of a piece, compressed if it's worth it. */
export async function encodePiece(data, compress) {
    if (compress && (await seemsWorthIt(data))) {
        const smaller = await gzip(data);
        if (smaller.length < data.length * 0.95) return concat(new Uint8Array([CODEC_GZIP]), smaller);
    }
    return concat(new Uint8Array([CODEC_STORED]), data);
}

export const isCompressed = (coded) => coded[0] !== CODEC_STORED;

const PACKED_TYPES =
    /^(image\/(?!svg|bmp|tiff)|video\/|audio\/(?!wav|x-wav|aiff)|application\/(zip|gzip|x-7z|x-rar|vnd\.rar|vnd\.openxmlformats|epub|java-archive))/;
const PACKED_NAMES =
    /\.(jpe?g|png|gif|webp|avif|hei[cf]|mp4|m4[av]|mov|mkv|webm|avi|mp3|aac|ogg|opus|flac|zip|gz|tgz|7z|rar|xz|zst|bz2|docx|xlsx|pptx|epub|jar|apk|ipa|dmg|msi)$/i;

/** Whether trying to compress a file is worth the work: photos, videos and archives already are. */
export const worthCompressing = (file) => !PACKED_TYPES.test(file.type) && !PACKED_NAMES.test(file.name);

/** A file's digest, from the hashes of its pieces before compression. */
export async function fileDigest(size, hashes) {
    return b64(await sha256(tuple('file', u64(size), concat(...hashes))));
}
