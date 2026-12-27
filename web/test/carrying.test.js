// Which way a send's pieces go, with a server, a destination and a connection between them that do what a test says.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test as nodeTest } from 'node:test';

import { ApiError } from '../js/engine/api.js';
import { AGAIN, Carrying } from '../js/engine/carrying.js';
import { Lane } from '../js/engine/lane.js';
import { FakeConnection, TRANSFER, endAll, identities, noted, pairUp, piecesFor, sealedOf, settle, until } from './direct-fakes.js';

const MB = 1e6;
const PIECES = 40;
const test = (name, act) => nodeTest(name, { timeout: 60_000 }, act);

beforeEach(() => {
    FakeConnection.reset();
    globalThis.RTCPeerConnection = FakeConnection;
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
});
afterEach(async () => {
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

/** A send of 40 pieces of 1 MB, whose sealed chunks have 1000 bytes for each. */
function setUp({ size = PIECES * MB, have = [] } = {}) {
    const pair = pairUp();
    const pieces = piecesFor(PIECES, MB);
    /** The server takes what's uploaded at once, unless it `holds` it, or says `no`. */
    const world = {
        pair,
        pieces,
        holds: false,
        no: null,
        stored: new Set(have),
        uploads: [],
        held: [],
        received: new Set(),
        direct: [],
        confirms: true,
        unconfirmed: [],
        doesAnswer: true,
        asked: 0,
        lane: new Lane(4),
        told: new Set(),
    };
    const send = (world.send = {
        size,
        working: 0,
        moved: { server: 0, direct: 0 },
        isDirect: false,
        record: { destination: identities.destination.id },
        sealed: [],
        stops: [],
        transfer: { id: TRANSFER, pieces, done: new Set(have), confirmed: new Set(), unsure: new Map(), tried: new Map() },
        get progress() {
            return this.transfer.done.size / pieces.length;
        },
        async seal({ chunk }, signal) {
            await new Promise(setImmediate);
            signal.throwIfAborted();
            if (world.spoils === chunk) throw new ApiError('changed', 'A file changed.');
            this.sealed.push(chunk);
            return sealedOf(chunk, MB);
        },
        async upload(piece, signal) {
            await this.seal(piece, signal);
            world.uploads.push(piece.chunk);
            if (world.no) throw new ApiError(world.no, 'No.', { retryAfter: world.retryAfter });
            if (world.holds) {
                await new Promise((resolve, reject) => {
                    world.held.push(resolve);
                    signal.addEventListener('abort', () => reject(new ApiError('unreachable', 'Stopped.')));
                });
            }
            signal.throwIfAborted();
            this.moved.server += MB;
            world.stored.add(piece.chunk);
        },
        arrived({ chunk }, way) {
            if (this.transfer.done.has(chunk)) return;
            this.transfer.done.add(chunk);
            if (way === 'direct') this.transfer.confirmed.add(chunk);
        },
        note() {},
        stopped(chunk, way) {
            this.stops.push([chunk, way]);
        },
    });
    const ranges = (chunks) => [...chunks].map((chunk) => [chunk, chunk]);
    const account = {
        call: async () => {
            world.asked++;
            if (world.no) throw new ApiError(world.no, 'No.');
            world.received.forEach((chunk) => world.told.add(chunk));
            return { stored: ranges(world.stored), received: ranges(world.received) };
        },
    };
    const claimed = new Set();
    pair.down.addEventListener('offer', () => {
        if (!world.doesAnswer) return;
        world.received.forEach((chunk) => world.told.add(chunk));
        const receiving = noted(
            pair.down.answer({
                transfer: TRANSFER,
                sender: identities.sender.id,
                pieces,
                have: [...world.stored, ...world.received],
                claimSession: async (session) => !claimed.has(session) && Boolean(claimed.add(session)),
                onChunk: (chunk) => {
                    world.direct.push(chunk);
                    world.received.add(chunk);
                    const confirm = () => {
                        if (!world.received.has(chunk)) return; // it was lost
                        world.told.add(chunk);
                        receiving.got(chunk);
                    };
                    if (world.confirms) confirm();
                    else world.unconfirmed.push(confirm);
                },
            }),
        );
        world.receiving = receiving;
    });
    const stop = new AbortController();
    world.stop = (reason) => stop.abort(reason);
    const { up } = pair;
    const connections = {
        isSlow: (id) => up.isSlow(id),
        wasSlow: (id) => up.wasSlow(id),
        offer: (options) => {
            world.sending = noted(up.offer(options));
            return world.sending;
        },
    };
    world.begin = () => {
        world.carrying = new Carrying({
            send,
            account,
            connections,
            lane: world.lane,
            signal: stop.signal,
            onProgress: () => {},
            onChange: () => {},
            rest: (ms, end) =>
                new Promise((resolve) => {
                    setTimeout(() => resolve(false), ms);
                    end.addEventListener('abort', () => resolve(false));
                }),
        }).run();
        world.carrying.catch(() => {});
        return world.carrying;
    };
    /** Whether every piece is where the server or the destination has it. */
    world.isWhole = () => pieces.every(({ chunk }) => world.stored.has(chunk) || world.received.has(chunk));
    return world;
}

test('without a connection everything goes through the server, four at a time and in order', async () => {
    const world = setUp();
    world.pair.phone.change({ allowsDirect: false });
    world.holds = true;
    const carrying = world.begin();
    await settle();
    assert.deepEqual(world.uploads, [0, 1, 2, 3]);
    world.holds = false;
    world.held.forEach((goOn) => goOn());
    await carrying;
    assert.deepEqual(
        world.uploads,
        world.pieces.map(({ chunk }) => chunk),
    );
    assert.equal(world.pair.signals.length + world.asked, 0);
});

test('a connection takes over the rest, also what was on its way to the server', async () => {
    const world = setUp({ have: [0, 1] });
    world.holds = true;
    await world.begin();
    assert.deepEqual(world.uploads, [2, 3, 4, 5]);
    assert.deepEqual(
        [...world.direct].sort((a, b) => a - b),
        world.pieces.slice(2).map(({ chunk }) => chunk),
    );
    assert.equal(new Set(world.direct).size, world.direct.length, 'nothing goes twice');
    assert.equal(world.send.transfer.confirmed.size, PIECES - 2);
    assert.equal((await world.receiving.over).why, 'ended');
    assert.equal(world.send.isDirect, false);
});

test('small sends never open one, and neither does the end of a large one', async () => {
    for (const options of [{ size: 8 * 1024 * 1024 }, { have: Array.from({ length: PIECES - 8 }, (_, n) => n) }]) {
        const world = setUp(options);
        world.holds = true;
        world.begin();
        await pass(3);
        assert.equal(world.pair.signals.length, 0);
        world.stop();
    }
});

test('what the server has no room for goes directly', async () => {
    const world = setUp();
    world.no = 'quota_full';
    await world.begin();
    assert.equal(world.direct.length, PIECES);
});

test('if the server refuses and nothing goes directly, that ends the round as ever', async () => {
    for (const change of [
        (world) => world.pair.pc.change({ allowsDirect: false }),
        (world) => {
            world.doesAnswer = false;
        },
        (world) => {
            world.confirms = false;
            until(() => world.direct.length > 3).then(() => world.receiving.drop());
        },
    ]) {
        const world = setUp();
        world.no = 'too_large';
        change(world);
        const carrying = world.begin();
        await pass(6);
        await assert.rejects(carrying, { code: 'too_large' });
    }
});

test('a refusal that is about the transfer or this device ends it even with a connection', async () => {
    const world = setUp();
    world.no = 'wrong_state';
    await assert.rejects(world.begin(), { code: 'wrong_state' });
});

test('a file that changed ends it whichever way it goes', async () => {
    const world = setUp();
    world.holds = true;
    world.spoils = 20;
    await assert.rejects(world.begin(), { code: 'changed' });
    assert.equal((await world.sending.over).why, 'closed');
});

test('what is lost with a connection goes through the server, but not what arrived', async () => {
    const world = setUp();
    Object.assign(world, { holds: true, confirms: false });
    const carrying = world.begin();
    await until(() => world.direct.length === 16);
    world.received.delete(world.direct[15]);
    world.holds = false;
    world.held.forEach((goOn) => goOn());
    world.receiving.drop();
    await settle();
    const lost = world.direct[15];
    assert.equal(world.stored.size, PIECES - 16, 'the rest goes at once');
    await pass(2);
    assert.equal(world.asked, 0);
    await pass(1);
    await carrying;
    assert.equal(world.asked, 1);
    assert.ok(world.stored.has(lost));
    assert.equal(world.stored.size, PIECES - 15);
    assert.equal(world.send.transfer.confirmed.size, 15);
});

test('the next connection tells what arrived over the last one', async () => {
    const world = setUp();
    Object.assign(world, { holds: true, confirms: false });
    const carrying = world.begin();
    await until(() => world.direct.length === 16);
    const lost = world.direct[3];
    world.received.delete(lost);
    world.receiving.drop();
    world.confirms = true;
    await settle();
    world.pair.phone.tell('online', identities.destination.id);
    await pass(1);
    await carrying;
    assert.equal(world.asked, 0);
    assert.equal(world.direct.length, PIECES + 1);
    assert.equal(world.direct.filter((chunk) => chunk === lost).length, 2);
});

test('pausing closes the connection and says so, and giving it up breaks it off', async () => {
    for (const [reason, why] of [
        [AGAIN, 'ended'],
        [undefined, 'broken'],
    ]) {
        const world = setUp();
        Object.assign(world, { holds: true, confirms: false });
        const carrying = world.begin();
        await until(() => world.direct.length === 16);
        world.stop(reason);
        await assert.rejects(carrying);
        assert.equal((await world.receiving.over).why, why);
        assert.equal(world.send.transfer.unsure.size, 16);
        await pass(5);
        assert.equal(world.asked, 0, 'nothing goes on');
    }
});

test('pausing while it opens tells the other device', async () => {
    const world = setUp();
    Object.assign(world, { holds: true, doesAnswer: false });
    const carrying = world.begin();
    await settle();
    world.stop(AGAIN);
    await assert.rejects(carrying);
    assert.equal(world.pair.signals.at(-1).kind, 'end');
});

test('a connection that is clearly slower than the server is given up, and that device left alone', async () => {
    const world = setUp({ size: 1e12 });
    Object.assign(world, { holds: true, confirms: false, doesAnswer: false });
    world.pieces.push(...Array.from({ length: 200 }, (_, i) => ({ chunk: PIECES + i, length: MB })));
    const carrying = world.begin();
    const serve = async (seconds) => {
        for (let i = 0; i < seconds; i++) {
            for (let n = 0; n < 4; n++) world.held.shift()?.();
            world.unconfirmed.shift()?.();
            await pass(1);
        }
    };
    await serve(8); // the server takes 4 MB a second
    world.doesAnswer = true;
    world.pair.phone.tell('connected');
    await until(async () => {
        await serve(1);
        return world.send.isDirect;
    });
    await serve(40); // the other device 1 MB
    assert.equal(world.send.isDirect, false);
    assert.equal(world.pair.up.isSlow(identities.destination.id), true);
    assert.equal((await world.sending.over).why, 'closed');
    const { length } = world.pair.signals;
    await serve(10);
    assert.equal(world.pair.signals.length, length);
    Object.assign(world, { holds: false });
    world.held.forEach((goOn) => goOn());
    await pass(4);
    await carrying;
    assert.equal(world.isWhole(), true);
});

/** Lets seconds pass in which the server takes some pieces. Returns how many it took until the round was over. */
async function serve(world, perSecond, most) {
    let isOver = false;
    world.carrying
        .finally(() => {
            isOver = true;
        })
        .catch(() => {});
    for (let second = 1; second <= most; second++) {
        for (let n = 0; n < perSecond; n++) {
            world.held.shift()?.();
            await settle();
        }
        await pass(1);
        if (isOver) return second;
    }
    return Infinity;
}

test('a slow connection does not hold up the end, though the last pieces were given to it', async () => {
    const world = setUp();
    world.holds = true;
    FakeConnection.next = { rate: 200_000 };
    world.begin();
    await until(() => world.send.isDirect);
    const seconds = await serve(world, 8, 200);
    assert.ok(seconds <= 20, `it took ${seconds} seconds`);
    assert.equal(world.isWhole(), true);
    assert.equal(world.pair.up.isSlow(identities.destination.id), false, 'the two were never compared');
    assert.equal(FakeConnection.made.length, 2, 'the server did the rest');
});

test('waiting for the last confirmations is no slowness', async () => {
    const world = setUp();
    Object.assign(world, { holds: true, doesAnswer: false });
    world.pieces.push(...Array.from({ length: 40 }, (_, i) => ({ chunk: PIECES + i, length: MB })));
    world.begin();
    await serve(world, 8, 8); // now it's known how fast the server is
    world.doesAnswer = true;
    world.pair.phone.tell('connected');
    const left = world.pieces.length - world.stored.size;
    assert.ok(left > 16);
    Object.defineProperty(world, 'confirms', { get: () => world.direct.length <= left - 7 });
    await until(async () => {
        await pass(1);
        return world.direct.length === left;
    });
    for (let i = 0; i < 6; i++) {
        await pass(4);
        world.unconfirmed.shift()();
    }
    await settle();
    assert.equal(world.send.transfer.done.size, world.pieces.length - 1);
    assert.equal(world.pair.up.isSlow(identities.destination.id), false);
    assert.equal(world.send.isDirect, true);
    world.unconfirmed.forEach((confirm) => confirm());
    await world.carrying;
    assert.equal(world.isWhole(), true);
});

test('a send is over as soon as all of it arrived directly, also while others have every place to the server', async () => {
    const world = setUp();
    await Promise.all([1, 2, 3, 4].map(() => world.lane.slots.take(1, { rank: 1 })));
    await world.begin();
    assert.deepEqual([world.uploads.length, world.direct.length], [0, PIECES]);
});

test('and while the server asked for a pause', async () => {
    const world = setUp();
    Object.assign(world, { no: 'rate_limited', retryAfter: 60_000 });
    const begun = Date.now();
    world.begin();
    let isOver = false;
    world.carrying.then(() => {
        isOver = true;
    });
    await until(async () => {
        await pass(1);
        return isOver;
    });
    assert.ok(Date.now() - begun < 10_000, `it took ${Date.now() - begun} ms`);
});

test('the last pieces go through the server once nothing got through directly for a few seconds', async () => {
    const world = setUp();
    world.holds = true;
    Object.defineProperty(world, 'confirms', {
        get: () => {
            world.sending.channel.isStuck = world.direct.length === PIECES - 3;
            world.holds = false;
            return true;
        },
    });
    world.begin();
    await until(() => world.sending?.channel?.isStuck);
    const seconds = await serve(world, 0, 60);
    assert.ok(seconds <= 15, `it took ${seconds} seconds`);
    assert.deepEqual([world.stored.size, world.received.size], [3, PIECES - 3]);
});

test('more than the server keeps never goes there, and waits for a connection', async () => {
    const world = setUp();
    Object.assign(world, { doesAnswer: false });
    world.send.needsDirect = true;
    world.pair.phone.devices[0].online = false;
    world.begin();
    await pass(3600);
    assert.equal(world.pair.signals.length, 0);
    world.pair.phone.devices[0].online = true;
    world.pair.phone.tell('online', identities.destination.id);
    await pass(600);
    const offers = world.pair.signals.filter(({ kind }) => kind === 'offer').length;
    assert.ok(offers >= 3 && offers <= 9, `${offers} offers in ten minutes`);
    Object.assign(world, { doesAnswer: true, confirms: false });
    world.pair.phone.tell('online', identities.destination.id);
    await until(async () => {
        await pass(1);
        return world.unconfirmed.length >= 5;
    });
    for (let i = 0; i < 5; i++) world.unconfirmed.shift()();
    await settle();
    world.receiving.drop();
    world.confirms = true;
    await until(async () => {
        await pass(1);
        return world.send.transfer.done.size === PIECES;
    });
    await world.carrying;
    assert.deepEqual([world.uploads.length, world.received.size], [0, PIECES]);
});

test('a connection may open when a single piece is left', async () => {
    const world = setUp({ have: Array.from({ length: PIECES - 1 }, (_, n) => n) });
    world.send.needsDirect = true;
    await world.begin();
    assert.deepEqual(world.direct, [PIECES - 1]);
});

test('while things go directly, a full server is left alone', async () => {
    const world = setUp();
    Object.assign(world, { no: 'quota_full' });
    FakeConnection.next = { rate: 300_000 };
    world.begin();
    await pass(100);
    assert.ok(world.uploads.length <= 4, `${world.uploads.length} refused uploads`);
    assert.equal(world.send.isDirect, true);
});

test('whatever breaks and whenever, every piece ends up somewhere, and nothing counts that is nowhere', async () => {
    let seed = 1;
    const random = (n) => {
        seed = (seed * 48271) % 2147483647;
        return seed % n;
    };
    for (let round = 0; round < 40; round++) {
        const world = setUp();
        world.holds = random(2) === 0;
        world.confirms = random(2) === 0;
        const carrying = world.begin();
        let isDone = false;
        carrying.then(() => {
            isDone = true;
        });
        const happenings = [
            () => world.receiving?.drop(),
            () => world.receiving?.close(),
            () => {
                world.holds = !world.holds;
            },
            () => world.held.splice(0).forEach((goOn) => goOn()),
            () => {
                world.confirms = !world.confirms;
            },
            () => world.unconfirmed.splice(0, random(9)).forEach((confirm) => confirm()),
            () => {
                world.doesAnswer = !world.doesAnswer;
            },
            () => world.pair.phone.tell('online', identities.destination.id),
            () => mock.timers.tick(1000 * random(4)),
            () => world.received.delete([...world.received].find((chunk) => !world.told.has(chunk))), // it was lost before anyone heard of it
        ];
        for (let i = 0; i < 40 && !isDone; i++) {
            happenings[random(happenings.length)]();
            for (let n = random(20); n > 0; n--) await new Promise(setImmediate);
            for (const chunk of world.send.transfer.done)
                assert.ok(world.stored.has(chunk) || world.received.has(chunk), `round ${round}: ${chunk} is nowhere`);
        }
        Object.assign(world, { holds: false, confirms: true });
        await until(async () => {
            world.held.splice(0).forEach((goOn) => goOn());
            world.unconfirmed.splice(0).forEach((confirm) => confirm());
            await pass(1);
            return isDone;
        });
        assert.ok(world.isWhole(), `round ${round}`);
    }
});
