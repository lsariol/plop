// What this device does with a transfer that may come directly, when its sender or the server lets it down.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test as nodeTest } from 'node:test';

import { FakeConnection, TRANSFER, endAll, identities, noted, pairUp, settle, until } from './direct-fakes.js';
import { Inbox, Unfit, pieces, received, worker } from './engine-fakes.js';

const test = (name, act) => nodeTest(name, { timeout: 60_000 }, act);

beforeEach(() => {
    FakeConnection.reset();
    globalThis.RTCPeerConnection = FakeConnection;
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
});
afterEach(async () => {
    await endAll();
    received.clear();
    delete worker.store;
    pieces.length = 0;
    mock.timers.reset();
});

/** Lets time pass until something is so, but not too much of it. */
async function passUntil(isSo) {
    for (let i = 0; !isSo(); i++) {
        assert.ok(i < 600, 'it takes too long');
        mock.timers.tick(1_000);
        await settle();
    }
}

/** This device waits for a film of 60 MB, which its sender hasn't begun to send, on a server that keeps so much. */
async function setUp({ keeps = 30e6 } = {}) {
    const pair = pairUp();
    const { pc: account } = pair;
    account.devices[0].name = 'iPhone';
    const world = { pair, state: 'open', receipts: [] };
    Object.assign(account.events, { resting: false });
    Object.assign(account, {
        me: identities.destination.id,
        inboxOwner: 'me',
        kept: null,
        refresh: async () => {},
        renewTrust: async () => {},
        info: { policy: { policy: 'queue', pending_bytes: keeps, max_transfer_bytes: 10e9 } },
        call: async (_method, path, body) => {
            if (path.startsWith('/transfers?')) return { transfers: world.state === 'open' ? [{ id: TRANSFER }] : [] };
            if (path.endsWith('/receipt')) world.receipts.push(body.reason);
            // Like the server, whatever the transfer's state is.
            if (path.endsWith('/chunks')) return { stored: [], received: [] };
            return { id: TRANSFER, sender_id: identities.sender.id, destination_id: identities.destination.id, state: world.state, reason: null, key_no: 1 };
        },
    });
    const inbox = (world.inbox = new Inbox(account, pair.down));
    await inbox.start();
    world.item = () => inbox.items[0];
    await passUntil(() => world.item() && inbox.progressOf(world.item()).stage === 'waiting_for_device');
    return world;
}

for (const state of ['expired', 'canceled'])
    test(`what waits for its sender hears that it was ${state} once this device is connected again`, async () => {
        const world = await setUp();
        pieces.push([0, 'A'.repeat(43)]);
        world.state = state;
        world.pair.pc.tell('connected');
        await passUntil(() => world.item().state === state);
    });

test('what ran out of time before any of it came is forgotten, since its sender starts it over', async () => {
    const world = await setUp();
    world.state = 'expired';
    world.pair.pc.tell('connected');
    await passUntil(() => !world.item());
    assert.ok(received.get(TRANSFER).gone, 'it never comes back');
    assert.deepEqual(world.receipts, []);
});

test('a piece that was sealed wrong ends what can only come directly, and else the server may have a better one', async () => {
    worker.store = () => {
        throw new Unfit('invalid_chunk');
    };
    for (const [keeps, state] of [
        [30e6, 'failed'],
        [100e6, 'receiving'],
    ]) {
        received.clear();
        const world = await setUp({ keeps });
        const link = noted(world.pair.up.offer({ transfer: TRANSFER, destination: identities.destination.id, chunks: 15 }));
        await until(() => link.isOpen);
        link.send(3, new Uint8Array(1000));
        await link.over;
        await settle();
        assert.equal(world.item().state, state);
        if (state === 'failed') await passUntil(() => world.receipts.length > 0);
        assert.deepEqual(world.receipts, state === 'failed' ? ['invalid_chunk'] : []);
    }
});
