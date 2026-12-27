// How much can be sent at once: through the server, and directly.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canGoDirectly, limitsOf, needsDirect } from '../js/engine/destinations.js';

const policy = { policy: 'queue', pending_bytes: 1000, max_transfer_bytes: 5000 };
const account = (more = {}) => ({ info: { policy }, allowsDirect: true, features: ['direct'], ...more });
const pc = { capabilities: { direct: true, max_file_bytes: null } };

test('more than the server keeps can only go to a device that connects directly', (t) => {
    globalThis.RTCPeerConnection = class {};
    t.after(() => {
        delete globalThis.RTCPeerConnection;
    });
    assert.deepEqual(limitsOf(account(), pc), { most: 5000, kept: 1000, mostPerFile: Infinity });
    for (const [who, device] of [
        [account(), { capabilities: { direct: false } }],
        [account(), undefined],
        [account({ allowsDirect: false }), pc],
        [account({ features: [] }), pc],
    ]) {
        assert.equal(canGoDirectly(who, device), false);
        assert.equal(limitsOf(who, device).most, 1000);
    }
    delete globalThis.RTCPeerConnection;
    assert.equal(limitsOf(account(), pc).most, 1000);
});

test('what is over the limit of the server needs a direct connection, unless the server only passes on', () => {
    assert.deepEqual(
        [1000, 1001].map((bytes) => needsDirect(account(), bytes)),
        [false, true],
    );
    assert.equal(needsDirect(account({ info: { policy: { ...policy, policy: 'relay' } } }), 4000), false);
    assert.equal(needsDirect(account({ info: null }), 4000), false); // not known yet
});
