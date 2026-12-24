// The signatures on the direct route's session descriptions: protocol/vectors/direct.json.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { sha256, tuple, unb64, utf8 } from '../js/engine/bytes.js';
import { identityOf } from './keys.js';

const read = (name) => JSON.parse(readFileSync(new URL(`../../protocol/vectors/${name}`, import.meta.url), 'utf8'));

test('offers and answers are signed the same', async () => {
    const v = read('direct.json');
    const { devices } = read('v1.json');
    const [sender, destination] = await Promise.all([v.sender, v.destination].map((name) => identityOf(devices.find((d) => d.name === name))));
    const isSigned = async (by, label, sig, ...sdps) => {
        const ids = [v.account_id, v.transfer_id, v.session, sender.id, destination.id].map((id) => unb64(id, 16));
        const hashes = await Promise.all(sdps.map((sdp) => sha256(utf8(sdp))));
        const key = await crypto.subtle.importKey('raw', by.signPub, 'Ed25519', false, ['verify']);
        return crypto.subtle.verify('Ed25519', key, unb64(sig, 64), tuple(label, ...ids, ...hashes));
    };
    assert.ok(await isSigned(sender, 'direct-offer', v.offer_sig, v.offer_sdp));
    assert.ok(await isSigned(destination, 'direct-answer', v.answer_sig, v.offer_sdp, v.answer_sdp));
    assert.equal(await isSigned(destination, 'direct-answer', v.answer_sig, v.answer_sdp, v.offer_sdp), false);
});
