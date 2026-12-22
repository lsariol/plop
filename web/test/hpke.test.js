// The official vector of RFC 9180 for base mode with X25519, HKDF-SHA256 and AES-256-GCM.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as hpke from '../js/engine/hpke.js';
import { fromHex, privateKey, toHex } from './keys.js';

const vector = {
    info: '4f6465206f6e2061204772656369616e2055726e',
    skRm: '497b4502664cfea5d5af0b39934dac72242a74f8480451e1aee7d6a53320333d',
    pkRm: '430f4b9859665145a6b1ba274024487bd66f03a2dd577d7753c68d7d7d00c00c',
    skEm: '179d4b53b6365c45b600c4163b61d95cbc2f4d9e36f1695558dce265ab8bab11',
    pkEm: '6c93e09869df3402d7bf231bf540fadd35cd56be14f97178f0954db94b7fc256',
    pt: '4265617574792069732074727574682c20747275746820626561757479',
    aad: '436f756e742d30',
    ct: 'e5d84cd531cfb583096e7cfa9641bd3079cf3a91cda813c52deb5f512be9931980a41de125a925cdad859d5b7a',
};
const v = Object.fromEntries(Object.entries(vector).map(([name, hex]) => [name, fromHex(hex)]));

test('sealing gives the published ciphertext', async () => {
    const oneTime = {
        privateKey: await privateKey('X25519', v.skEm),
        publicKey: await crypto.subtle.importKey('raw', v.pkEm, 'X25519', true, []),
    };
    assert.equal(toHex(await hpke.seal(v.pkRm, v.info, v.aad, v.pt, oneTime)), vector.pkEm + vector.ct);
});

test('opening gives the published text', async () => {
    const sealed = fromHex(vector.pkEm + vector.ct);
    assert.equal(toHex(await hpke.open(await privateKey('X25519', v.skRm), v.pkRm, v.info, v.aad, sealed)), vector.pt);
});

test('a changed message or context is refused', async () => {
    const key = await privateKey('X25519', v.skRm);
    const sealed = await hpke.seal(v.pkRm, v.info, v.aad, v.pt);
    assert.equal(toHex(await hpke.open(key, v.pkRm, v.info, v.aad, sealed)), vector.pt);
    await assert.rejects(hpke.open(key, v.pkRm, v.aad, v.aad, sealed));
    await assert.rejects(hpke.open(key, v.pkRm, v.info, v.info, sealed));
    sealed[40] ^= 1;
    await assert.rejects(hpke.open(key, v.pkRm, v.info, v.aad, sealed));
});
