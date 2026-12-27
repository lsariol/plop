import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TagView, addUses, cleanName, emptyList, hasRoom, nameKey, nextChanges, takeList, takeResults, withoutList } from '../js/engine/tag-list.js';

const DAY = 24 * 3600_000;
const live = (id, name, more) => ({ id, name, color: null, pinned: false, state: 'live', merged_into: null, ...more });
const merged = (id, into) => live(id, id, { state: 'merged', merged_into: into });
const deleted = (id) => live(id, id, { state: 'deleted' });
/** A list as the server has it, with changes that are still to be sent. */
function listOf(tags, ...changes) {
    const state = emptyList('me');
    takeList(state, { revision: 10, complete: true, tags });
    state.changes = changes.map((change, i) => ({ key: `k${i}`, ...change }));
    return state;
}
const names = (state) => new TagView(state).list.map(({ name }) => name);
const nameOf = (state, id) => new TagView(state).current(id)?.name ?? null;

test('names are cleaned and compared as the server does it', () => {
    for (const [given, want] of [
        ['  Work \t to\u3000do ', 'Work to do'],
        ['a\u0085b\u00a0c', 'a b c'],
        ['e\u0301te\u0301', 'été'],
        ['a\u202eb\u0000', 'ab'],
        ['a \u200e b', 'a b'],
        [' \n ', ''],
        ['x'.repeat(60), 'x'.repeat(50)],
        [`${'x'.repeat(49)} y`, 'x'.repeat(49)],
        ['👩‍👧'.repeat(20), [...'👩‍👧'.repeat(20)].slice(0, 50).join('')],
        ['half \ud83d', 'half \ufffd'],
    ])
        assert.equal(cleanName(given), want, JSON.stringify(given));
    assert.equal(nameKey('STRASSE Ünal ΟΔΟΣ'), 'strasse ünal οδος');
});

test('changes that were not sent yet are laid over what the server said', () => {
    const tags = [live('a', 'Work'), live('b', 'Home'), live('c', 'Car')];
    const state = listOf(
        tags,
        { op: 'create', id: 'd', name: 'Trip', color: 'blue' },
        { op: 'change', id: 'a', name: 'Job', pinned: true },
        { op: 'merge', id: 'b', into: 'd' },
        { op: 'delete', id: 'c' },
    );
    assert.deepEqual(names(state), ['Job', 'Trip']);
    assert.equal(nameOf(state, 'b'), 'Trip');
    assert.equal(nameOf(state, 'c'), null);
    // What the server says meanwhile lies under them.
    takeList(state, { revision: 11, complete: false, tags: [live('a', 'Office', { color: 'red' })] });
    assert.deepEqual(new TagView(state).current('a'), { id: 'a', name: 'Job', color: 'red', pinned: true });
});

test('nothing is laid over that the server would refuse or that comes too late', () => {
    const tags = [live('a', 'Work'), live('b', 'Home')];
    assert.deepEqual(names(listOf(tags, { op: 'change', id: 'a', name: 'HOME', color: 'red' })), ['Home', 'Work']);
    assert.deepEqual(names(listOf(tags, { op: 'change', id: 'a', name: 'WORK' })), ['Home', 'WORK']);
    assert.deepEqual(names(listOf(tags, { op: 'merge', id: 'a', into: 'gone' })), ['Home', 'Work']);
    assert.deepEqual(names(listOf([live('a', 'Work'), merged('b', 'a')], { op: 'merge', id: 'a', into: 'b' })), ['Work']);
    assert.deepEqual(names(listOf([live('a', 'Work'), merged('b', 'a')], { op: 'change', id: 'b', name: 'Back' }, { op: 'create', id: 'b', name: 'Back' })), [
        'Work',
    ]);
});

test('a new tag whose name another device was faster with is that one', () => {
    const state = listOf(
        [live('x', 'work')],
        { op: 'create', id: 'a', name: 'Work' },
        { op: 'change', id: 'a', color: 'red' },
        { op: 'merge', id: 'x2', into: 'a' },
    );
    assert.equal(nameOf(state, 'a'), 'work');
    assert.equal(new TagView(state).current('x').color, 'red');
    // The rest waits until it's known which tag it's about.
    const sent = nextChanges(state.changes);
    assert.deepEqual(
        sent.map(({ key }) => key),
        ['k0'],
    );
    takeResults(state, sent, [{ tag: live('x', 'work') }]);
    assert.deepEqual(state.changes, [
        { key: 'k1', op: 'change', id: 'x', color: 'red' },
        { key: 'k2', op: 'merge', id: 'x2', into: 'x' },
    ]);
    assert.equal(nameOf(state, 'a'), 'work');
});

