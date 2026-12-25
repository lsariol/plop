import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Lane } from '../js/engine/lane.js';

const PIECE = 4 * 1024 * 1024;

test('fewer pieces go at once after one broke off, and more again once they are quick', () => {
    const lane = new Lane(4);
    lane.failed();
    assert.equal(lane.slots.count, 2);
    lane.failed();
    lane.failed();
    assert.equal(lane.slots.count, 1);
    assert.equal(lane.isSlow, false, 'the connection was only gone');
    lane.arrived(PIECE, 5_000);
    lane.arrived(PIECE, 5_000);
    assert.equal(lane.slots.count, 3);
});

test('on a slow line it stays at few pieces at once, also counted for one that is not whole', () => {
    const lane = new Lane(4);
    lane.failed({ isTooSlow: true });
    lane.arrived(PIECE, 175_000);
    assert.equal(lane.slots.count, 1);
    lane.arrived(PIECE, 87_000);
    assert.equal(lane.slots.count, 1);
    assert.equal(lane.isSlow, true);
    lane.arrived(PIECE / 2, 40_000);
    assert.equal(lane.slots.count, 1);
    lane.arrived(1000, 200); // says nothing
    assert.equal(lane.slots.count, 1);
    lane.arrived(PIECE / 2, 10_000);
    assert.equal(lane.slots.count, 2);
    assert.equal(lane.isSlow, false);
});

test('pieces that take too long make it one less before the server breaks one off', () => {
    const lane = new Lane(4);
    lane.arrived(PIECE, 70_000);
    assert.deepEqual([lane.slots.count, lane.isSlow], [4, true]);
    lane.arrived(PIECE, 130_000);
    assert.deepEqual([lane.slots.count, lane.isSlow], [3, true]);
});

test('a piece may stand still for longer after trouble, but not for longer than the server waits', () => {
    const lane = new Lane(4);
    const usual = lane.patience;
    lane.failed();
    assert.equal(lane.patience, 2 * usual);
    for (let i = 0; i < 5; i++) lane.failed();
    assert.equal(lane.patience, 5 * 60_000);
    lane.arrived(PIECE, 1_000);
    assert.equal(lane.patience, usual);
});

test('room is counted in what a piece takes', () => {
    const lane = new Lane(16, { kept: 8, step: 4 });
    lane.failed();
    lane.failed();
    lane.failed();
    assert.equal(lane.slots.count, 4);
    lane.arrived(PIECE, 1_000);
    assert.equal(lane.slots.count, 8);
});
