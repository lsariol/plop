// Direct connections by the rules of the protocol, over made-up connections: both ends, and peers that break them.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test as nodeTest } from 'node:test';

import { b64, randomBytes, sha256, tuple, unb64, utf8 } from '../js/engine/bytes.js';
import { answerIsSigned, isUsableCandidate, offerIsSigned, signAnswer, signOffer, usable } from '../js/engine/direct-descriptions.js';
import { endMessage, gotMessage, haveMessages, readMessage } from '../js/engine/direct-messages.js';
import { Confirmations } from '../js/engine/direct-rules.js';
import { ACCOUNT, FakeConnection, TRANSFER, endAll, identities, piecesFor, sealedOf, settle, twoDevices, until } from './direct-fakes.js';

const MB = 1024 * 1024;
/** The limit only tells which test hangs. */
const test = (name, act) => nodeTest(name, { timeout: 60_000 }, act);

beforeEach(() => {
    FakeConnection.reset();
    globalThis.RTCPeerConnection = FakeConnection;
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
});
afterEach(async () => {
    await endAll();
    mock.timers.reset();
});

/** Lets a while pass, second by second, with everything that happens meanwhile. */
async function pass(seconds) {
    for (let i = 0; i < seconds; i++) {
        mock.timers.tick(1_000);
        await settle();
    }
}

const numbers = (...values) => {
    const [kind, ...rest] = values;
    const view = new DataView(new ArrayBuffer(1 + rest.length * 4));
    view.setUint8(0, kind);
    rest.forEach((n, i) => view.setUint32(1 + i * 4, n));
    return new Uint8Array(view.buffer);
};
const part = (chunk, offset, total, size) => {
    const message = new Uint8Array(13 + size).fill(chunk + 1);
    message.set(numbers(1, chunk, offset, total));
    return message;
};

