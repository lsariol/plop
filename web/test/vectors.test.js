// The vectors every client is tested against: protocol/vectors/v1.json.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { b64, sha256, tuple, unb64, utf8 } from '../js/engine/bytes.js';
import * as content from '../js/engine/content.js';
import { deviceId, keysAreValid } from '../js/engine/keys.js';
import * as pairing from '../js/engine/pairing.js';
import { makeStatement, statementIsValid, trustedBy } from '../js/engine/trust.js';
import { identityOf } from './keys.js';

const vectors = JSON.parse(readFileSync(new URL('../../protocol/vectors/v1.json', import.meta.url), 'utf8'));
const deviceNamed = (name) => vectors.devices.find((d) => d.name === name);

test('labels and fields encode the same', () => {
    for (const v of vectors.encoding) {
        assert.equal(b64(tuple(v.label, ...v.fields.map((f) => unb64(f)))), v.out, v.label);
    }
});

test('base64url has one spelling', () => {
    assert.deepEqual(unb64('AQID'), new Uint8Array([1, 2, 3]));
    for (const bad of ['AQID=', 'AQ==', 'AQI+', 'AQI/', 'AR', 'A', 'AQ\n', 'AQ ID', null]) {
        assert.throws(() => unb64(bad), `${bad} was accepted`);
    }
    assert.throws(() => unb64('AQID', 4));
});

for (const v of vectors.devices) {
    test(`the keys of ${v.name}`, async () => {
        const identity = await identityOf(v);
        assert.equal(b64(await deviceId(identity.signPub)), v.device_id);
        assert.deepEqual(await identity.statement(v.account_id), v.statement);
        assert.equal(await identity.proof(v.account_id, v.challenge), v.proof);

        const device = { id: v.device_id, ...v.statement };
        assert.ok(await keysAreValid(v.account_id, device));
        const other = vectors.devices.find((d) => d !== v);
        for (const wrong of [
            { id: other.device_id },
            { sign_pub: other.statement.sign_pub },
            { enc_pub: other.statement.enc_pub },
            { key_no: v.statement.key_no + 1 },
            { key_no: 0 },
            { key_sig: other.statement.key_sig },
            { enc_pub: undefined },
        ]) {
            assert.equal(await keysAreValid(v.account_id, { ...device, ...wrong }), false, JSON.stringify(wrong));
        }
        assert.equal(await keysAreValid(vectors.transfer.transfer_id, device), false, 'another account');
    });
}

for (const v of vectors.trust) {
    test(`trust: ${v.name}`, async () => {
        const valid = [];
        for (const s of v.statements) if (await statementIsValid(v.account_id, s)) valid.push(s);
        assert.deepEqual([...trustedBy(v.me, valid)].sort(), [...v.trusted].sort());
    });
}

test('own statements are valid, and only for their account', async () => {
    const v = deviceNamed('pc');
    const statement = await makeStatement(await identityOf(v), v.account_id, 'approval', deviceNamed('phone').device_id);
    assert.ok(await statementIsValid(v.account_id, statement));
    assert.equal(await statementIsValid(vectors.transfer.transfer_id, statement), false);
    assert.equal(await statementIsValid(v.account_id, { ...statement, kind: 'revocation' }), false);
    assert.equal(await statementIsValid(v.account_id, { ...statement, kind: 'greeting' }), false);
});

test('a QR code', async () => {
    const v = vectors.pairing_qr;
    const pair = { id: v.pairing_id, secret: v.secret };
    assert.equal(pairing.pairingLink('https://plop.example', pair, v.a), v.link);
    assert.deepEqual(pairing.parsePairing(new URL(v.link).hash), { ...pair, a: v.a });
    assert.equal(b64(await pairing.joinToken(pair)), v.join_token);
    assert.equal(b64(await pairing.pairingMac(v.account_id, pair, v.a, v.b)), v.mac);
    assert.ok(await pairing.pairingMacIsValid(v.account_id, pair, v.a, v.b, v.mac));
    assert.equal(await pairing.pairingMacIsValid(v.account_id, pair, v.b, v.a, v.mac), false);
    for (const bad of [
        '',
        '#settings',
        '#2.a.b.c',
        `#1.${v.pairing_id}.${v.secret}`,
        `#1.${v.pairing_id}.${v.secret}.${v.a}.x`,
        `#1.${v.pairing_id}.short.${v.a}`,
    ]) {
        assert.equal(pairing.parsePairing(bad), null, bad);
    }
});

