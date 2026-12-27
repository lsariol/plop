// Made-up WebRTC connections, which find each other in this process, and two devices that know each other.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { b64 } from '../js/engine/bytes.js';
import { Connections } from '../js/engine/connections.js';
import { DirectRoute } from '../js/engine/direct.js';
import { identityOf } from './keys.js';

const { devices } = JSON.parse(readFileSync(new URL('../../protocol/vectors/v1.json', import.meta.url), 'utf8'));
const id = (byte) => b64(new Uint8Array(16).fill(byte));

export const ACCOUNT = id(1);
export const TRANSFER = id(2);
/** Pieces of 100,000 bytes, as piecesOf lists them. */
export const piecesFor = (count, length = 100_000) => Array.from({ length: count }, (_, chunk) => ({ chunk, length }));
/** A sealed chunk that's as long as it may be, and holds its own number. */
export const sealedOf = (chunk, length = 100_029) => new Uint8Array(length).fill(chunk + 1);

/** Signing and checking take real time, during which a test's made-up clock must stand still. */
let working = 0;
const { subtle } = crypto;
for (const name of ['importKey', 'exportKey', 'generateKey', 'deriveBits', 'encrypt', 'decrypt', 'sign', 'verify', 'digest', 'wrapKey', 'unwrapKey']) {
    const real = subtle[name].bind(subtle);
    subtle[name] = async (...args) => {
        working++;
        try {
            return await real(...args);
        } finally {
            working--;
        }
    };
}

const LONGEST = 30_000;
/** Lets everything happen that's under way until something is so. It ends, since otherwise a failed test would go on forever. */
export async function until(isSo) {
    const begun = performance.now();
    while (!(await isSo())) {
        if (performance.now() - begun > LONGEST) throw new Error('What the test waited for never happened.');
        await new Promise(setImmediate);
    }
}
/** Gives what mustn't happen many chances to. */
export async function settle() {
    for (let i = 0; i < 50; i = working > 0 ? 0 : i + 1) await new Promise(setImmediate);
}

const later = (act) => setImmediate(act);
let made = 0;

class FakeChannel {
    readyState = 'connecting';
    bufferedAmount = 0;
    bufferedAmountLowThreshold = 0;
    maxRetransmits = null;
    maxPacketLifeTime = null;
    ordered = true;
    sent = 0; // messages
    most = 0; // that waited at once, in bytes
    isStuck = false; // nothing leaves any more
    rate = Infinity; // bytes that leave in a second
    room = Infinity; // bytes that may leave now
    queue = [];

    constructor(label, options = {}) {
        Object.assign(this, { label }, options);
    }

    send(data) {
        if (this.readyState !== 'open') throw new Error('InvalidStateError');
        const bytes = typeof data === 'string' ? data : data.slice().buffer; // a channel copies what it's given
        const size = bytes.byteLength ?? bytes.length;
        this.sent++;
        this.bufferedAmount += size;
        this.most = Math.max(this.most, this.bufferedAmount);
        this.queue.push([bytes, size]);
        if (this.rate < Infinity) this.trickle();
        else later(() => this.flow());
    }

    trickle() {
        this.trickling ??= setInterval(() => {
            this.room = Math.min(this.room, 0) + this.rate;
            this.flow();
            if (this.queue.length > 0 && this.readyState === 'open') return;
            clearInterval(this.trickling);
            this.trickling = null;
        }, 1_000);
        if (this.room === Infinity) this.room = 0;
    }

    /** Has what was sent arrive. */
    flow() {
        while (!this.isStuck && this.queue.length > 0 && this.room > 0) {
            const [bytes, size] = this.queue.shift();
            this.room -= size;
            const before = this.bufferedAmount;
            this.bufferedAmount -= size;
            if (this.other.readyState !== 'closed') this.other.onmessage?.({ data: bytes });
            if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) this.onbufferedamountlow?.();
        }
        if (this.readyState === 'closing' && this.queue.length === 0) [this, this.other].forEach((end) => end.shut());
    }

    close() {
        if (this.readyState !== 'open') return;
        this.readyState = 'closing';
        later(() => this.flow());
    }

    shut() {
        if (this.readyState === 'closed') return;
        this.readyState = 'closed';
        this.onclose?.();
    }
}

