import assert from 'node:assert/strict';
import { test } from 'node:test';

import { b64, concat, randomBytes, sha256, utf8 } from '../js/engine/bytes.js';
import { Sealer, encodePiece, fileDigest, piecesOf, sealKey, signTransfer } from '../js/engine/content.js';
import { makeKeys, openKeys } from '../js/engine/keys.js';
import { checkTrailer, openPiece, openTransfer, readManifest } from '../js/engine/opening.js';

const account = b64(randomBytes(16));
const [from, to] = await Promise.all([1, 2].map(async () => openKeys(await makeKeys())));
const unfit = (reason) => (err) => err.reason === reason || assert.fail(`${err.reason ?? err.stack} instead of ${reason}`);
const right = { v: 1, created_at: 1, chunk_size: 262144, text: 'hi' };

/** A transfer as the server hands it out, with whatever is wrong about it. */
async function transferOf(manifest, { keyNo = to.keyNo, chunks, sealed, signed = {} } = {}) {
    const id = b64(randomBytes(16));
    const route = { account, transfer: id, sender: from.id, destination: to.id, keyNo };
    const contentKey = randomBytes(32);
    const sealedKey = await sealKey(route, to.encPub, contentKey);
    const sealer = await Sealer.create(id, contentKey);
    const sealedManifest = sealed ?? (await sealer.sealJSON('manifest', manifest));
    const signature = await signTransfer({ ...route, ...signed }, from, sealedKey, sealedManifest);
    return {
        id,
        key_no: keyNo,
        sealed_key: b64(sealedKey),
        sealed_manifest: b64(sealedManifest),
        signature: b64(signature),
        chunks: chunks ?? piecesOf(manifest).length,
    };
}
const sender = { id: from.id, sign_pub: b64(from.signPub) };
const open = async (...args) => openTransfer(account, to, sender, await transferOf(...args));

test('a transfer opens, and names what is wrong with it otherwise', async () => {
    const { manifest, manifestHash } = await open({ ...right, files: [{ name: 'a', size: 300_000 }] });
    assert.deepEqual(manifest.files, [{ name: 'a', size: 300_000, type: '' }]);
    assert.equal(manifestHash.length, 43);

    await assert.rejects(open(right, { signed: { destination: b64(randomBytes(16)) } }), unfit('invalid_signature'));
    await assert.rejects(openTransfer(account, to, { ...sender, sign_pub: b64(to.signPub) }, await transferOf(right)), unfit('invalid_signature'));
    await assert.rejects(openTransfer(account, to, sender, { ...(await transferOf(right)), signature: 'no' }), unfit('invalid_signature'));
    await assert.rejects(open(right, { keyNo: to.keyNo + 1 }), unfit('cannot_open'));
    await assert.rejects(open(right, { sealed: randomBytes(100) }), unfit('cannot_open'));
    await assert.rejects(open(right, { chunks: 1 }), unfit('invalid_manifest'));
    await assert.rejects(open({ ...right, v: 2 }), unfit('unsupported_version'));
});

test('a manifest that breaks a rule is refused', () => {
    const file = { name: 'a', size: 1 };
    assert.deepEqual(readManifest({ ...right, extra: 1 }), { text: 'hi', tags: [], chunk_size: 262144, files: [] });
    assert.equal(readManifest({ ...right, files: Array(1000).fill(file) }).files.length, 1000);
    for (const bad of [
        null,
        'text',
        {},
        { ...right, v: '1' },
        { ...right, created_at: undefined },
        { ...right, text: '' },
        { ...right, text: 7 },
        { ...right, text: 'é'.repeat(131_073) },
        { ...right, chunk_size: 262145 },
        { ...right, chunk_size: 131072 },
        { ...right, chunk_size: 33554432 },
        { ...right, tags: 'work' },
        { ...right, tags: [''] },
        { ...right, tags: ['x'.repeat(51)] },
        { ...right, tags: Array(21).fill('a') },
        { ...right, files: {} },
        { ...right, files: [null] },
        { ...right, files: [{ size: 1 }] },
        { ...right, files: [{ name: 'a', size: -1 }] },
        { ...right, files: [{ name: 'a', size: 1.5 }] },
        { ...right, files: [{ name: 'a', size: 2 ** 53 }] },
        { ...right, files: Array(1001).fill(file) },
        { ...right, files: [{ name: 'a', size: Number.MAX_SAFE_INTEGER }] },
    ])
        assert.throws(() => readManifest(bad), unfit('invalid_manifest'), JSON.stringify(bad)?.slice(0, 100));
    assert.throws(() => readManifest({ ...right, v: 9 }), unfit('unsupported_version'));
});

test('a chunk opens only to exactly its piece', async () => {
    const sealer = await Sealer.create(b64(randomBytes(16)), randomBytes(32));
    const data = utf8('plop '.repeat(2000));
    const place = { chunk: 0, file: 0, piece: 0, last: true, offset: 0, length: data.length };
    const seal = (coded) => sealer.seal('chunk', coded, place);
    const byte = (...values) => new Uint8Array(values);
    const packed = await encodePiece(data, true);
    assert.deepEqual(await openPiece(sealer, place, await seal(packed)), data);
    assert.deepEqual(await openPiece(sealer, place, await seal(await encodePiece(data, false))), data);

    const cases = [
        [concat(byte(0), data.subarray(1)), 'wrong_size'],
        [concat(byte(0), data, byte(1)), 'wrong_size'],
        [await encodePiece(concat(data, data), true), 'wrong_size'],
        [await encodePiece(data.subarray(0, 5000), true), 'wrong_size'],
        [packed.subarray(0, 50), 'invalid_chunk'],
        [concat(packed, byte(1, 2, 3)), 'invalid_chunk'],
        [concat(byte(1), data), 'invalid_chunk'],
        [concat(byte(7), data), 'unsupported_codec'],
        [new Uint8Array(0), 'invalid_chunk'],
    ];
    for (const [i, [coded, reason]] of cases.entries()) await assert.rejects(openPiece(sealer, place, await seal(coded)), unfit(reason), `case ${i}`);
    await assert.rejects(openPiece(sealer, { ...place, chunk: 1 }, await seal(packed)), unfit('invalid_chunk'));
    await assert.rejects(openPiece(sealer, place, new Uint8Array(5)), unfit('invalid_chunk'));
});

test('the trailer has to fit every file', async () => {
    const sealer = await Sealer.create(b64(randomBytes(16)), randomBytes(32));
    const manifest = { chunk_size: 10, files: [{ size: 15 }, { size: 0 }, { size: 3 }] };
    const hashes = await Promise.all([1, 2, 3].map((n) => sha256(new Uint8Array([n]))));
    const digests = await Promise.all([fileDigest(15, hashes.slice(0, 2)), fileDigest(0, []), fileDigest(3, hashes.slice(2))]);
    const check = async (trailer) => checkTrailer(sealer, manifest, b64(await sealer.sealJSON('trailer', trailer)), hashes);
    await check({ v: 1, digests });
    await assert.rejects(check({ v: 1, digests: [digests[0], digests[1], digests[0]] }), unfit('digest_mismatch'));
    await assert.rejects(check({ v: 1, digests: digests.slice(1) }), unfit('invalid_trailer'));
    await assert.rejects(check({ v: 1, digests: [1, 2, 3] }), unfit('invalid_trailer'));
    await assert.rejects(check({ v: 2 }), unfit('unsupported_version'));
    await assert.rejects(check(null), unfit('invalid_trailer'));
    await assert.rejects(checkTrailer(sealer, manifest, 'AAAA', hashes), unfit('invalid_trailer'));
});