/** A destination that says whatever a test wants, to a real sender. */
async function lyingDestination(options) {
    const pair = twoDevices();
    const heard = [];
    const offered = new Promise((resolve) => {
        pair.meddle = (signal) => {
            if (signal.to === identities.destination.id && signal.kind === 'offer') resolve(signal);
            return [];
        };
    });
    const sending = pair.offer(options);
    const offer = await offered;
    const ids = { account: ACCOUNT, transfer: TRANSFER, session: offer.session, sender: identities.sender.id, destination: identities.destination.id };
    const connection = new FakeConnection();
    const channel = new Promise((resolve) => {
        connection.ondatachannel = ({ channel: theirs }) => {
            theirs.onmessage = ({ data }) => heard.push(readMessage(data));
            resolve(theirs);
        };
    });
    await connection.setRemoteDescription({ sdp: offer.data });
    const { sdp } = await connection.createAnswer();
    await connection.setLocalDescription();
    const say = (kind, data, sig) => pair.sender.take({ from: ids.destination, to: ids.sender, transfer_id: TRANSFER, session: ids.session, kind, data, sig });
    say('answer', sdp, await signAnswer(identities.destination, ids, offer.data, sdp));
    say('candidate', { candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host' });
    return { sending, channel: await channel, heard };
}

/** A sender that says whatever a test wants, to a real destination. */
async function lyingSender(options) {
    const pair = twoDevices();
    const ids = {
        account: ACCOUNT,
        transfer: TRANSFER,
        session: b64(randomBytes(16)),
        sender: identities.sender.id,
        destination: identities.destination.id,
    };
    const connection = new FakeConnection();
    const channel = connection.createDataChannel(options?.label ?? 'plop/1', options?.channel);
    const heard = [];
    channel.onmessage = ({ data }) => heard.push(readMessage(data));
    const { sdp } = await connection.createOffer();
    pair.meddle = (signal) => {
        if (signal.kind === 'answer') connection.setRemoteDescription({ sdp: signal.data }).then(() => connection.setLocalDescription());
        return [];
    };
    const say = (kind, data, sig) =>
        pair.destination.take({ from: ids.sender, to: ids.destination, transfer_id: TRANSFER, session: ids.session, kind, data, sig });
    say('offer', sdp, await signOffer(identities.sender, ids, sdp));
    say('candidate', { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host' });
    const receiving = pair.answer(options);
    return { receiving, channel, heard, pair };
}

// ─── Working ──────────────────────────────────────────────────────────────

test('chunks go straight to the other device and are confirmed', async () => {
    const pair = twoDevices();
    const confirmed = [];
    const left = [];
    const { sending, receiving } = await pair.open({ onConfirmed: (chunk) => confirmed.push(chunk), onProgress: (...how) => left.push(how) });
    const sent = await Promise.all(Array.from({ length: 20 }, (_, chunk) => sending.send(chunk, sealedOf(chunk))));
    assert.ok(sent.every((all) => all === true));
    assert.equal(await sending.allConfirmed(), true);
    const all = Array.from({ length: 20 }, (_, chunk) => chunk);
    assert.deepEqual(confirmed, all);
    assert.deepEqual(left.slice(0, 2), [
        [0, 65_523, 100_029],
        [0, 100_029, 100_029],
    ]);
    for (const [chunk, sealed] of receiving.arrived) assert.deepEqual(sealed, sealedOf(chunk));
    assert.deepEqual(await sending.close(), { why: 'closed', error: undefined, opened: true, confirmed: all });
    assert.deepEqual(await receiving.over, { why: 'ended', error: undefined, opened: true, confirmed: all });
    assert.equal(pair.sender.isBusy(TRANSFER) || pair.destination.isBusy(TRANSFER), false);
    assert.ok(FakeConnection.made.every(({ connectionState }) => connectionState === 'closed'));
});

test('what the destination has is told first and never sent', async () => {
    const pair = twoDevices();
    const { sending, receiving } = await pair.open({}, { have: [4, 0, 1, 2] });
    assert.deepEqual(
        [0, 1, 2, 3, 4, 5].map((chunk) => sending.has(chunk)),
        [true, true, true, false, true, false],
    );
    assert.equal(await sending.send(1, sealedOf(1)), true);
    await sending.send(3, sealedOf(3));
    await sending.allConfirmed();
    assert.deepEqual([...receiving.arrived.keys()], [3]);
    assert.deepEqual((await sending.close()).confirmed, [3]);
});

test('a chunk that came through the server meanwhile is dropped and confirmed', async () => {
    const pair = twoDevices();
    const { sending, receiving } = await pair.open();
    receiving.got(7);
    await sending.send(7, sealedOf(7));
    assert.equal(await sending.allConfirmed(), true);
    assert.equal(receiving.arrived.size, 0);
});

test('a long list of what is there comes in several messages', async () => {
    const count = 40_000;
    const have = Array.from({ length: count / 2 }, (_, i) => i * 2);
    const { sending } = await twoDevices().open({ chunks: count }, { pieces: piecesFor(count), have });
    await until(() => sending.has(count - 2));
    assert.deepEqual([sending.has(0), sending.has(1), sending.has(count - 1)], [true, false, false]);
});

test('at most 16 chunks wait to be confirmed, and little waits in the channel', async () => {
    const pair = twoDevices();
    const arrived = [];
    const { sending, receiving } = await pair.open({ chunks: 40 }, { pieces: piecesFor(40, MB), onChunk: (chunk) => arrived.push(chunk) });
    const done = [];
    for (let chunk = 0; chunk < 40; chunk++) sending.send(chunk, sealedOf(chunk, MB)).then(() => done.push(chunk));
    await until(() => arrived.length === 16);
    await settle();
    assert.deepEqual([arrived.length, done.length], [16, 16]);
    receiving.got(3);
    await until(() => arrived.length === 17);
    await settle();
    assert.equal(arrived.length, 17);
    const [channel] = FakeConnection.made[0].channels;
    assert.ok(channel.most <= 8 * MB && channel.most > MB, `${channel.most} bytes waited`);
});

test('messages are no longer than the other browser takes', async () => {
    FakeConnection.next = { sctp: { maxMessageSize: 16_384 } };
    const { sending, receiving } = await twoDevices().open();
    await sending.send(0, sealedOf(0));
    await sending.allConfirmed();
    assert.deepEqual(receiving.arrived.get(0), sealedOf(0));
    assert.equal(FakeConnection.made[0].channels[0].sent, Math.ceil(100_029 / (16_384 - 13)));
});

test('a browser that takes only tiny messages is left alone', async () => {
    FakeConnection.next = { sctp: { maxMessageSize: 100 } };
    const { sending } = await twoDevices().open();
    assert.deepEqual([(await sending.over).why, (await sending.over).opened], ['violation', false]);
});

test('only STUN servers are asked, and four at most', async () => {
    const stun = ['turn:a.example', 'stun:1.example:3478', 'stuns:2.example', 'nonsense', 'stun:[2001:db8::1]:3478', 'stun:4.example', 'stun:5.example'];
    await twoDevices().open({ stun });
    const [sender, destination] = FakeConnection.made.map(({ config }) => config.iceServers);
    assert.deepEqual(sender, [{ urls: ['stun:1.example:3478', 'stuns:2.example', 'stun:[2001:db8::1]:3478', 'stun:4.example'] }]);
    assert.deepEqual(destination, []);
});

// ─── Finding each other ───────────────────────────────────────────────────

test('signals name both devices, the transfer and the session', async () => {
    const pair = twoDevices();
    await pair.open();
    const [offer] = pair.signals;
    assert.deepEqual(
        [offer.type, offer.kind, offer.from, offer.to, offer.transfer_id],
        ['signal', 'offer', identities.sender.id, identities.destination.id, TRANSFER],
    );
    assert.ok(pair.signals.every(({ session }) => session === offer.session && unb64(session, 16)));
    const kinds = pair.signals.map(({ from, kind }) => `${from === offer.from ? 'sender' : 'destination'} ${kind}`);
    assert.deepEqual(
        kinds.filter((kind) => kind.startsWith('sender')),
        ['sender offer', 'sender candidate'],
    );
    assert.deepEqual(
        kinds.filter((kind) => kind.startsWith('destination')),
        ['destination answer', 'destination candidate'],
    );
});

test('every attempt has a session of its own', async () => {
    const pair = twoDevices();
    const first = await pair.open();
    await first.sending.close();
    await first.receiving.over;
    await pair.open();
    const sessions = new Set(pair.signals.map(({ session }) => session));
    assert.equal(sessions.size, 2);
});

test('a second attempt at the same time is refused', async () => {
    const pair = twoDevices();
    await pair.open();
    assert.throws(() => pair.offer(), /already/);
});

test('it gives up after the time limit and tells the other device', async () => {
    const pair = twoDevices();
    const sending = pair.offer();
    await until(() => pair.signals.length === 2);
    await pass(4);
    assert.equal(sending.isOver, false);
    await pass(1);
    assert.deepEqual(await sending.over, { why: 'not_opened', error: undefined, opened: false, confirmed: [] });
    assert.equal(await sending.opened, false);
    assert.equal(pair.signals.at(-1).kind, 'end');
    await settle();
    assert.equal(pair.answer(), null); // the offer was taken back
});

test('the destination gives up too if they find no way to each other', async () => {
    FakeConnection.next = { neverMeets: true };
    const pair = twoDevices();
    const offered = pair.offered();
    const sending = pair.offer();
    await offered;
    const receiving = pair.answer();
    await until(() => FakeConnection.made[0].other);
    await pass(5);
    assert.deepEqual([(await sending.over).why, (await receiving.over).why], ['not_opened', 'not_opened']);
});

test('"end" gives up an attempt that is opening, but not an open one', async () => {
    const pair = twoDevices();
    const sending = pair.offer();
    await until(() => pair.signals.length === 2);
    const end = { ...pair.signals[0], from: identities.destination.id, to: identities.sender.id, kind: 'end', data: null };
    pair.sender.take(end);
    assert.equal((await sending.over).why, 'declined');
    await settle();
    assert.ok(pair.signals.every(({ kind }) => kind !== 'end')); // it isn't answered with another

    const second = await pair.open();
    pair.sender.take({ ...end, session: pair.signals.at(-1).session });
    assert.equal(second.sending.isOver, false);
});

test('candidates that come early are held until the description was checked, 32 at most', async () => {
    const pair = twoDevices();
    pair.meddle = (signal) => (signal.to === identities.sender.id ? [] : [signal]);
    const offered = pair.offered();
    const sending = pair.offer();
    await offered;
    pair.answer();
    await until(() => pair.signals.some(({ kind }) => kind === 'answer'));
    const [answer] = pair.signals.filter(({ kind }) => kind === 'answer');
    const candidate = (n) => ({ ...answer, kind: 'candidate', sig: undefined, data: { candidate: `candidate:1 1 udp 1 10.0.0.${n} 5000 typ host` } });
    for (let n = 0; n < 40; n++) pair.sender.take(candidate(n));
    await settle();
    const [connection] = FakeConnection.made;
    assert.equal(connection.added.length, 0);
    pair.sender.take(answer);
    assert.equal(await sending.opened, true);
    assert.equal(connection.added.length, 32);
    assert.deepEqual([connection.added[0].sdpMLineIndex, connection.added[0].sdpMid], [0, null]);
});

test('candidates that come before the offer count, but only for their own session', async () => {
    const pair = twoDevices();
    const held = [];
    pair.meddle = (signal) => {
        if (signal.from !== identities.sender.id) return [signal];
        held.push(signal);
        return [];
    };
    pair.offer();
    await until(() => held.length === 2);
    const [offer, candidate] = held;
    pair.destination.take({ ...candidate, session: b64(randomBytes(16)) });
    pair.destination.take(candidate);
    assert.equal(pair.answer(), null);
    pair.destination.take(offer);
    const receiving = pair.answer();
    assert.equal(await receiving.opened, true);
    assert.equal(FakeConnection.made[1].added.length, 1);
});

test('only addresses are used as candidates, and names of the local network', () => {
    const isUsed = (host, more = 'typ host', transport = 'udp') => isUsableCandidate({ candidate: `candidate:1 1 ${transport} 99 ${host} 5000 ${more}` });
    assert.ok(['10.0.0.1', '2001:db8::1', '::ffff:10.0.0.1', '0b3c-44.local'].every((host) => isUsed(host)));
    assert.ok(isUsed('1.2.3.4', 'typ srflx raddr 0.0.0.0 rport 0'));
    assert.ok(['evil.example', 'a.b.local', '.local', 'x'.repeat(2000), ''].every((host) => !isUsed(host)));
    assert.equal(isUsed('1.2.3.4', 'typ relay'), false);
    assert.equal(isUsed('1.2.3.4', 'typ host tcptype active', 'tcp'), false);
    assert.ok([null, undefined, 'text', {}, { candidate: '' }, { candidate: 7 }].every((data) => !isUsableCandidate(data)));
});

test('signals that make no sense change nothing', async () => {
    const pair = twoDevices();
    let offers = 0;
    pair.destination.addEventListener('offer', () => offers++);
    const right = {
        from: identities.sender.id,
        to: identities.destination.id,
        transfer_id: TRANSFER,
        session: b64(randomBytes(16)),
        kind: 'offer',
        data: 'v=0',
        sig: 'x',
    };
    for (const wrong of [
        { from: 'me' },
        { from: undefined },
        { to: identities.sender.id },
        { transfer_id: 7 },
        { session: 'short' },
        { kind: 'hello' },
        { data: null },
        { data: '' },
        { data: 'x'.repeat(20_000) },
        { data: { sdp: 'v=0' } },
        { kind: 'answer' },
        { kind: 'candidate' },
        { kind: 'end' },
    ])
        pair.destination.take({ ...right, ...wrong });
    assert.equal(offers, 0);
    assert.equal(pair.answer(), null);
    pair.destination.take(right);
    pair.destination.take(right);
    assert.equal(offers, 1);
});

test('an offer is worth nothing once its sender gave up, even if that was lost', async () => {
    const pair = twoDevices();
    const offer = {
        from: identities.sender.id,
        to: identities.destination.id,
        transfer_id: TRANSFER,
        session: b64(randomBytes(16)),
        kind: 'offer',
        data: 'v=0',
        sig: 'x',
    };
    pair.destination.take(offer);
    await pass(5);
    assert.equal(pair.answer(), null);
});

test('a flood of offers takes little room', async () => {
    const pair = twoDevices();
    const offer = (transfer) =>
        pair.destination.take({
            from: identities.sender.id,
            to: identities.destination.id,
            transfer_id: transfer,
            session: b64(randomBytes(16)),
            kind: 'offer',
            data: 'v=0',
            sig: 'x',
        });
    offer(TRANSFER);
    for (let i = 0; i < 8; i++) offer(b64(randomBytes(16)));
    assert.equal(pair.answer(), null);
});

// ─── Proving who it is ────────────────────────────────────────────────────

test('an offer that somebody changed is not answered', async () => {
    for (const change of [
        (s) => ({ ...s, data: s.data.replace('mid:0', 'mid:1') }),
        (s) => ({ ...s, session: b64(randomBytes(16)) }),
        (s) => ({ ...s, sig: undefined }),
        (s) => ({ ...s, sig: b64(randomBytes(64)) }),
        (s) => ({ ...s, sig: 'not base64!' }),
    ]) {
        const pair = twoDevices();
        pair.meddle = (signal) => [signal.kind === 'offer' ? change(signal) : signal];
        const offered = pair.offered();
        const sending = pair.offer();
        await offered;
        const before = FakeConnection.made.length;
        const receiving = pair.answer();
        assert.equal((await receiving.over).why, 'refused');
        assert.equal(FakeConnection.made.length, before);
        assert.ok(pair.signals.every(({ from }) => from === identities.sender.id));
        assert.equal(pair.claimed.size, 0);
        sending.close();
    }
});

test('an answer that somebody changed is not used', async () => {
    for (const change of [(s) => ({ ...s, data: s.data.replace('mid:0', 'mid:1') }), (s) => ({ ...s, sig: undefined }), (s) => ({ ...s, data: null })]) {
        const pair = twoDevices();
        pair.meddle = (signal) => [signal.kind === 'answer' ? change(signal) : signal];
        const offered = pair.offered();
        const sending = pair.offer();
        await offered;
        const receiving = pair.answer();
        assert.equal((await sending.over).why, 'refused');
        assert.equal(FakeConnection.made.at(-2).other, undefined);
        assert.equal((await receiving.over).why, 'not_opened'); // it was told
    }
});

test('an answer to another offer is not used', async () => {
    const pair = twoDevices();
    const offered = pair.offered();
    const sending = pair.offer();
    await offered;
    const { session, data: offer } = pair.signals[0];
    const ids = { account: ACCOUNT, transfer: TRANSFER, session, sender: identities.sender.id, destination: identities.destination.id };
    const answer = new FakeConnection().describe('active');
    const sig = await signAnswer(identities.destination, ids, `${offer}a=x\r\n`, answer);
    pair.sender.take({ from: ids.destination, to: ids.sender, transfer_id: TRANSFER, session, kind: 'answer', data: answer, sig });
    assert.equal((await sending.over).why, 'refused');
});

test('only the first answer counts', async () => {
    const pair = twoDevices();
    pair.meddle = (signal) => (signal.kind === 'answer' ? [signal, { ...signal, sig: b64(randomBytes(64)) }] : [signal]);
    const { sending } = await pair.open();
    await settle();
    assert.equal(sending.isOver, false);
});

test('signals of another device or transfer do not touch an attempt, even with its session', async () => {
    const pair = twoDevices();
    const sending = pair.offer();
    await until(() => pair.signals.length === 2);
    const end = { ...pair.signals[0], from: identities.destination.id, to: identities.sender.id, kind: 'end', data: null };
    pair.sender.take({ ...end, from: b64(randomBytes(16)) });
    pair.sender.take({ ...end, transfer_id: b64(randomBytes(16)) });
    assert.equal(sending.isOver, false);
    sending.drop();
});

test('an offer from a device other than the sender is not answered', async () => {
    const pair = twoDevices();
    pair.meddle = (signal) => [{ ...signal, from: b64(randomBytes(16)) }];
    const offered = pair.offered();
    pair.offer().over.then(() => {});
    await offered;
    assert.equal(pair.answer(), null);
});

test('a destination that can not answer says so, instead of using up the time limit', async () => {
    const pair = twoDevices();
    const offered = pair.offered();
    const sending = pair.offer();
    await offered;
    FakeConnection.next = {
        createAnswer: async () => {
            throw new Error('no');
        },
    };
    assert.equal((await pair.answer().over).why, 'failed');
    assert.equal((await sending.over).why, 'declined');
    assert.equal(pair.signals.at(-1).kind, 'end');
});

test('a destination that will not connect tells the sender at once', async () => {
    const pair = twoDevices();
    const offered = pair.offered();
    const sending = pair.offer();
    await offered;
    await pair.decline();
    assert.equal((await sending.over).why, 'declined');
    assert.equal(FakeConnection.made.length, 1);
    assert.equal(pair.answer(), null);
    assert.equal(pair.claimed.size, 1);
});

test('only a valid new offer of a trusted device is declined, so it tells a server nothing', async () => {
    for (const { change = (s) => s, ...options } of [
        { change: (s) => ({ ...s, sig: b64(randomBytes(64)) }) },
        { change: (s) => ({ ...s, data: `${s.data}a=x\r\n` }) },
        { isTrusted: () => false },
        { claimSession: async () => false },
    ]) {
        const pair = twoDevices();
        pair.meddle = (signal) => [signal.kind === 'offer' ? change(signal) : signal];
        const offered = pair.offered();
        const sending = pair.offer();
        await offered;
        await pair.decline(options);
        await settle();
        assert.equal(
            pair.signals.some(({ from }) => from === identities.destination.id),
            false,
        );
        await sending.drop();
    }
});

test('turning it off closes every attempt and forgets the offers, and lost trust ends only those with that device', async () => {
    const pair = twoDevices();
    let isTrusted = true;
    const { sending, receiving } = await pair.open({ isTrusted: () => isTrusted });
    pair.sender.checkTrust();
    assert.equal(sending.isOver, false);
    isTrusted = false;
    pair.sender.checkTrust();
    assert.equal((await sending.over).why, 'untrusted');
    assert.equal((await receiving.over).why, 'broken');

    const again = await pair.open();
    again.receiving.over.then(() => {});
    pair.destination.close();
    assert.deepEqual([(await again.receiving.over).why, (await again.sending.over).why], ['closed', 'ended']);
    pair.offer();
    await pair.offered();
    pair.destination.close();
    assert.equal(pair.answer(), null);
});

test('an old offer is not answered again', async () => {
    const pair = twoDevices();
    const { sending, receiving } = await pair.open();
    await sending.close();
    await receiving.over;
    const told = pair.signals.length;
    pair.destination.take(pair.signals[0]);
    const again = pair.answer();
    assert.equal((await again.over).why, 'refused');
    assert.equal(pair.signals.length, told);
});

test('a newer offer takes the place of the attempt before it', async () => {
    const pair = twoDevices();
    const { sending, receiving } = await pair.open();
    FakeConnection.made[0].close = () => {}; // the sender's app was closed, and the destination doesn't know yet
    sending.drop();
    const offered = pair.offered();
    const second = pair.offer();
    await offered;
    const answered = pair.answer();
    assert.equal((await receiving.over).why, 'replaced');
    assert.deepEqual([await second.opened, await answered.opened], [true, true]);
});

test('nothing is told to a device that is not trusted any more', async () => {
    const pair = twoDevices();
    const sending = pair.offer({ isTrusted: () => false });
    assert.equal((await sending.over).why, 'untrusted');
    assert.deepEqual([pair.signals.length, FakeConnection.made.length], [0, 0]);

    const offered = pair.offered();
    const second = pair.offer();
    await offered;
    const told = pair.signals.length;
    let isTrusted = true;
    const receiving = pair.answer({
        isTrusted: () => isTrusted,
        claimSession: async () => {
            isTrusted = false;
            return true;
        },
    });
    assert.equal((await receiving.over).why, 'untrusted');
    await settle();
    assert.ok(pair.signals.slice(told).every(({ from }) => from === identities.sender.id));
    assert.equal(FakeConnection.made.length, 1);
    second.drop();
});

test('trust that ends while a connection opens or sends stops it there', async () => {
    const isAnswering = () => FakeConnection.made.length === 2;
    const pair = twoDevices();
    const offered = pair.offered();
    const sending = pair.offer();
    await offered;
    const receiving = pair.answer({ isTrusted: () => !isAnswering() });
    assert.equal((await receiving.over).why, 'untrusted');
    await settle();
    assert.ok(pair.signals.every(({ from }) => from === identities.sender.id));
    sending.drop();

    FakeConnection.reset();
    const isConnected = () => FakeConnection.made[1]?.connectionState === 'connected';
    const second = await twoDevices().open({}, { isTrusted: () => !isConnected() });
    assert.deepEqual([(await second.receiving.over).why, await second.sending.opened], ['untrusted', false]);

    FakeConnection.reset();
    let isTrusted = true;
    const third = await twoDevices().open({ isTrusted: () => isTrusted });
    isTrusted = false;
    assert.equal(await third.sending.send(0, sealedOf(0)), false);
    assert.deepEqual([(await third.sending.over).why, third.receiving.arrived.size], ['untrusted', 0]);
});

test('an open connection ends at once when the other device is not trusted any more', async () => {
    let isTrusted = true;
    const { sending, receiving } = await twoDevices().open({}, { isTrusted: () => isTrusted, onChunk: () => {} });
    await sending.send(0, sealedOf(0));
    await settle();
    isTrusted = false;
    receiving.got(0);
    assert.deepEqual([(await receiving.over).why, (await receiving.over).confirmed], ['untrusted', []]);
    assert.equal((await sending.over).why, 'broken');
});

test('a certificate other than the signed one opens nothing', async () => {
    // Which end has it, what its description says of it, and why the honest end gives up.
    for (const [liar, prints, why] of [
        [0, ['sha-256 BB:1'], 'not_opened'],
        [0, ['sha-512 AA:1'], 'refused'],
        [0, [], 'refused'],
        [1, ['sha-256 BB:1'], 'not_opened'],
        [1, ['sha-512 AA:1'], 'refused'],
        [1, [], 'refused'],
    ]) {
        const pair = twoDevices();
        const offered = pair.offered();
        FakeConnection.next = liar === 0 ? { prints } : {};
        const sending = pair.offer();
        await offered;
        FakeConnection.next = liar === 1 ? { prints } : {};
        const receiving = pair.answer();
        const honest = await (liar === 0 ? receiving : sending).over;
        assert.deepEqual([honest.why, honest.opened], [why, false], `${liar} ${prints}`);
        (liar === 0 ? sending : receiving).drop();
        assert.equal((await sending.opened) || (await receiving.opened), false);
    }
});

test('a description is about one channel, and only its SHA-256 fingerprints count', () => {
    const sdp =
        'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-512 CC\r\na=fingerprint:sha-256 AA\r\na=fingerprint:SHA-256 BB\r\n';
    assert.equal(usable(sdp), sdp.replace('a=fingerprint:sha-512 CC\r\n', ''));
    assert.equal(usable(sdp.replaceAll(/sha-256/gi, 'sha-1')), null);
    assert.equal(usable(`${sdp}m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n`), null);
    assert.equal(usable(sdp.replace('m=application', 'm=audio')), null);
    assert.equal(usable('nonsense'), null);
});

test('a signature counts for one offer, one answer and one attempt only', async () => {
    const { sender, destination } = identities;
    const ids = { account: ACCOUNT, transfer: TRANSFER, session: b64(randomBytes(16)), sender: sender.id, destination: destination.id };
    const [senderPub, destinationPub] = [sender, destination].map((identity) => b64(identity.signPub));
    const offerSig = await signOffer(sender, ids, 'offer');
    const answerSig = await signAnswer(destination, ids, 'offer', 'answer');
    assert.ok(await offerIsSigned(senderPub, ids, 'offer', offerSig));
    assert.ok(await answerIsSigned(destinationPub, ids, 'offer', 'answer', answerSig));
    const isWrong = await Promise.all([
        offerIsSigned(destinationPub, ids, 'offer', offerSig),
        answerIsSigned(destinationPub, ids, 'offer', 'offer', answerSig),
        ...['account', 'transfer', 'session', 'sender', 'destination'].map((name) =>
            offerIsSigned(senderPub, { ...ids, [name]: b64(randomBytes(16)) }, 'offer', offerSig),
        ),
    ]);
    assert.ok(isWrong.every((isSigned) => !isSigned));
    const signedAs = tuple(
        'direct-offer',
        ...[ids.account, ids.transfer, ids.session, ids.sender, ids.destination].map((id) => unb64(id)),
        await sha256(utf8('offer')),
    );
    assert.equal(b64(await sender.sign(signedAs)), offerSig);
});

// ─── A destination that breaks the rules ──────────────────────────────────

test('a sender ends it when the destination breaks a rule', async () => {
    const have = (...ranges) => haveMessages(ranges, 65_536)[0];
    const cases = {
        'a part': [part(0, 0, 10, 10)],
        'a got before anything was sent': [have(), gotMessage(0)],
        'chunks that are not there': [have([0, 20])],
        'a range backwards': [have([3, 2])],
        'ranges that touch': [have([0, 1], [2, 3])],
        'ranges that overlap': [have([0, 5], [5, 6])],
        'ranges that fall': [have([5, 6], [0, 1])],
        'more ranges than chunks': Array.from({ length: 11 }, () => have([0, 0], [2, 2])),
        'a second empty list': [have(), have()],
        'a wrong count': [numbers(2, 5, 0, 0)],
        'a huge count': [numbers(2, 0xffffffff)],
        'an unknown kind': [numbers(9)],
        nothing: [new Uint8Array(0)],
        text: ['plop'],
        'a message that is too long': [new Uint8Array(65_537).fill(1)],
        'a got with more behind it': [numbers(3, 0, 0)],
        'an end with more behind it': [new Uint8Array([4, 0])],
    };
    for (const [name, messages] of Object.entries(cases)) {
        const { sending, channel } = await lyingDestination();
        messages.forEach((message) => channel.send(message));
        const { why, error } = await sending.over;
        assert.equal(why, 'violation', name);
        assert.match(error.message, /^direct: the other device sent /, name);
    }
});

test('a got counts once, and only for a chunk that was sent whole', async () => {
    const { sending, channel } = await lyingDestination();
    channel.send(haveMessages([], 65_536)[0]);
    await sending.opened;
    await sending.send(2, sealedOf(2));
    channel.send(gotMessage(2));
    await until(() => sending.has(2));
    channel.send(gotMessage(2));
    const { why, confirmed } = await sending.over;
    assert.deepEqual([why, confirmed], ['violation', [2]]);
});

test('a list in one message that is too long is refused, however right it is', async () => {
    const { sending, channel } = await lyingDestination({ chunks: 40_000 });
    const [message] = haveMessages(
        Array.from({ length: 8_192 }, (_, i) => [i * 2, i * 2]),
        100_000,
    );
    assert.equal(message.length, 65_541);
    channel.send(message);
    assert.equal((await sending.over).why, 'violation');
});

test('a destination may not open a channel of its own', async () => {
    const { sending, channel } = await lyingDestination();
    channel.send(haveMessages([], 65_536)[0]);
    await sending.opened;
    const [ours, theirs] = FakeConnection.made;
    FakeConnection.join(theirs.createDataChannel('plop/1'), ours);
    assert.equal((await sending.over).why, 'violation');
});

test('what it has can not be told after the first got', async () => {
    const { sending, channel } = await lyingDestination();
    channel.send(haveMessages([], 65_536)[0]);
    await sending.opened;
    await sending.send(2, sealedOf(2));
    channel.send(gotMessage(2));
    channel.send(haveMessages([[4, 4]], 65_536)[0]);
    assert.equal((await sending.over).why, 'violation');
});

test('a destination that never says what it has does not open it', async () => {
    const { sending } = await lyingDestination();
    await pass(5);
    assert.equal((await sending.over).why, 'not_opened');
});

test('a destination that confirms nothing for 30 seconds is given up', async () => {
    const { sending, channel, heard } = await lyingDestination();
    channel.send(haveMessages([], 65_536)[0]);
    await sending.opened;
    await pass(100); // nothing waits yet, as when the app itself is slow
    assert.equal(sending.isOver, false);
    await sending.send(0, sealedOf(0));
    await sending.send(1, sealedOf(1));
    await pass(29);
    channel.send(gotMessage(0));
    await settle();
    await pass(30);
    assert.equal(sending.isOver, false);
    await pass(2);
    assert.deepEqual([(await sending.over).why, (await sending.over).confirmed], ['stalled', [0]]);
    assert.equal(heard.at(-1).kind, 'end');
});

test('a connection on which nothing leaves is given up, even in the middle of a chunk', async () => {
    const { sending, channel } = await lyingDestination();
    channel.send(haveMessages([], 65_536)[0]);
    await sending.opened;
    channel.other.isStuck = true;
    const sent = sending.send(0, sealedOf(0, 6 * MB));
    await pass(35);
    assert.equal(await sent, false);
    assert.equal((await sending.over).why, 'stalled');
});

test('a slow connection is not a stalled one', async () => {
    const { sending, channel } = await lyingDestination();
    channel.send(haveMessages([], 65_536)[0]);
    await sending.opened;
    const { other } = channel;
    other.isStuck = true;
    sending.send(0, sealedOf(0, 60_000));
    sending.send(1, sealedOf(1, 6 * MB));
    for (let i = 0; i < 5; i++) {
        await pass(20);
        const [bytes, size] = other.queue.shift(); // one message gets through
        other.bufferedAmount -= size;
        channel.onmessage({ data: bytes });
    }
    assert.equal(sending.isOver, false);
    sending.drop();
});

// ─── A sender that breaks the rules ───────────────────────────────────────

test('a destination ends it when the sender breaks a rule', async () => {
    const begun = part(3, 0, 100_029, 60_000);
    const cases = {
        'an overlap': [begun, part(3, 59_999, 100_029, 100)],
        'a gap': [begun, part(3, 60_001, 100_029, 100)],
        'another size': [begun, part(3, 60_000, 100_000, 100)],
        'another chunk': [begun, part(4, 60_000, 100_029, 100)],
        'more than the chunk has': [begun, part(3, 60_000, 100_029, 40_030)],
        'a chunk that is not there': [part(20, 0, 10, 10)],
        'a chunk larger than its piece': [part(0, 0, 100_030, 10)],
        'a claim of 4 GB': [part(0, 0, 0xffffffff, 10)],
        'a beginning in the middle': [part(0, 10, 100, 10)],
        'an empty part': [part(0, 0, 10, 0)],
        'an empty chunk': [part(0, 0, 0, 0)],
        'a chunk again that waits': [part(0, 0, 10, 10), part(0, 0, 10, 10)],
        'a have': [haveMessages([], 100)[0]],
        'a got': [gotMessage(0)],
        text: ['plop'],
        'half a header': [numbers(1, 0, 0)],
    };
    for (const [name, messages] of Object.entries(cases)) {
        const arrived = [];
        const { receiving, channel } = await lyingSender({ onChunk: (chunk) => arrived.push(chunk) });
        await receiving.opened;
        messages.forEach((message) => channel.send(message));
        const { why, confirmed } = await receiving.over;
        assert.deepEqual([why, confirmed], ['violation', []], name);
        assert.deepEqual(arrived, name === 'a chunk again that waits' ? [0] : [], name);
    }
});

test('a chunk that comes before the channel is open is refused', async () => {
    FakeConnection.next = { opensLate: true };
    const { receiving, channel } = await lyingSender();
    await until(() => channel.readyState === 'open');
    channel.send(part(0, 0, 10, 10));
    assert.deepEqual([(await receiving.over).why, receiving.arrived.size], ['violation', 0]);
});

test('at most 64 MiB wait to be confirmed, but always one chunk', async () => {
    for (const [size, most] of [
        [16 * MB, 4],
        [100 * MB, 1],
    ]) {
        const waiting = new Confirmations(20);
        let sent = 0;
        while (waiting.unconfirmed.hasRoom(size)) waiting.sent(sent++, size);
        assert.equal(sent, most);
        waiting.hear({ kind: 'got', chunk: 0 });
        assert.equal(waiting.unconfirmed.hasRoom(size), true);
    }
});

test('a sender that floods is stopped at 16 chunks', async () => {
    const arrived = [];
    const { receiving, channel } = await lyingSender({ onChunk: (chunk) => arrived.push(chunk) });
    await receiving.opened;
    for (let chunk = 0; chunk < 20; chunk++) channel.send(part(chunk, 0, 10, 10));
    assert.equal((await receiving.over).why, 'violation');
    assert.equal(arrived.length, 16);
});

test('chunks that are larger than usual are stopped before they fill the memory', async () => {
    const arrived = [];
    const { receiving, channel } = await lyingSender({ pieces: piecesFor(20, 16 * MB), onChunk: (chunk) => arrived.push(chunk) });
    await receiving.opened;
    for (let chunk = 0; chunk < 5; chunk++) {
        for (let offset = 0; offset < 16 * MB; offset += 65_536 - 13) channel.send(part(chunk, offset, 16 * MB, Math.min(65_536 - 13, 16 * MB - offset)));
    }
    const { why, error } = await receiving.over;
    assert.deepEqual([why, arrived.length], ['violation', 4]);
    assert.match(error.message, /more chunks than may wait/);
});

test('a chunk that was confirmed before is dropped and confirmed again', async () => {
    const arrived = [];
    const { receiving, channel, heard } = await lyingSender({
        onChunk: (chunk) => {
            arrived.push(chunk);
            receiving.got(chunk);
        },
    });
    await receiving.opened;
    for (let i = 0; i < 40; i++) channel.send(part(5, 0, 10, 10));
    await until(() => heard.length === 41);
    assert.deepEqual(arrived, [5]);
    assert.ok(heard.slice(1).every(({ kind, chunk }) => kind === 'got' && chunk === 5));
    receiving.drop();
});

test('only the right channel is used, and only one', async () => {
    for (const options of [{ label: 'plop/2' }, { channel: { ordered: false } }, { channel: { maxRetransmits: 0 } }, { channel: { maxPacketLifeTime: 100 } }]) {
        const { receiving } = await lyingSender(options);
        assert.deepEqual([(await receiving.over).why, (await receiving.over).opened], ['violation', false], JSON.stringify(options));
    }
    const { receiving, channel } = await lyingSender();
    await receiving.opened;
    const [theirs, ours] = FakeConnection.made.slice(-2);
    FakeConnection.join(theirs.createDataChannel('plop/1'), ours);
    assert.equal((await receiving.over).why, 'violation');
    assert.equal(channel.label, 'plop/1');
});

// ─── Stopping ─────────────────────────────────────────────────────────────

test('either side can stop in the middle, and what was confirmed counts for both', async () => {
    for (const who of ['sending', 'receiving']) {
        const pair = twoDevices();
        const kept = [];
        const ends = await pair.open({}, { onChunk: (chunk) => kept.push(chunk) });
        const { sending, receiving } = ends;
        const sent = Array.from({ length: 20 }, (_, chunk) => sending.send(chunk, sealedOf(chunk)));
        await until(() => kept.length === 16);
        for (let chunk = 0; chunk < 6; chunk++) receiving.got(chunk);
        ends[who].close();
        const [a, b] = await Promise.all([sending.over, receiving.over]);
        assert.deepEqual([a.why, b.why], who === 'sending' ? ['closed', 'ended'] : ['ended', 'closed']);
        assert.deepEqual(
            [a.confirmed, b.confirmed],
            [
                [0, 1, 2, 3, 4, 5],
                [0, 1, 2, 3, 4, 5],
            ],
        );
        assert.equal((await Promise.all(sent)).at(-1), false);
        assert.equal(await sending.send(19, sealedOf(19)), false);
        assert.equal(await sending.allConfirmed(), false);
        receiving.got(7); // it's stored after all, which is nobody's business here
        assert.deepEqual((await receiving.over).confirmed, [0, 1, 2, 3, 4, 5]);
    }
});

test('what still comes in while it is being closed is not taken', async () => {
    const arrived = [];
    const { receiving, channel } = await lyingSender({ onChunk: (chunk) => arrived.push(chunk) });
    await receiving.opened;
    channel.other.isStuck = true; // so closing takes a while
    receiving.close();
    channel.send(part(0, 0, 10, 10));
    await settle();
    assert.deepEqual([receiving.isOver, arrived], [false, []]);
    receiving.drop();
    assert.equal((await receiving.over).why, 'closed');
});

test('the last words are waited for, but only for a second', async () => {
    const { sending } = await twoDevices().open();
    const [channel] = FakeConnection.made[0].channels;
    channel.isStuck = true;
    sending.close();
    sending.close();
    await settle();
    assert.equal(sending.isOver, false);
    await pass(1);
    assert.equal((await sending.over).why, 'closed');
});

test('a connection that breaks, as when a phone sleeps or changes its network, ends both sides', async () => {
    for (const how of [(connection) => connection.become('failed'), (connection) => connection.channels[0].shut()]) {
        FakeConnection.reset();
        const { sending, receiving } = await twoDevices().open();
        const waits = sending.send(0, sealedOf(0)).then(() => sending.allConfirmed());
        await waits;
        FakeConnection.made.forEach(how);
        for (const attempt of [sending, receiving]) {
            assert.deepEqual([(await attempt.over).why, (await attempt.over).confirmed], ['broken', [0]]);
        }
    }
});

test('a device that seems gone is waited for a little, and longer while something still comes', async () => {
    const { sending, receiving } = await twoDevices().open();
    const [connection, theirs] = FakeConnection.made;
    connection.become('disconnected');
    await pass(2);
    connection.become('connected');
    await pass(10);
    theirs.become('disconnected');
    for (let chunk = 0; chunk < 10; chunk++) {
        await sending.send(chunk, sealedOf(chunk));
        await sending.allConfirmed();
        await pass(1);
    }
    assert.deepEqual([sending.isOver, receiving.isOver], [false, false]);
    await pass(3);
    assert.deepEqual([(await receiving.over).why, (await sending.over).why], ['broken', 'broken']);
});

test('what a broken connection was asked to do ends quietly', async () => {
    const { sending, receiving } = await twoDevices().open({}, { onChunk: () => {} });
    await sending.send(0, sealedOf(0));
    await settle();
    FakeConnection.made.forEach(({ channels }) =>
        channels.forEach((channel) => {
            channel.readyState = 'closed';
        }),
    );
    receiving.got(0);
    assert.equal(await sending.send(1, sealedOf(1)), false);
    assert.deepEqual([(await sending.over).why, (await receiving.over).why], ['broken', 'broken']);
});

test('a browser that can not connect says so and disturbs nothing', async () => {
    globalThis.RTCPeerConnection = class {
        constructor() {
            throw new Error('turned off');
        }
    };
    const pair = twoDevices();
    const { why, error, opened } = await pair.offer().over;
    assert.deepEqual([why, error.message, opened], ['failed', 'turned off', false]);
    assert.equal(pair.signals.length, 0);
});

test('an attempt can be given up while it is opening', async () => {
    const pair = twoDevices();
    const offered = pair.offered();
    const sending = pair.offer();
    await offered;
    const receiving = pair.answer();
    sending.close();
    assert.deepEqual([(await sending.over).why, (await receiving.over).why], ['closed', 'not_opened']);
    assert.deepEqual(readMessage(endMessage().buffer), { kind: 'end' });
});
