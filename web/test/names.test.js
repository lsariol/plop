import assert from 'node:assert/strict';
import { test } from 'node:test';

import { utf8 } from '../js/engine/bytes.js';
import { plainText, safeName, safeNames } from '../js/engine/names.js';

test('names are made safe', () => {
    for (const [given, want] of [
        ['report.pdf', 'report.pdf'],
        ['../../evil.txt', 'evil.txt'],
        ['C:\\Users\\x\\a.txt', 'a.txt'],
        ['folder/', 'folder'],
        ['nul', '_nul'],
        ['COM1.log', '_COM1.log'],
        ['lpt9', '_lpt9'],
        ['COM¹', '_COM¹'],
        ['NUL .txt', '_NUL .txt'],
        ['console.txt', 'console.txt'],
        ['COM10', 'COM10'],
        ['a<b>c|d?e*f".txt', 'a_b_c_d_e_f_.txt'],
        ['stream.txt:hidden', 'stream.txt_hidden'],
        ['tab\there', 'tab_here'],
        ['photo\u202egpj.exe', 'photo_gpj.exe'],
        ['photo\u061cgpj.exe', 'photo_gpj.exe'],
        ['dots...', 'dots'],
        ['trailing. ', 'trailing'],
        ['   ', 'file'],
        ['', 'file'],
        ['..', 'file'],
        ['  lead.txt', 'lead.txt'],
        ['.gitignore', '.gitignore'],
    ])
        assert.equal(safeName(given), want, JSON.stringify(given));
});

test('long names keep their extension, and stay safe when they are cut', () => {
    const name = safeName(`${'é'.repeat(150)}.jpg`);
    assert.ok(utf8(name).length <= 200 && name.startsWith('é') && name.endsWith('.jpg'));
    assert.equal(utf8(safeName(`a.${'x'.repeat(300)}`)).length, 200);
    const long = 'a'.repeat(199);
    assert.equal(safeName(`${long}.${'b'.repeat(50)}`), long);
    assert.equal(safeName(`${long} ${'b'.repeat(50)}`), long);
    assert.equal(safeName(`NUL${' '.repeat(300)}b`), '_NUL');
    assert.equal(safeName(`${'.'.repeat(300)}b`), '.b');
    assert.equal(safeName('.'.repeat(300) + 'b'.repeat(50)), 'file');
});

test('names that would be the same get a number', () => {
    assert.deepEqual(safeNames(['a.txt', 'A.TXT', 'a.txt', '.env', '.env']), ['a.txt', 'A (2).TXT', 'a (3).txt', '.env', '.env (2)']);
});

test('text loses what would reorder it, but nothing else', () => {
    assert.equal(plainText('work\u202e\n'), 'work');
    assert.equal(plainText('שלום 👩‍👧 é'), 'שלום 👩‍👧 é');
});
