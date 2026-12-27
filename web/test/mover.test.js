// How many things are moved at once.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { settle } from './direct-fakes.js';
import { Mover } from './engine-fakes.js';

const PC = { id: 'pc', name: 'Desk PC', kind: 'desktop', online: true, capabilities: { direct: true } };

/** Things in the Inbox that are to go to the PC, by their sizes. The server keeps 100 MB. */
function setUp(sizes) {
    globalThis.RTCPeerConnection = class {};
    const account = Object.assign(new EventTarget(), {
        phase: 'ready',
        allowsDirect: true,
        features: ['direct'],
        device: () => PC,
        canSendTo: () => true,
        info: { policy: { policy: 'queue', pending_bytes: 100e6, max_transfer_bytes: 10e9 } },
    });
    const saved = sizes.map((size, i) => ({
        id: `thing${i}`,
        size,
        files: [{ size }],
        move: { id: 'move', to: 'pc', name: PC.name, of: sizes.length, at: 0 },
    }));
    const inbox = Object.assign(new EventTarget(), { saved, load: async () => {}, contentOf: async (item) => ({ files: item.files }) });
    const outbox = Object.assign(new EventTarget(), {
        sends: [],
        load: async () => {},
        askAll: async () => {},
        /** What's too large for the server waits for a connection. The rest is on the server at once, and stays there. */
        send: async (_device, { files: [{ size }] }, more) => {
            const isLarge = size > 100e6;
            outbox.sends.push({ record: more, size, state: isLarge ? 'sending' : 'ready', unfinished: true, needsDirect: isLarge, waitsForDirect: isLarge });
            queueMicrotask(() => outbox.dispatchEvent(new Event('change')));
        },
    });
    new Mover({ account, inbox, outbox });
    inbox.dispatchEvent(new Event('change'));
    return outbox;
}

test('what waits for a direct connection keeps nothing else from being moved', async (t) => {
    mock.timers.enable({ apis: ['setInterval'] });
    t.after(() => mock.timers.reset());
    const outbox = setUp([...Array(12).fill(200e6), ...Array(12).fill(1e6)]);
    await settle();
    const count = (isLarge) => outbox.sends.filter((send) => send.needsDirect === isLarge).length;
    assert.deepEqual([count(true), count(false)], [10, 10]);
});
