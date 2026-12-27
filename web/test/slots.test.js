import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Slots, rankOf } from '../js/engine/slots.js';

/** Asks for room under a name, and notes in which order that was given. */
function queue(slots) {
    const order = [];
    const gives = {};
    const ask = (name, count, options) =>
        slots.take(count, options).then((give) => {
            order.push(name);
            gives[name] = give;
        });
    const settle = () =>
        new Promise((resolve) => {
            setImmediate(resolve);
        });
    return { order, gives, ask, settle };
}

test('heavy work waits its turn', async () => {
    const { order, gives, ask, settle } = queue(new Slots(4));
    ask('first', 3);
    ask('big', 4);
    ask('small', 1);
    await settle();
    assert.deepEqual(order, ['first']);
    gives.first();
    await settle();
    assert.deepEqual(order, ['first', 'big']);
    gives.big();
    await settle();
    assert.deepEqual(order, ['first', 'big', 'small']);
});

test('what is small goes first and has room of its own, and the rest goes on beside it', async () => {
    const { order, gives, ask, settle } = queue(new Slots(2, { kept: 1 }));
    ask('big 1', 1, { rank: 1 });
    ask('big 2', 1, { rank: 1 });
    ask('big 3', 1, { rank: 1 });
    ask('moved', 1, { rank: 2 });
    ask('small', 1, { rank: 0 });
    await settle();
    assert.deepEqual(order, ['big 1', 'big 2', 'small']);
    gives.small();
    await settle();
    assert.equal(order.length, 3, 'its room stays free for the next');
    ask('small 2', 1, { rank: 0 });
    gives['big 1']();
    ask('big 4', 1, { rank: 1 });
    await settle();
    assert.deepEqual(order.slice(3), ['small 2', 'big 3']);
    gives['big 2']();
    await settle();
    gives['big 3']();
    await settle();
    assert.deepEqual(order.slice(5), ['big 4', 'moved']);
});

for (const [places, options] of [
    [4, { kept: 2 }],
    [1, {}],
])
    test(`however many small ones keep coming, a big one gets on, with ${places} at once`, async () => {
        const slots = new Slots(places, options);
        let isBigIn = false;
        let last = await slots.take(1, { rank: 0 });
        slots.take(1, { rank: 1 }).then(() => {
            isBigIn = true;
        });
        for (let i = 0; i < 10 && !isBigIn; i++) {
            const next = slots.take(1, { rank: 0 }); // the next one is there before the last is done
            for (let more = 0; more < 10; more++) slots.take(1, { rank: 0 });
            last();
            await new Promise((resolve) => {
                setImmediate(resolve);
            });
            if (!isBigIn) last = await next;
        }
        assert.ok(isBigIn);
    });

test('with less at once, what runs goes on, and one still goes even if it takes more than there is', async () => {
    const slots = new Slots(16, { kept: 8, least: 4 });
    const { order, gives, ask, settle } = queue(slots);
    ['a', 'b', 'c', 'd', 'e'].forEach((name) => ask(name, 4, { rank: 1 }));
    await settle();
    assert.deepEqual(order, ['a', 'b', 'c', 'd']);
    slots.count = 1;
    assert.equal(slots.count, 4);
    ['a', 'b', 'c'].forEach((name) => gives[name]());
    await settle();
    assert.equal(order.length, 4);
    gives.d();
    ask('huge', 40, { rank: 1 });
    await settle();
    assert.deepEqual(order.slice(4), ['e']);
    gives.e();
    await settle();
    assert.deepEqual(order.slice(5), ['huge']);
    slots.count = 99;
    assert.equal(slots.count, 16);
});

test('who stops waiting lets the others go on, and room is given back only once', async () => {
    const { order, gives, ask, settle } = queue(new Slots(1));
    const stop = new AbortController();
    ask('first', 1);
    const waiting = ask('stopped', 1, { signal: stop.signal });
    ask('second', 1);
    ask('third', 1);
    stop.abort(new Error('enough'));
    await assert.rejects(waiting, /enough/);
    await settle();
    gives.first();
    gives.first();
    await settle();
    assert.deepEqual(order, ['first', 'second']);
    await assert.rejects(new Slots(1).take(1, { signal: stop.signal }), /enough/);
});

test('ranks', () => {
    assert.equal(rankOf(0), 0);
    assert.equal(rankOf(5e6), 0);
    assert.equal(rankOf(50e6), 1);
    assert.equal(rankOf(100, true), 2);
});
