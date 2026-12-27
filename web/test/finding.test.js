import assert from 'node:assert/strict';
import { test } from 'node:test';

import { find, isEmptyQuery } from '../js/engine/finding.js';

const none = { words: '', tag: '', sender: '', kind: '' };
const item = (id, { text = '', files = [], tags = [], sender = 'desk' } = {}) => ({
    id,
    text,
    sender,
    files: files.map((name) => ({ name, type: '' })),
    tags: tags.map((name) => ({ id: `id of ${name}`, name })),
});
const items = [
    item('note', { text: 'Milk, Eier und Brot' }),
    item('link', { text: 'Look at https://example.com/Recipes', tags: ['Küche'] }),
    item('photo', { files: ['Crème.jpg'], tags: ['Küche', 'Trip'], sender: 'laptop' }),
    item('address', { text: ' https://example.com/Map ' }),
    item('film', { text: 'our trip', files: ['clip.mp4', 'notes.pdf'] }),
];
const found = (query) =>
    find(items, { ...none, ...query }, { tagsOf: ({ tags }) => tags, senderOf: ({ sender }) => (sender === 'desk' ? 'Desk PC' : 'Laptop') }).map(
        ({ id }) => id,
    );

test('words: messages, links, file names, tags and senders, without capitals or accents', () => {
    assert.deepEqual(found({ words: 'eier' }), ['note']);
    assert.deepEqual(found({ words: 'recipes' }), ['link']);
    assert.deepEqual(found({ words: 'creme' }), ['photo']);
    assert.deepEqual(found({ words: 'KUCHE' }), ['link', 'photo']);
    assert.deepEqual(found({ words: 'laptop' }), ['photo']);
    assert.deepEqual(found({ words: ' trip  ' }), ['photo', 'film']);
    assert.deepEqual(found({ words: 'trip desk' }), ['film'], 'every word has to be there');
    assert.deepEqual(found({ words: '(.*' }), []);
});

test('filters: tag, sender and kind, together with words', () => {
    assert.deepEqual(found({ tag: 'id of Küche' }), ['link', 'photo']);
    assert.deepEqual(found({ tag: 'id of Küche', sender: 'laptop' }), ['photo']);
    assert.deepEqual(found({ kind: 'text' }), ['note', 'link', 'film']);
    assert.deepEqual(found({ kind: 'link' }), ['link', 'address']);
    assert.deepEqual(found({ kind: 'photo' }), ['photo']);
    assert.deepEqual(found({ kind: 'video' }), ['film']);
    assert.deepEqual(found({ kind: 'file' }), ['film']);
    assert.deepEqual(found({ kind: 'file', words: 'milk' }), []);
    assert.deepEqual(found({}), ['note', 'link', 'photo', 'address', 'film']);
});

test('a query of spaces is none', () => {
    assert.ok(isEmptyQuery({ ...none, words: '  ' }));
    assert.ok(!isEmptyQuery({ ...none, kind: 'text' }));
});
