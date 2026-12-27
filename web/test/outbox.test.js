// What becomes of a send that goes directly, or waits to, when the server ends its transfer, is full, or nothing gets through.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test as nodeTest } from 'node:test';

import { ApiError } from '../js/engine/api.js';
import { b64 } from '../js/engine/bytes.js';
import { FakeConnection, endAll, identities, noted, pairUp, settle, until } from './direct-fakes.js';
import { Outbox } from './engine-fakes.js';

const HOUR = 3600;
const test = (name, act) => nodeTest(name, { timeout: 60_000 }, act);
let outbox;

beforeEach(() => {
    FakeConnection.reset();
    globalThis.RTCPeerConnection = FakeConnection;
    globalThis.XMLHttpRequest = FullServer;
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
});
afterEach(async () => {
    await outbox.clear();
    await endAll();
    mock.timers.reset();
});

/** Lets seconds pass, with everything that happens meanwhile. */
async function pass(seconds) {
    for (let i = 0; i < seconds; i++) {
        mock.timers.tick(1_000);
        await settle();
    }
}
async function passUntil(isSo) {
    for (let i = 0; !isSo(); i++) {
        assert.ok(i < 600, 'it takes too long');
        await pass(1);
    }
}

/** Takes no chunk, since too much is waiting already. */
class FullServer {
    upload = {};
    open() {}
    setRequestHeader() {}
    getResponseHeader() {
        return null;
    }
    send() {
        Object.assign(this, { status: 507, responseText: JSON.stringify({ error: { code: 'quota_full', message: 'No.' } }) });
        setImmediate(() => {
            this.onload();
            this.onloadend();
        });
    }
    abort() {}
}

/** A film of 40 MB on its way to a laptop, on a server that keeps so much, and for so long. */
async function setUp({ keeps = 30e6, holdSeconds = 24 * HOUR, isThere = false } = {}) {
    const pair = pairUp();
    const { phone } = pair;
    Object.assign(phone.devices[0], {
        key_no: 1,
        enc_pub: b64(identities.destination.encPub),
        name: 'Laptop',
        online: isThere,
        capabilities: { direct: true, codecs: ['stored'] },
    });
    const world = { pair, phone, laptop: phone.devices[0], state: null, reason: null, made: [], canceled: [], arrived: new Set(), confirms: Infinity };
    Object.assign(phone, {
        me: identities.sender.id,
        canSendTo: () => true,
        watch: (answer) => answer,
        refresh: async () => {},
        info: { policy: { policy: 'queue', pending_bytes: keeps, max_transfer_bytes: 10e9, hold_seconds: holdSeconds } },
        call: async (method, path, body) => {
            const [, id, act] = path.match(/^\/transfers(?:\/([^/]+))?(?:\/(\w+))?$/);
            if (method === 'POST' && !id) {
                world.made.push(body.id);
                world.arrived.clear();
                world.state = 'open';
                return {};
            }
            // Like the server, whatever the transfer's state is.
            if (act === 'chunks') return { stored: [], received: [...world.arrived].map((chunk) => [chunk, chunk]) };
            if (method === 'GET') return { state: world.state, reason: world.reason, result: null, receipt: null };
            if (world.state !== 'open') throw new ApiError('wrong_state', 'No.');
            if (act === 'cancel') world.canceled.push(id);
            if (act === 'complete') return { state: 'ready' };
            return {};
        },
    });
    pair.down.addEventListener('offer', ({ detail: { transfer } }) => {
        const link = (world.link = noted(
            pair.down.answer({
                transfer,
                sender: identities.sender.id,
                have: [...world.arrived],
                pieces: Array.from({ length: 10 }, (_, chunk) => ({ chunk, length: 4 * 1024 * 1024 })),
                claimSession: async () => true,
                onChunk: (chunk) => {
                    world.arrived.add(chunk);
                    if (world.confirms-- > 0) link.got(chunk);
                },
            }),
        ));
    });
    outbox = new Outbox(phone, pair.up);
    await outbox.send({ id: identities.destination.id, name: 'Laptop' }, { text: '', tags: [], files: [new File([new Uint8Array(40e6)], 'film.mp4')] });
    [world.send] = outbox.sends;
    /** The server ends the transfer, and nobody hears it. */
    world.end = (state, reason = null) => Object.assign(world, { state, reason });
    return world;
}