/** A connection opens once both descriptions are set and one end was told an address of the other. */
export class FakeConnection {
    static all = new Map(); // by what stands for them in their descriptions
    static made = [];
    /** What the next connections are like. */
    static next = {};

    static reset() {
        FakeConnection.all.clear();
        FakeConnection.made = [];
        FakeConnection.next = {};
    }

    connectionState = 'new';
    sctp = { maxMessageSize: 262144 };
    added = []; // the other end's candidates
    channels = [];

    constructor(config) {
        Object.assign(this, { config, name: `fake${made++}`, print: `AA:${made}` }, FakeConnection.next);
        FakeConnection.all.set(this.name, this);
        FakeConnection.made.push(this);
    }

    describe(setup) {
        const prints = this.prints ?? [`sha-256 ${this.print}`];
        return [
            'v=0',
            's=-',
            'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
            `a=ice-ufrag:${this.name}`,
            ...prints.map((print) => `a=fingerprint:${print}`),
            `a=setup:${setup}`,
            'a=mid:0',
            '',
        ].join('\r\n');
    }

    createDataChannel(label, options) {
        const channel = Object.assign(new FakeChannel(label, options), { rate: this.rate ?? Infinity });
        this.channels.push(channel);
        return channel;
    }

    async createOffer() {
        return { type: 'offer', sdp: this.describe('actpass') };
    }
    async createAnswer() {
        return { type: 'answer', sdp: this.describe('active') };
    }

    async setLocalDescription() {
        this.isDescribed = true;
        later(() => {
            for (const candidate of this.finds ?? ['candidate:1 1 udp 1 10.0.0.1 5000 typ host']) {
                this.onicecandidate?.({ candidate: { candidate, toJSON: () => ({ candidate, sdpMid: '0', sdpMLineIndex: 0, usernameFragment: null }) } });
            }
            this.onicecandidate?.({ candidate: null });
            this.meet();
        });
    }

    async setRemoteDescription({ sdp }) {
        this.other = FakeConnection.all.get(sdp.match(/ice-ufrag:(\S+)/)[1]);
        this.expects = [...sdp.matchAll(/fingerprint:sha-256 (\S+)/g)].map(([, print]) => print);
    }

    async addIceCandidate(candidate) {
        if (!this.other) throw new Error('InvalidStateError');
        this.added.push(candidate);
        later(() => this.meet());
    }

    meet() {
        const { other } = this;
        if (!other?.isDescribed || !this.isDescribed || other.other !== this || this.added.length + other.added.length === 0) return;
        if (this.connectionState !== 'new' || other.connectionState !== 'new' || this.neverMeets || other.neverMeets) return;
        const isRight = this.expects.includes(other.print) && other.expects.includes(this.print);
        [this, other].forEach((end) => end.become(isRight ? 'connected' : 'failed'));
        if (isRight) this.channels.concat(other.channels).forEach((channel) => FakeConnection.join(channel, this.channels.includes(channel) ? other : this));
    }

    static join(channel, to) {
        const theirs = new FakeChannel(channel.label, channel);
        Object.assign(theirs, { queue: [], rate: Infinity, room: Infinity, trickling: null, other: channel, readyState: to.opensLate ? 'connecting' : 'open' });
        Object.assign(channel, { other: theirs, readyState: 'open' });
        to.channels.push(theirs);
        to.ondatachannel?.({ channel: theirs });
        channel.onopen?.();
    }

    become(state) {
        this.connectionState = state;
        this.onconnectionstatechange?.();
    }

    /** As in browsers, the end that closes isn't told, and the other finds out. */
    close() {
        const wasConnected = ['connected', 'disconnected'].includes(this.connectionState);
        this.connectionState = 'closed';
        this.channels.forEach((channel) => {
            channel.readyState = 'closed';
        });
        if (wasConnected) later(() => this.other.channels.forEach((channel) => channel.shut()));
    }
}

const [phone, pc] = await Promise.all(['phone', 'pc'].map((name) => identityOf(devices.find((d) => d.name === name))));
export const identities = { sender: phone, destination: pc };
export const deviceOf = (identity) => ({ id: identity.id, sign_pub: b64(identity.signPub) });

/** Every attempt a test made. One that goes on would disturb the next test's clock. */
const attempts = [];
export async function endAll() {
    await Promise.all(attempts.splice(0).map((attempt) => attempt.drop()));
    await settle();
}
export const noted = (attempt) => {
    if (attempt) attempts.push(attempt);
    return attempt;
};

