// The signatures on the direct route's session descriptions: protocol/vectors/direct.json.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { b64 } from '../js/engine/bytes.js';
import { answerIsSigned, offerIsSigned, signAnswer, signOffer } from '../js/engine/direct-descriptions.js';
import { identityOf } from './keys.js';

const read = (name) => JSON.parse(readFileSync(new URL(`../../protocol/vectors/${name}`, import.meta.url), 'utf8'));

test('offers and answers are signed the same', async () => {
    const v = read('direct.json');
    const { devices } = read('v1.json');
    const [sender, destination] = await Promise.all([v.sender, v.destination].map((name) => identityOf(devices.find((d) => d.name === name))));
    const attempt = { account: v.account_id, transfer: v.transfer_id, session: v.session, sender: sender.id, destination: destination.id };
    assert.equal(await signOffer(sender, attempt, v.offer_sdp), v.offer_sig);
    assert.equal(await signAnswer(destination, attempt, v.offer_sdp, v.answer_sdp), v.answer_sig);
    assert.ok(await offerIsSigned(b64(sender.signPub), attempt, v.offer_sdp, v.offer_sig));
    assert.ok(await answerIsSigned(b64(destination.signPub), attempt, v.offer_sdp, v.answer_sdp, v.answer_sig));
    assert.equal(await answerIsSigned(b64(destination.signPub), attempt, v.answer_sdp, v.offer_sdp, v.answer_sig), false);
});
