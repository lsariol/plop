// When this device connects to another directly, and when it leaves that be.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test as nodeTest } from 'node:test';

import { Connections } from '../js/engine/connections.js';
import { ACCOUNT, FakeConnection, TRANSFER, deviceOf, identities, piecesFor, sealedOf, settle, until } from './direct-fakes.js';

const test = (name, act) => nodeTest(name, { timeout: 60_000 }, act);
const OTHER = 'EBESExQVFhcYGRobHB0eHw';
let ends;

/** An account as the app has it, signed in and connected, that trusts one other device. */
function accountOf(identity, peer) {
    const account = new EventTarget();
    Object.assign(account, {
        id: ACCOUNT, identity, phase: 'ready', connected: true, features: ['direct'], stun: [], allowsDirect: true, trusted: new Set([peer.id]),
        devices: [{ ...deviceOf(peer), online: true, keysValid: true, capabilities: { direct: true } }],
        device: (id) => account.devices.find((d) => d.id === id),
        tell: (type, detail) => account.dispatchEvent(new CustomEvent(type, { detail })),
        change: (values) => {
            Object.assign(account, values);
            account.tell('change');
        },
    });
    return account;
}

/** Two devices and the server between them. */
function pairUp() {
    const [phone, pc] = [accountOf(identities.sender, identities.destination), accountOf(identities.destination, identities.sender)];
    const pair = { phone, pc, signals: [], isLost: false };
    for (const [account, other] of [[phone, pc], [pc, phone]]) {
        account.events = { send: (event) => {
            const signal = JSON.parse(JSON.stringify(event));
            pair.signals.push(signal);
            if (!pair.isLost) queueMicrotask(() => other.tell('signal', signal));
        } };
    }
    pair.up = new Connections(phone);
    pair.down = new Connections(pc);
    const noted = (attempt) => {
        if (attempt) ends.push(attempt);
        return attempt;
    };
    pair.offer = (transfer = TRANSFER) => noted(pair.up.offer({ transfer, destination: identities.destination.id, chunks: 20 }));
    const claimed = new Set();
    pair.answer = (transfer = TRANSFER) => noted(pair.down.answer({
        transfer, sender: identities.sender.id, pieces: piecesFor(20), have: [], onChunk: () => {},
        claimSession: async (session) => !claimed.has(session) && Boolean(claimed.add(session)),
    }));
    /** Opens a connection. */
    pair.open = async (transfer = TRANSFER) => {
        const offered = new Promise((resolve) => { pair.down.addEventListener('offer', resolve, { once: true }); });
        const sending = pair.offer(transfer);
        assert.deepEqual((await offered).detail, { transfer, from: identities.sender.id });
        const receiving = pair.answer(transfer);
        await Promise.all([sending.opened, receiving.opened]);
        return { sending, receiving };
    };
    return pair;
}

beforeEach(() => {
    ends = [];
    FakeConnection.reset();
    globalThis.RTCPeerConnection = FakeConnection;
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
});
afterEach(async () => {
    await Promise.all(ends.map((attempt) => attempt.drop()));
    await settle();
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
    const second = more.offer({ transfer: OTHER, destination: identities.destination.id, chunks: 20 });
    ends.push(second);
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
        () => { globalThis.RTCPeerConnection = undefined; },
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

test('a device that can not be reached is left alone, for longer each time', async () => {
    const pair = pairUp();
    pair.isLost = true;
    const fail = async () => {
        const sending = pair.offer();
        await settle();
        mock.timers.tick(5_000);
        assert.equal((await sending.over).why, 'not_opened');
        await settle();
    };
    await fail();
    for (const rest of [10, 20, 40, 80, 160, 320, 600, 600]) {
        mock.timers.tick(rest * 1000 - 1);
        assert.equal(pair.offer(), null, `after ${rest} seconds`);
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
