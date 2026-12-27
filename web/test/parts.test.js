import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asItem, isMoving, isWhole, keyOf, pick, without } from '../js/engine/parts.js';

const record = {
    id: 'x',
    text: 'hello',
    size: 60,
    files: [
        { name: 'a', size: 10 },
        { name: 'b', size: 20 },
        { name: 'c', size: 30 },
    ],
};

test('what was deleted is not shown, and the others keep their numbers', () => {
    const item = asItem(without(record, { text: false, files: [0] }));
    assert.deepEqual(
        item.files.map(({ name, number }) => [name, number]),
        [
            ['b', 1],
            ['c', 2],
        ],
    );
    assert.equal(item.size, 50);
    assert.equal(item.text, 'hello');
    const less = asItem(without(without(record, { text: false, files: [0] }), { text: true, files: [2] }));
    assert.deepEqual([less.text, less.files.map(({ number }) => number)], ['', [1]]);
    assert.equal(without(without(record, { text: true, files: [0, 1] }), { text: false, files: [2] }), null);
    assert.equal(without({ ...record, files: [] }, { text: true, files: [] }), null);
});

test('a version before this one still finds every file by its place', () => {
    const left = without(record, { text: false, files: [1] });
    assert.deepEqual(
        left.files.map(({ name, size }) => [name, size]),
        [
            ['a', 10],
            ['Deleted', 0],
            ['c', 30],
        ],
    );
    assert.equal(left.size, 40);
});

test('some of a thing', () => {
    const item = asItem(without(record, { text: false, files: [0] }));
    const some = pick(item, { text: false, files: [2] });
    assert.deepEqual([some.text, some.files.map(({ name }) => name), some.size], ['', ['c'], 30]);
    assert.notEqual(keyOf(some), keyOf(item));
    assert.notEqual(keyOf(some), keyOf(pick(item, { text: true, files: [2] })));
    assert.equal(keyOf(item), 'x');
    assert.ok(!isWhole(item, some.parts));
    assert.ok(isWhole(item, { text: true, files: [1, 2] }));
    assert.ok(!isWhole(item, { text: false, files: [1, 2] }));
    assert.ok(isWhole({ ...item, text: '' }, { text: false, files: [1, 2] }));
});

test('what is being moved', () => {
    assert.ok(!isMoving(record));
    assert.ok(isMoving({ move: { id: 'm' } }) && isMoving({ partMove: { id: 'm' } }));
    assert.ok(!isMoving({ move: { id: 'm', failed: 'expired' }, partMove: undefined }));
});