test('the six digits', async () => {
    const v = vectors.sas;
    assert.equal(b64(await pairing.commitment(v.account_id, v.a, v.b, unb64(v.nonce_a))), v.commitment);
    const digits = await pairing.comparisonDigits(v.account_id, v.a, v.b, unb64(v.nonce_a), unb64(v.nonce_b));
    assert.equal(digits.replace(' ', ''), v.code);
    assert.match(digits, /^\d{3} \d{3}$/);
});

const t = vectors.transfer;
const route = {
    account: t.account_id,
    transfer: t.transfer_id,
    keyNo: t.key_no,
    sender: deviceNamed(t.sender).device_id,
    destination: deviceNamed(t.destination).device_id,
};
const sealedKey = unb64(t.sealed_key, 80);
const sealedManifest = unb64(t.sealed_manifest);

async function gunzip(bytes) {
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}

test('a sealed transfer opens', async () => {
    const to = await identityOf(deviceNamed(t.destination));
    const from = await identityOf(deviceNamed(t.sender));
    assert.ok(await content.transferIsSigned(route, from.signPub, sealedKey, sealedManifest, unb64(t.sender_sig, 64)));
    assert.equal(await content.transferIsSigned({ ...route, keyNo: 9 }, from.signPub, sealedKey, sealedManifest, unb64(t.sender_sig, 64)), false);

    const contentKey = await content.openKey(route, to, sealedKey);
    assert.equal(b64(contentKey), t.content_key);
    const sealer = await content.Sealer.create(t.transfer_id, contentKey);
    const manifest = await sealer.openJSON('manifest', sealedManifest);
    assert.deepEqual(manifest, JSON.parse(t.manifest));

    const pieces = content.piecesOf(manifest);
    assert.deepEqual(
        pieces.map(({ offset, ...p }) => p),
        t.chunks.map(({ chunk, file, piece, last, size }) => ({ chunk, file, piece, last, length: size })),
    );
    const hashes = manifest.files.map(() => []);
    for (const [i, c] of t.chunks.entries()) {
        const coded = await sealer.open('chunk', unb64(c.sealed), pieces[i]);
        const data = content.isCompressed(coded) ? await gunzip(coded.subarray(1)) : coded.subarray(1);
        assert.equal(new TextDecoder().decode(data), c.fill.repeat(Math.ceil(c.size / c.fill.length)).slice(0, c.size));
        const hash = await sha256(data);
        assert.equal(b64(hash), c.sha256);
        hashes[c.file].push(hash);
    }
    const trailer = await sealer.openJSON('trailer', unb64(t.sealed_trailer));
    assert.deepEqual(trailer, JSON.parse(t.trailer));
    for (const [i, f] of manifest.files.entries()) {
        assert.equal(await content.fileDigest(f.size, hashes[i]), trailer.digests[i], f.name);
    }
});

test('a receipt counts only for its transfer, result and signer', async () => {
    const to = unb64(deviceNamed(t.destination).statement.sign_pub);
    const hash = await sha256(sealedManifest);
    const receipt = unb64(t.receipt, 64);
    assert.ok(await content.receiptIsValid(route, to, hash, 'delivered', receipt));
    assert.equal(await content.receiptIsValid(route, to, hash, 'declined', receipt), false);
    assert.equal(await content.receiptIsValid(route, to, await sha256(utf8('other')), 'delivered', receipt), false);
    assert.equal(await content.receiptIsValid(route, unb64(deviceNamed(t.sender).statement.sign_pub), hash, 'delivered', receipt), false);
});
