import assert from 'node:assert/strict';
import { test } from 'node:test';

import { b64, concat, randomBytes, utf8, wellFormed } from '../js/engine/bytes.js';
import * as content from '../js/engine/content.js';
import { keysAreValid, makeKeys, openKeys } from '../js/engine/keys.js';
import { lostWithout, trustedBy } from '../js/engine/trust.js';

const account = b64(randomBytes(16));

test('new keys can be stored, read back and used', async () => {
    const stored = structuredClone(await makeKeys());
    const identity = await openKeys(stored);
    assert.equal(identity.signKey.extractable, false);
    assert.equal(identity.encKey.extractable, false);
    assert.ok(await keysAreValid(account, { id: identity.id, ...(await identity.statement(account)) }));
    await assert.rejects(openKeys({ ...stored, signKey: null }));
    await assert.rejects(openKeys({ ...stored, encPub: randomBytes(32) }));
});

test('what one device seals, another opens', async () => {
    const [from, to] = await Promise.all([makeKeys(), makeKeys()].map(async (k) => openKeys(await k)));
    const route = { account, transfer: b64(randomBytes(16)), sender: from.id, destination: to.id, keyNo: 1 };
    const contentKey = randomBytes(32);
    const sealedKey = await content.sealKey(route, to.encPub, contentKey);
    assert.equal(sealedKey.length, 80);
    assert.deepEqual(await content.openKey(route, to, sealedKey), contentKey);
    await assert.rejects(content.openKey({ ...route, keyNo: 2 }, to, sealedKey));
    await assert.rejects(content.openKey(route, from, sealedKey));

    const sealer = await content.Sealer.create(route.transfer, contentKey);
    const place = { chunk: 1, file: 0, piece: 1, last: true };
    const sealed = await sealer.seal('chunk', utf8('hello'), place);
    assert.equal(sealed.length, 5 + 28);
    assert.deepEqual(await sealer.open('chunk', sealed, place), utf8('hello'));
    await assert.rejects(sealer.open('chunk', sealed, { ...place, last: false }));
    await assert.rejects(sealer.open('chunk', sealed, { ...place, chunk: 0 }));
    assert.notDeepEqual(await sealer.seal('chunk', utf8('hello'), place), sealed);
});

test('files are cut into pieces that cover them exactly', () => {
    const manifest = { chunk_size: 10, files: [{ size: 0 }, { size: 10 }, { size: 21 }, { size: 0 }] };
    assert.deepEqual(content.piecesOf(manifest), [
        { chunk: 0, file: 1, piece: 0, last: true, offset: 0, length: 10 },
        { chunk: 1, file: 2, piece: 0, last: false, offset: 0, length: 10 },
        { chunk: 2, file: 2, piece: 1, last: false, offset: 10, length: 10 },
        { chunk: 3, file: 2, piece: 2, last: true, offset: 20, length: 1 },
    ]);
    assert.deepEqual(content.piecesOf({ chunk_size: 10 }), []);
    assert.equal(content.mostSealedBytes(content.piecesOf(manifest)), 31 + 4 * 29);
});

test('a piece is compressed only when that helps', async () => {
    const text = utf8('plop '.repeat(1000));
    const coded = await content.encodePiece(text, true);
    assert.equal(coded[0], 1);
    assert.ok(coded.length < 200);
    assert.equal((await content.encodePiece(text, false))[0], 0);
    const noise = randomBytes(1000);
    assert.deepEqual(await content.encodePiece(noise, true), new Uint8Array([0, ...noise]));

    // Big pieces are tried first: noise with a little text at the front isn't worth it, text with a little noise is.
    const big = concat(...Array.from({ length: 5 }, () => randomBytes(60_000)));
    big.fill(32, 0, 60_000);
    assert.equal((await content.encodePiece(big, true))[0], 0);
    big.fill(32, 60_000, 280_000);
    assert.equal((await content.encodePiece(big, true))[0], 1);

    assert.ok(content.worthCompressing({ name: 'notes.txt', type: 'text/plain' }));
    assert.ok(content.worthCompressing({ name: 'drawing.svg', type: 'image/svg+xml' }));
    assert.ok(!content.worthCompressing({ name: 'IMG_1.HEIC', type: '' }));
    assert.ok(!content.worthCompressing({ name: 'beach', type: 'video/quicktime' }));
});

test('sending counts for a little more than the files', () => {
    assert.equal(content.bytesToSend([]), 0);
    assert.equal(content.bytesToSend([{ size: 0 }]), 0);
    assert.equal(content.bytesToSend([{ size: 5 }, { size: content.CHUNK_SIZE + 1 }]), 5 + 29 + content.CHUNK_SIZE + 29 + 1 + 29);
});

test('halves of characters are replaced', () => {
    assert.equal(wellFormed('a\ud83d'), 'a\ufffd');
    assert.equal(wellFormed('\ufeffplop 🦆'), '\ufeffplop 🦆');
});

test('removing a device can lose others', () => {
    const approval = (by, subject) => ({ kind: 'approval', by, subject });
    const statements = [approval('me', 'pc'), approval('pc', 'me'), approval('pc', 'laptop'), approval('laptop', 'pc'), approval('laptop', 'tablet')];
    assert.deepEqual([...trustedBy('me', statements)], ['me', 'pc', 'laptop', 'tablet']);
    assert.deepEqual(lostWithout('me', statements, 'pc'), ['laptop', 'tablet']);
    assert.deepEqual(lostWithout('me', statements, 'laptop'), ['tablet']);
    assert.deepEqual(lostWithout('me', [...statements, approval('me', 'laptop')], 'pc'), []);
    // A revoked device keeps trusting itself, but no one it was reached through.
    assert.deepEqual([...trustedBy('me', [...statements, { kind: 'revocation', by: 'pc', subject: 'me' }])], ['me', 'pc', 'laptop', 'tablet']);
});