/** Two devices, and a server between them that `meddle` can make dishonest: it gets each signal and returns those to pass on. */
export function twoDevices() {
    const pair = { signals: [], meddle: (signal) => [signal] };
    const routeOf = (identity, other) =>
        new DirectRoute({
            account: { id: ACCOUNT, identity },
            signal: (event) => {
                const signal = JSON.parse(JSON.stringify(event));
                pair.signals.push(signal);
                later(() => pair.meddle(signal).forEach((passed) => pair[other].take(passed)));
            },
        });
    pair.sender = routeOf(phone, 'destination');
    pair.destination = routeOf(pc, 'sender');
    pair.claimed = new Set();
    pair.offer = (options = {}) => noted(pair.sender.offer({ transfer: TRANSFER, destination: deviceOf(pc), chunks: 20, isTrusted: () => true, ...options }));
    const claimSession = async (session) => !pair.claimed.has(session) && Boolean(pair.claimed.add(session));
    pair.decline = (options = {}) => pair.destination.decline({ transfer: TRANSFER, sender: deviceOf(phone), isTrusted: () => true, claimSession, ...options });
    /** Answers the offer that waits, and stores every chunk at once unless told otherwise. */
    pair.answer = (options = {}) => {
        const arrived = new Map();
        const attempt = noted(
            pair.destination.answer({
                transfer: TRANSFER,
                sender: deviceOf(phone),
                pieces: piecesFor(20),
                have: [],
                isTrusted: () => true,
                claimSession,
                onChunk: (chunk, sealed) => {
                    arrived.set(chunk, sealed);
                    attempt.got(chunk);
                },
                ...options,
            }),
        );
        if (attempt) attempt.arrived = arrived;
        return attempt;
    };
    pair.offered = () =>
        new Promise((resolve) => {
            pair.destination.addEventListener('offer', resolve, { once: true });
        });
    /** Opens a connection between the two. */
    pair.open = async (toSend, toReceive) => {
        const offered = pair.offered();
        const sending = pair.offer(toSend);
        await offered;
        const receiving = pair.answer(toReceive);
        await Promise.all([sending.opened, receiving.opened]);
        return { sending, receiving };
    };
    return pair;
}

/** An account as the app has it, signed in and connected, that trusts one other device. */
function accountOf(identity, peer) {
    const account = new EventTarget();
    Object.assign(account, {
        id: ACCOUNT,
        identity,
        phase: 'ready',
        connected: true,
        features: ['direct'],
        stun: [],
        allowsDirect: true,
        trusted: new Set([peer.id]),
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
export function pairUp() {
    const [phone, pc] = [accountOf(identities.sender, identities.destination), accountOf(identities.destination, identities.sender)];
    const pair = { phone, pc, signals: [], isLost: false };
    for (const [account, other] of [
        [phone, pc],
        [pc, phone],
    ]) {
        account.events = {
            send: (event) => {
                const signal = JSON.parse(JSON.stringify(event));
                pair.signals.push(signal);
                if (!pair.isLost) queueMicrotask(() => other.tell('signal', signal));
            },
        };
    }
    pair.up = new Connections(phone);
    pair.down = new Connections(pc);
    pair.offer = (transfer = TRANSFER, options = {}) => noted(pair.up.offer({ ...options, transfer, destination: identities.destination.id, chunks: 20 }));
    const claimed = new Set();
    pair.answer = (transfer = TRANSFER) =>
        noted(
            pair.down.answer({
                transfer,
                sender: identities.sender.id,
                pieces: piecesFor(20),
                have: [],
                onChunk: () => {},
                claimSession: async (session) => !claimed.has(session) && Boolean(claimed.add(session)),
            }),
        );
    /** Opens a connection. */
    pair.open = async (transfer = TRANSFER) => {
        const offered = new Promise((resolve) => {
            pair.down.addEventListener('offer', resolve, { once: true });
        });
        const sending = pair.offer(transfer);
        assert.deepEqual((await offered).detail, { transfer, from: identities.sender.id });
        const receiving = pair.answer(transfer);
        await Promise.all([sending.opened, receiving.opened]);
        return { sending, receiving };
    };
    return pair;
}
