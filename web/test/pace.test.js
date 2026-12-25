import assert from 'node:assert/strict';
import { test } from 'node:test';

import { waitOf } from '../js/engine/api.js';
import { Pace } from '../js/engine/pace.js';

test('a speed is told once it says something, and is smoothed', () => {
    const pace = new Pace();
    pace.note(0, 0, 0);
    pace.note(1000, 2000, 1000);
    assert.deepEqual(pace.look(10_000, 1000), { at: 1000, speed: null, secondsLeft: null });
    pace.note(2000, 4000, 2000);
    assert.deepEqual(pace.look(10_000, 2000), { at: 2000, speed: 1000, secondsLeft: 5 }); // half of it was compressed away
    pace.note(12_000, 14_000, 3000); // a burst
    assert.equal(pace.look(10_000, 2400).speed, 1000, 'it changes at most twice a second');
    assert.equal(pace.look(10_000, 3000).speed, 4000);
});

test('what lies far back does not count, and a standstill shows', () => {
    const pace = new Pace();
    for (let s = 0; s <= 10; s++) pace.note(s * 1e6, s * 1e6, s * 1000);
    for (let s = 11; s <= 20; s++) pace.note(10e6 + (s - 10) * 1000, 10e6 + (s - 10) * 1000, s * 1000);
    assert.equal(pace.look(5000, 20_000).speed, 1000);
    assert.equal(pace.look(5000, 20_000).secondsLeft, 5);
    assert.ok(pace.look(5000, 80_000).speed < 200);
    pace.reset();
    assert.equal(pace.look(5000, 90_000).speed, null);
});

test('nothing moved: no speed and no time', () => {
    const pace = new Pace();
    pace.note(5, 5, 0);
    pace.note(5, 5, 3000);
    assert.deepEqual(pace.look(10, 3000), { at: 3000, speed: null, secondsLeft: null });
});

test('a Retry-After is a number of seconds or a date', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    assert.equal(waitOf('2', now), 2000);
    assert.equal(waitOf('Thu, 01 Jan 2026 00:00:05 GMT', now), 5000);
    for (const nothing of [null, '', '-3', 'soon', 'Wed, 31 Dec 2025 23:00:00 GMT']) assert.equal(waitOf(nothing, now), 0, String(nothing));
});