test('a request holds at most 100 changes, and none about a tag it makes itself', () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ op: 'create', id: `t${i}`, name: `tag ${i}` }));
    assert.equal(nextChanges(many).length, 100);
    assert.equal(nextChanges([many[0], many[1], { op: 'delete', id: 't0' }, many[2]]).length, 2);
    assert.equal(nextChanges([many[0], { op: 'merge', id: 'old', into: 't0' }]).length, 1);
    assert.deepEqual(nextChanges([]), []);
});

test('an answer takes away what was sent, and nothing that was added meanwhile', () => {
    const state = listOf([live('a', 'Work')], { op: 'change', id: 'a', name: 'Job' });
    const sent = nextChanges(state.changes);
    state.changes.push({ key: 'later', op: 'change', id: 'a', color: 'red' });
    takeResults(state, sent, [{ tag: live('a', 'Job') }]);
    assert.deepEqual(
        state.changes.map(({ key }) => key),
        ['later'],
    );
    assert.deepEqual(new TagView(state).current('a'), { id: 'a', name: 'Job', color: 'red', pinned: false });
    assert.equal(state.revision, 10, 'another change may lie before that answer');
});

test('a name that is taken is undone and told; a full list too', () => {
    const state = listOf([live('a', 'Work'), live('b', 'Home')], { op: 'change', id: 'a', name: 'Garden' }, { op: 'create', id: 'c', name: 'One more' });
    takeResults(state, [...state.changes], [{ error: { code: 'conflict' }, tag: live('z', 'garden') }, { error: { code: 'quota_full' } }]);
    assert.deepEqual(names(state), ['garden', 'Home', 'Work']);
    assert.deepEqual(state.refused, [
        { key: 'k0', why: 'taken', id: 'a', name: 'Garden', other: 'z' },
        { key: 'k1', why: 'full', name: 'One more' },
    ]);
    assert.deepEqual(state.changes, []);
    // What has the refused one keeps its name, though it's in no list.
    assert.deepEqual(
        new TagView(state).of({ tags: [], tagIds: ['c', 'b'] }).map(({ name }) => name),
        ['One more', 'Home'],
    );
    assert.equal(new TagView(state).findUnlisted('ONE MORE').id, 'c');
    // There seemed to be room, so it isn't tried again before there's more.
    assert.equal(hasRoom(state), false);
    takeList(state, { revision: 11, complete: false, tags: [deleted('z')] });
    assert.equal(hasRoom(state), true);
});

test('a merge into a tag that was deleted meanwhile is told, and changes nothing', () => {
    const state = listOf([live('a', 'Work'), live('b', 'Home')], { op: 'merge', id: 'a', into: 'b' });
    assert.equal(nameOf(state, 'a'), 'Home');
    takeList(state, { revision: 11, complete: false, tags: [deleted('b')] });
    takeResults(state, [...state.changes], [{ error: { code: 'not_found' } }]);
    assert.equal(nameOf(state, 'a'), 'Work');
    assert.deepEqual(state.refused, [{ key: 'k0', why: 'unmerged', id: 'a', name: 'Work' }]);
});

test('a server set back to a backup: what it lacks is made again before what waits, and nothing is taken away', () => {
    const state = listOf(
        [live('a', 'Work', { color: 'red' }), live('b', 'Home', { pinned: true }), live('c', 'Car')],
        { op: 'create', id: 'd', name: 'Trip' },
        { op: 'change', id: 'b', name: 'House' },
    );
    takeList(state, { revision: 4, complete: true, tags: [live('c', 'Old car'), live('e', 'From before')] });
    assert.deepEqual(
        state.changes.map(({ key, ...change }) => change),
        [
            { op: 'create', id: 'a', name: 'Work', color: 'red', pinned: false },
            { op: 'create', id: 'b', name: 'Home', color: null, pinned: true },
            { op: 'create', id: 'd', name: 'Trip' },
            { op: 'change', id: 'b', name: 'House' },
        ],
    );
    assert.deepEqual(names(state), ['From before', 'House', 'Old car', 'Trip', 'Work']);
    assert.equal(state.revision, 4);
    // Set back again before it has them: each is still made once.
    takeList(state, { revision: 3, complete: true, tags: [live('c', 'Old car')] });
    assert.deepEqual(
        state.changes.map(({ id }) => id),
        ['e', 'a', 'b', 'd', 'b'],
    );
    // A complete list that isn't older takes away what it lacks.
    const other = listOf([live('a', 'Work')]);
    takeList(other, { revision: 10, complete: true, tags: [] });
    assert.deepEqual([names(other), other.changes], [[], []]);
});