for (const [state, reason] of [
    ['expired', null],
    ['failed', 'chunks_lost'],
])
    test(`what waits for a direct connection hears that its transfer has ${state} once this device is connected again`, async () => {
        const world = await setUp();
        await until(() => world.send.waitsForDirect);
        world.end(state, reason);
        world.phone.tell('connected');
        await passUntil(() => (state === 'expired' ? world.made.length === 2 : world.send.state === 'failed'));
        assert.equal(world.send.state, state === 'expired' ? 'sending' : 'failed');
        assert.equal(world.send.record.reason, reason);
    });

test('it hears that when it is resumed, too', async () => {
    const world = await setUp();
    await until(() => world.send.waitsForDirect);
    await outbox.pause(world.send);
    world.end('expired');
    await outbox.resume(world.send);
    await passUntil(() => world.made.length === 2);
    assert.equal(world.send.state, 'sending');
});

for (const confirmed of [6, 0])
    test(`with a full server, what arrived directly stays when the connection breaks, though only ${confirmed} pieces were confirmed`, async () => {
        const world = await setUp({ keeps: 100e6, isThere: true });
        world.confirms = confirmed;
        await passUntil(() => world.send.transfer?.confirmed.size === confirmed && world.arrived.size === 10);
        world.arrived.delete(9);
        world.link.drop();
        await passUntil(() => world.send.trouble === 'quota_full');
        assert.equal(world.send.stage, 'waiting');
        world.confirms = Infinity;
        await passUntil(() => world.send.state !== 'sending');
        assert.equal(world.send.state, 'ready');
        assert.equal(world.arrived.size, 10);
        assert.deepEqual([world.made.length, world.canceled.length], [1, 0]);
        assert.equal(world.send.how.route, 'direct');
    });

test('what a full server took nothing of fails as ever', async () => {
    const world = await setUp({ keeps: 100e6 });
    await passUntil(() => world.send.state !== 'sending');
    assert.deepEqual([world.send.state, world.send.record.reason], ['failed', 'quota_full']);
});

test('it waits for a direct connection as long as things wait on the server, however often its transfer runs out', async () => {
    const world = await setUp({ holdSeconds: 2 * HOUR });
    await until(() => world.send.waitsForDirect);
    await pass(HOUR);
    world.end('expired');
    world.phone.tell('transfer', { id: world.made[0], state: 'expired' });
    await passUntil(() => world.made.length === 2);
    world.phone.change({ allowsDirect: false }); // it goes on waiting, since it may be turned on again
    await pass(HOUR - 60);
    assert.equal(world.send.state, 'sending');
    await pass(60);
    assert.deepEqual([world.send.state, world.send.record.reason], ['failed', 'no_direct']);
    assert.deepEqual(world.canceled, [world.made[1]]);
});

test('it waits forever if things do on the server', async () => {
    const world = await setUp({ holdSeconds: null });
    await until(() => world.send.waitsForDirect);
    world.send.record.at -= 365 * 24 * HOUR * 1000;
    await pass(5);
    assert.equal(world.send.state, 'sending');
});

test('it fails once the other device takes no direct connections any more', async () => {
    const world = await setUp();
    await until(() => world.send.waitsForDirect);
    world.laptop.capabilities = { ...world.laptop.capabilities, direct: false };
    world.phone.tell('change');
    await pass(3);
    assert.deepEqual([world.send.state, world.send.record.reason], ['failed', 'direct_off']);
});
