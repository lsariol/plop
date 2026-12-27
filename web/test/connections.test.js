// When this device connects to another directly, and when it leaves that be.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test as nodeTest } from 'node:test';

import { Connections } from '../js/engine/connections.js';
import { FakeConnection, TRANSFER, endAll, identities, noted, pairUp, sealedOf, settle, until } from './direct-fakes.js';

const test = (name, act) => nodeTest(name, { timeout: 60_000 }, act);
const OTHER = 'EBESExQVFhcYGRobHB0eHw';

beforeEach(() => {
    FakeConnection.reset();
    globalThis.RTCPeerConnection = FakeConnection;
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
});
afterEach(async () => {
    await endAll();
    mock.timers.reset();
});

test('one connection sends and one receives at a time, and the next may begin once it is over', async () => {
    const pair = pairUp();
    const { sending } = await pair.open();
    assert.equal(pair.offer(OTHER), null);
    await sending.close();
    await settle();
    const other = await pair.open(OTHER);
    assert.equal(other.sending.isOpen, true);
});

test('a second sender is told at once that there is no room', async () => {
    const pair = pairUp();
    const { receiving } = await pair.open();
    const more = new Connections(pair.phone); // as from another tab
    const second = noted(more.offer({ transfer: OTHER, destination: identities.destination.id, chunks: 20 }));
    await until(() => pair.signals.some(({ kind, transfer_id: id }) => kind === 'offer' && id === OTHER));
    await settle();
    assert.equal(pair.answer(OTHER), null);
    assert.equal((await second.over).why, 'declined');
    assert.equal(receiving.isOver, false);
});

test('there is no offer without all it takes', async () => {
    const online = (pair, values) => pair.phone.change({ devices: pair.phone.devices.map((d) => ({ ...d, ...values })) });
    for (const change of [
        (pair) => pair.phone.change({ allowsDirect: false }),
        (pair) => pair.phone.change({ connected: false }),
        (pair) => pair.phone.change({ features: ['stun'] }),
        (pair) => pair.phone.change({ trusted: new Set() }),
        (pair) => pair.phone.change({ phase: 'signed-out' }),
        (pair) => pair.phone.change({ devices: [] }),
        (pair) => online(pair, { online: false }),
        (pair) => online(pair, { keysValid: false }),
        (pair) => online(pair, { capabilities: { direct: false } }),
        (pair) => online(pair, { capabilities: undefined }),
        () => {
            globalThis.RTCPeerConnection = undefined;
        },
    ]) {
        const pair = pairUp();
        change(pair);
        assert.equal(pair.offer(), null, String(change));
        globalThis.RTCPeerConnection = FakeConnection;
    }
    assert.ok(pairUp().offer());
});

test('a device that turned it off says so', async () => {
    const pair = pairUp();
    pair.pc.change({ allowsDirect: false });
    const sending = pair.offer();
    await until(() => pair.signals.length > 0);
    await settle();
    assert.equal(pair.answer(), null);
    assert.equal((await sending.over).why, 'declined');
});

test('turning it off closes what is open, on either side', async () => {
    for (const side of ['phone', 'pc']) {
        const pair = pairUp();
        const { sending, receiving } = await pair.open();
        pair[side].change({ allowsDirect: false });
        assert.deepEqual([(await sending.over).why, (await receiving.over).why], side === 'phone' ? ['closed', 'ended'] : ['ended', 'closed']);
    }
});

test('a connection ends at once when the device is no longer trusted, or this one signs out', async () => {
    for (const change of [{ trusted: new Set() }, { phase: 'signed-out' }]) {
        const pair = pairUp();
        const { sending } = await pair.open();
        pair.phone.change({});
        assert.equal(sending.isOver, false);
        pair.phone.change(change);
        assert.equal(sending.isOver, true);
        assert.equal((await sending.over).why, 'untrusted');
    }
});

for (const needsDirect of [false, true])
    test(`a device that can not be reached is left alone, for longer each time${needsDirect ? ', but two minutes at most if there is no other way' : ''}`, async () => {
        const pair = pairUp();
        pair.isLost = true;
        const offer = () => pair.offer(TRANSFER, { needsDirect });
        const fail = async () => {
            const sending = offer();
            await settle();
            mock.timers.tick(5_000);
            assert.equal((await sending.over).why, 'not_opened');
            await settle();
        };
        await fail();
        for (const rest of needsDirect ? [10, 20, 40, 80, 120, 120, 120] : [10, 20, 40, 80, 160, 320, 600, 600]) {
            mock.timers.tick(rest * 1000 - 1);
            assert.equal(offer(), null, `after ${rest} seconds`);
            mock.timers.tick(1);
            await fail();
        }
        // Another network, or another start of that device, is another chance.
        pair.phone.tell('connected');
        await fail();
        pair.phone.tell('online', OTHER);
        assert.equal(pair.offer(), null);
        pair.phone.tell('online', identities.destination.id);
        assert.ok(pair.offer());
    });

test('one that lasted for a while starts anew with a short rest', async () => {
    const pair = pairUp();
    for (const lasts of [1, 1, 61]) {
        const { sending, receiving } = await pair.open();
        mock.timers.tick(lasts * 1000);
        await settle();
        receiving.drop();
        assert.equal((await sending.over).why, 'broken');
        await settle();
        mock.timers.tick(lasts === 61 ? 10_000 : 600_000);
    }
    assert.ok(pair.offer());
});

test('one that was declined is offered again within a minute, since it may be possible soon', async () => {
    const pair = pairUp();
    pair.pc.allowsDirect = false; // the others don't know yet
    pair.down.addEventListener('offer', () => pair.answer());
    for (const rest of [10, 20, 40, 60, 60]) {
        assert.equal((await pair.offer().over).why, 'declined');
        await settle();
        mock.timers.tick(rest * 1000 - 1);
        assert.equal(pair.offer(), null, `after ${rest} seconds`);
        mock.timers.tick(1);
    }
});

test('ended there again and again, as when a person pauses, the rest stays short', async () => {
    const pair = pairUp();
    for (let i = 0; i < 4; i++) {
        const { sending, receiving } = await pair.open();
        receiving.close();
        assert.equal((await sending.over).why, 'ended');
        await settle();
        assert.equal(pair.offer(), null);
        mock.timers.tick(10_000);
    }
});

test('one that the destination ended since it has everything is no failure', async () => {
    const pair = pairUp();
    const { sending, receiving } = await pair.open();
    for (let chunk = 0; chunk < 20; chunk++) receiving.got(chunk);
    for (let chunk = 0; chunk < 20; chunk++) await sending.send(chunk, sealedOf(chunk));
    await until(() => sending.isDone);
    receiving.close();
    assert.equal((await sending.over).why, 'ended');
    await settle();
    assert.ok(pair.offer(OTHER));
});

test('one that was slower than the server is remembered for ten minutes', () => {
    const { up } = pairUp();
    assert.equal(up.isSlow('a'), false);
    up.wasSlow('a');
    mock.timers.tick(599_999);
    assert.equal(up.isSlow('a'), true);
    mock.timers.tick(1);
    assert.equal(up.isSlow('a'), false);
});