test('what things keep without the list: names as shown, and IDs only if the server knows them by those names', () => {
    const state = listOf(
        [live('x', 'work'), live('b', 'Home'), live('c', 'Car'), merged('old', 'b')],
        { op: 'create', id: 'new', name: 'Trip' },
        { op: 'change', id: 'c', name: 'Bus' },
        { op: 'merge', id: 'b', into: 'x' },
    );
    state.merged.mine = 'x'; // made here, but another device was faster
    state.unlisted.late = { name: 'No room' };
    const keep = withoutList(state);
    for (const [tagIds, tags, ids] of [
        [['mine'], ['work'], ['x']],
        [['mine', 'x', 'old', 'b'], ['work'], ['x']],
        [['x', 'new'], ['work', 'Trip'], undefined],
        [['c'], ['Bus'], undefined],
        [['late'], ['No room'], undefined],
        [['gone'], [], []],
    ])
        assert.deepEqual(keep({ tags: ['as it was'], tagIds }), { tags, tagIds: ids }, tagIds.join());
    assert.deepEqual(keep({ tags: ['a name'] }), { tags: ['a name'], tagIds: undefined });
    // Before the server's list was here, IDs from an earlier time can't be judged.
    assert.deepEqual(withoutList(emptyList('me'))({ tags: ['a name'], tagIds: ['a'] }), { tags: ['a name'], tagIds: ['a'] });
});

test('the same name twice on one thing is one tag', () => {
    const view = new TagView(emptyList('me'));
    assert.deepEqual(
        view.of({ tags: ['work', 'Work', ' work ', 'home'] }).map(({ name }) => name),
        ['work', 'home'],
    );
});

test('a complete list: merges count before what is missing', () => {
    const state = listOf([live('a', 'A'), live('b', 'B'), live('c', 'C'), live('d', 'D')]);
    takeList(state, { revision: 20, complete: true, tags: [live('b', 'B'), merged('a', 'b'), merged('c', 'nowhere')] });
    assert.equal(nameOf(state, 'a'), 'B');
    assert.equal(nameOf(state, 'c'), null);
    assert.equal(nameOf(state, 'd'), null);
    // A merge the server has forgotten since still counts here.
    takeList(state, { revision: 30, complete: true, tags: [live('b', 'Bee')] });
    assert.equal(nameOf(state, 'a'), 'Bee');
    takeList(state, { revision: 31, complete: false, tags: [deleted('b')] });
    assert.equal(nameOf(state, 'a'), null);
});

test('merges in a circle, as after a restored backup, end', () => {
    const state = listOf([]);
    state.merged = { a: 'b', b: 'a' };
    assert.equal(nameOf(state, 'a'), null);
});

test('quick tags: the pinned ones, up to six, then the most used until there are three', () => {
    const now = Date.now();
    const tags = ['Ann', 'Bob', 'Cat', 'Dan'].map((name) => live(name, name));
    const quick = (state) => new TagView(state).quick.map(({ name }) => name);
    const state = listOf(tags);
    addUses(state, ['Dan'], now);
    addUses(state, ['Cat', 'Cat', 'Cat'], now - 28 * DAY); // three quarters of a use by now
    assert.deepEqual(quick(state), ['Dan', 'Cat', 'Ann']);
    addUses(state, ['Cat'], now);
    assert.deepEqual(quick(state), ['Cat', 'Dan', 'Ann']);
    // In whatever order they're noted, and also for a tag that was merged.
    const other = listOf([...tags, merged('old', 'Bob')]);
    addUses(other, ['old'], now);
    addUses(other, ['old'], now - 14 * DAY);
    assert.ok(Math.abs(other.uses.old.score - 1.5) < 1e-6);
    assert.equal(quick(other)[0], 'Bob');
    takeList(state, { revision: 11, complete: false, tags: [live('Bob', 'Bob', { pinned: true })] });
    assert.deepEqual(quick(state), ['Bob', 'Cat', 'Dan']);
    takeList(state, { revision: 12, complete: false, tags: Array.from({ length: 8 }, (_, i) => live(`p${i}`, `P${i}`, { pinned: true })) });
    assert.deepEqual(quick(state), ['Bob', 'P0', 'P1', 'P2', 'P3', 'P4']);
});

test('suggestions: names that begin with it first, the most used before others', () => {
    const state = listOf(['Garden', 'Car', 'Cards', 'Scarf', 'Home'].map((name) => live(name, name)));
    addUses(state, ['Cards']);
    const suggest = (typed) => new TagView(state).suggest(typed).map(({ name }) => name);
    assert.deepEqual(suggest('CAR'), ['Cards', 'Car', 'Scarf']);
    assert.deepEqual(suggest('zzz'), []);
});

test('a color this version does not know counts as none', () => {
    const state = listOf([live('a', 'A', { color: 'magenta' }), live('b', 'B', { color: 'teal' })]);
    assert.deepEqual(
        new TagView(state).list.map(({ color }) => color),
        [null, 'teal'],
    );
});
