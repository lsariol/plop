// Opening and checking what another device sent, by the reasons for which a transfer can fail.

import { b64, equal, fromUtf8, sha256, unb64, utf8 } from './bytes.js';
import { CODEC_GZIP, CODEC_STORED, MAX_FILES, MAX_TAGS, MAX_TAG_LENGTH, MAX_TEXT, Sealer, fileDigest, openKey, transferIsSigned } from './content.js';

const MAX_SEALED_MANIFEST = 1024 * 1024;
const SMALLEST_CHUNKS = 256 * 1024;
const LARGEST_CHUNKS = 16 * 1024 * 1024;
const MOST_CHUNKS = 2 ** 32;

/** Content that can't be right, however often it's fetched. `reason` is what its sender is told. */
export class Unfit extends Error {
    constructor(reason) {
        super(`A transfer can't be opened: ${reason}.`);
        this.reason = reason;
    }
}

async function orUnfit(reason, act) {
    try {
        return await act();
    } catch {
        throw new Unfit(reason);
    }
}

/** How many chunks a manifest's files make, without listing them, since their sizes are only claims. */
export const countChunks = ({ files, chunk_size: chunkSize }) => files.reduce((n, f) => n + Math.ceil(f.size / chunkSize), 0);

/** Reads a manifest, and refuses one that breaks a rule. What's absent comes back empty. */
export function readManifest(value) {
    if (typeof value !== 'object' || value === null) throw new Unfit('invalid_manifest');
    if (value.v !== 1) throw new Unfit(Number.isInteger(value.v) ? 'unsupported_version' : 'invalid_manifest');
    const { created_at: createdAt, chunk_size: chunkSize } = value;
    const [text, tags, files] = [value.text ?? '', value.tags ?? [], value.files ?? []];
    const manifest = {
        text,
        tags,
        chunk_size: chunkSize,
        files: Array.isArray(files) ? files.map((f) => ({ name: f?.name, size: f?.size, type: f?.type ?? '' })) : [],
    };
    const isRight =
        Number.isInteger(createdAt) &&
        Number.isInteger(chunkSize) &&
        chunkSize >= SMALLEST_CHUNKS &&
        chunkSize <= LARGEST_CHUNKS &&
        Number.isInteger(Math.log2(chunkSize)) &&
        typeof text === 'string' &&
        utf8(text).length <= MAX_TEXT &&
        Array.isArray(tags) &&
        tags.length <= MAX_TAGS &&
        tags.every((tag) => typeof tag === 'string' && tag !== '' && [...tag].length <= MAX_TAG_LENGTH) &&
        Array.isArray(files) &&
        files.length <= MAX_FILES &&
        manifest.files.every((f) => typeof f.name === 'string' && typeof f.type === 'string' && Number.isSafeInteger(f.size) && f.size >= 0) &&
        (text !== '' || files.length > 0) &&
        countChunks(manifest) < MOST_CHUNKS;
    if (!isRight) throw new Unfit('invalid_manifest');
    return manifest;
}

/** Checks who sent a transfer, then opens its key and manifest. `sender` must be a trusted device whose keys were checked. */
export async function openTransfer(account, identity, sender, transfer) {
    const route = {
        account,
        transfer: transfer.id,
        sender: sender.id,
        destination: identity.id,
        keyNo: transfer.key_no,
    };
    const [sealedKey, sealedManifest, signature] = await orUnfit('invalid_signature', () =>
        [transfer.sealed_key, transfer.sealed_manifest, transfer.signature].map((part) => unb64(part)),
    );
    if (!(await transferIsSigned(route, unb64(sender.sign_pub, 32), sealedKey, sealedManifest, signature))) throw new Unfit('invalid_signature');
    if (transfer.key_no !== identity.keyNo) throw new Unfit('cannot_open');
    const contentKey = await orUnfit('cannot_open', () => openKey(route, identity, sealedKey));
    if (sealedManifest.length > MAX_SEALED_MANIFEST) throw new Unfit('invalid_manifest');
    const sealer = await Sealer.create(transfer.id, contentKey);
    const plain = await orUnfit('cannot_open', () => sealer.open('manifest', sealedManifest));
    const manifest = readManifest(await orUnfit('invalid_manifest', () => JSON.parse(fromUtf8(plain))));
    if (countChunks(manifest) !== transfer.chunks) throw new Unfit('invalid_manifest');
    return { route, contentKey, sealer, manifest, manifestHash: b64(await sha256(sealedManifest)) };
}

/** Unpacks one gzip member, and stops as soon as it's longer than it should be. */
async function gunzip(packed, length) {
    const data = new Uint8Array(length);
    const reader = new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    let at = 0;
    for (;;) {
        const { done, value } = await orUnfit('invalid_chunk', () => reader.read());
        if (done) break;
        if (at + value.length > length) {
            reader.cancel().catch(() => {});
            throw new Unfit('wrong_size');
        }
        data.set(value, at);
        at += value.length;
    }
    if (at !== length) throw new Unfit('wrong_size');
    return data;
}

/** Opens a sealed chunk, and returns its piece of a file, which must have exactly the size expected. */
export async function openPiece(sealer, piece, sealed) {
    const coded = await orUnfit('invalid_chunk', () => sealer.open('chunk', sealed, piece));
    if (coded.length === 0) throw new Unfit('invalid_chunk');
    const data = coded.subarray(1);
    if (coded[0] === CODEC_GZIP) return gunzip(data, piece.length);
    if (coded[0] !== CODEC_STORED) throw new Unfit('unsupported_codec');
    if (data.length !== piece.length) throw new Unfit('wrong_size');
    return data;
}

/** Checks the files' digests in the trailer against the hashes of the pieces, in the order of the chunks. */
export async function checkTrailer(sealer, manifest, sealedTrailer, hashes) {
    const trailer = await orUnfit('invalid_trailer', () => sealer.openJSON('trailer', unb64(sealedTrailer)));
    if (trailer?.v !== 1) throw new Unfit(Number.isInteger(trailer?.v) ? 'unsupported_version' : 'invalid_trailer');
    if (!Array.isArray(trailer.digests) || trailer.digests.length !== manifest.files.length) throw new Unfit('invalid_trailer');
    let next = 0;
    for (const [i, { size }] of manifest.files.entries()) {
        const expected = await orUnfit('invalid_trailer', () => unb64(trailer.digests[i], 32));
        const pieces = Math.ceil(size / manifest.chunk_size);
        const digest = await fileDigest(size, hashes.slice(next, next + pieces));
        next += pieces;
        if (!equal(expected, unb64(digest))) throw new Unfit('digest_mismatch');
    }
}
