import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sameCapabilities } from '../js/engine/capabilities.js';
import { defaultDestination, hasDefaults } from '../js/engine/destinations.js';
import { isPicture, isVideo, safeType, summary, titleOf } from '../js/engine/summary.js';
import { findLinks } from '../js/engine/links.js';
import { Run } from '../js/engine/inbox.js';

test('where a new send goes', () => {
    const account = (own, common, ...receivers) => ({
        own: { default_destination: own },
        info: { default_destination: common },
        canSendTo: (id) => receivers.includes(id),
        destinations: receivers.map((id) => ({ id, online: false })),
    });
    assert.equal(defaultDestination(account('pc', 'laptop', 'pc', 'laptop')), 'pc');
    assert.equal(defaultDestination(account(null, 'laptop', 'pc', 'laptop')), 'laptop');
    // One that isn't trusted, can't receive or is this device itself is passed over.
    assert.equal(defaultDestination(account('gone', 'laptop', 'pc', 'laptop')), 'laptop');
    assert.equal(defaultDestination(account('gone', 'me', 'pc', 'laptop')), null);
    assert.equal(defaultDestination(account('gone', 'me', 'pc')), 'pc');
    assert.equal(defaultDestination(account(null, null)), null);
    // A server that knows no defaults.
    assert.equal(defaultDestination(account(undefined, undefined, 'pc')), 'pc');
    assert.equal(defaultDestination({ ...account(undefined, undefined, 'pc', 'laptop'), own: undefined, info: null }), null);
    assert.ok(hasDefaults(account(null, null)));
    assert.ok(!hasDefaults(account(undefined, null)));
});

test('capabilities are compared whatever their order', () => {
    assert.ok(sameCapabilities({ receive: true, codecs: ['stored', 'gzip'] }, { codecs: ['stored', 'gzip'], receive: true }));
    assert.ok(!sameCapabilities({ receive: false }, { receive: true }));
    assert.ok(!sameCapabilities(undefined, { receive: true }));
});

test('what arrived, in a few words', () => {
    const photo = { name: 'a.jpg', type: 'image/jpeg' };
    const video = { name: 'b.MOV', type: '' };
    assert.equal(summary({ files: [] }), 'Message');
    assert.equal(summary({ files: [photo] }), 'Photo');
    assert.equal(summary({ files: [photo, photo] }), '2 photos');
    assert.equal(summary({ files: [video] }), 'Video');
    assert.equal(summary({ files: [photo, video] }), '2 files');
    assert.equal(titleOf({ text: 'x', files: [photo, video] }), 'a.jpg and 1 more');
    assert.equal(titleOf({ text: ' hello ', files: [] }), 'hello');
});

test('nothing that could run is shown as a picture or handed on as a page', () => {
    for (const type of ['image/svg+xml', 'text/html', 'application/xhtml+xml', 'text/xml', 'application/javascript', 'IMAGE/PNG; x', 'image/png\n']) {
        const file = { name: 'photo.png', type };
        assert.ok(!isPicture(file) && !isVideo(file), type);
        assert.equal(safeType(file), 'application/octet-stream', type);
    }
    assert.equal(safeType({ name: 'a.svg', type: '' }), 'application/octet-stream');
    assert.equal(safeType({ name: 'a.JPG', type: '' }), 'image/jpeg');
    assert.equal(safeType({ name: 'a', type: 'video/mp4' }), 'video/mp4');
    assert.equal(safeType({ name: 'a.pdf', type: 'application/pdf' }), 'application/pdf');
});

test('links in a text', () => {
    const linksIn = (text) =>
        findLinks(text)
            .filter((part) => part.link)
            .map((part) => part.link);
    for (const [text, ...want] of [
        ['nothing here'],
        ['See https://example.com/a?b=1#c.', 'https://example.com/a?b=1#c'],
        ['(http://example.com/x_(y)) and HTTPS://EXAMPLE.com!', 'http://example.com/x_(y)', 'HTTPS://EXAMPLE.com'],
        ['javascript:alert(1) data:text/html,x file:///etc ftp://x.y'],
        ['https:// http://'],
        ['"https://example.com"<b>', 'https://example.com'],
        ['https://example.com/\u202egpj.exe', 'https://example.com/'],
    ]) {
        assert.deepEqual(linksIn(text), want, text);
        assert.equal(
            findLinks(text)
                .map((part) => part.text)
                .join(''),
            text,
        );
    }
    const started = performance.now();
    assert.deepEqual(linksIn(`https://example.com/${')'.repeat(200_000)}`), ['https://example.com/']);
    assert.ok(performance.now() - started < 1000, 'a long text takes too long');
});

test('a piece that comes through the server and directly at the same time counts once', () => {
    const run = new Run();
    run.pieces = [100, 100, 100].map((length, chunk) => ({ chunk, length }));
    run.note(0, 40, 41);
    run.note(0, 70, 71, run.arriving);
    run.note(1, 30, 31);
    assert.equal(run.bytes, 100);
    run.arrived(run.pieces[0], 129);
    assert.equal(run.bytes, 130);
});
