import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as h from './harness.mjs';
import { activity, go, item, kept, own, ownId, receipt, send, until } from './receive.mjs';

const { kind } = h;
before(() => h.setup());
after(h.teardown);
beforeEach(() => { h.complaints.length = 0; });
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { rate: 0, down_rate: 0, onChunk: null, onAny: null });
    assert.deepEqual(h.complaints, []);
    for (const c of h.browser.contexts()) await c.close();
});

test('a message with a link, a tag, a photo and files arrive once, with a valid receipt', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    const png = Buffer.from(await page.evaluate(async () => {
        const c = document.createElement('canvas');
        c.width = 800; c.height = 500;
        const x = c.getContext('2d');
        x.fillStyle = '#4CC3FF'; x.fillRect(0, 0, 800, 500); x.fillStyle = '#16171B'; x.fillRect(100, 100, 200, 200);
        const blob = await new Promise((ok) => { c.toBlob(ok, 'image/png'); });
        return [...new Uint8Array(await blob.arrayBuffer())];
    }));
    const long = Buffer.from('the same line again\n'.repeat(400_000));
    const id = await send(home, me, { text: 'Look: https://example.com/a?b=1.', tags: ['work'], files: [
        { name: 'photo.png', type: 'image/png', data: png }, { name: 'log.txt', type: 'text/plain', data: long }, { name: 'empty.bin', data: Buffer.alloc(0) }] });
    await page.locator('#inboxTab .count').waitFor();
    await go(page, 'inbox');
    const row = item(page, 'Look');
    await row.waitFor();
    assert.equal(await row.locator('a').getAttribute('href'), 'https://example.com/a?b=1');
    await row.locator('.picture img').waitFor();
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).state === 'delivered');
    assert.ok((await receipt(home, id, 'delivered')).valid);
    const files = await kept(page);
    assert.deepEqual(Object.entries(files).filter(([p]) => !p.endsWith('.small')).map(([, size]) => size).sort((a, b) => a - b), [0, png.length, long.length]);
    await h.shot(page, 'phone-inbox');
});

test('hostile names, types and texts stay plain text and plain data', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    await go(page, 'inbox');
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>document.title="owned"</script></svg>');
    const html = Buffer.from('<script>document.title="owned"</script>');
    await send(home, me, {
        text: '<img src=x onerror="document.title=\'owned\'"> javascript:alert(1) https://example.com/\u202egpj.exe', tags: ['<b>x</b>', 'a\u202eb'],
        files: [{ name: '../../<img src=x onerror=alert(1)>.svg', type: 'image/svg+xml', data: svg }, { name: 'page.html', type: 'text/html', data: html },
            { name: 'photo\u202egpj.exe', type: 'image/png', data: html }, { name: `${'ü'.repeat(251)}.txt`, type: 'text/plain', data: html }],
    });
    const row = item(page, 'javascript:');
    await row.waitFor();
    assert.equal(await page.locator('#inboxList img').count(), 0);
    assert.equal(await page.locator('#inboxList svg svg, #inboxList script, #inboxList b').count(), 0);
    assert.deepEqual(await row.locator('.item-tags li').allInnerTexts(), ['<b>x</b>', 'ab']);
    assert.equal(await row.locator('a').getAttribute('href'), 'https://example.com/');
    assert.equal(await row.locator('.picture').getAttribute('aria-label'), 'Open photo_gpj.exe');
    await h.shot(page, 'phone-inbox-hostile');
    // The picture that isn't one says so.
    await row.locator('.picture').click();
    await page.locator('#fileText', { hasText: "can't show it" }).waitFor();
    await page.click('#fileClose');
    // An SVG and a page can only be saved, as plain data.
    await row.locator('.file', { hasText: '.svg' }).click();
    assert.equal(await page.locator('#filePreview').isVisible(), false);
    await h.shot(page, 'phone-file');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#fileSave')]);
    assert.equal(fs.readFileSync(await download.path()).equals(svg), true);
    assert.doesNotMatch(download.suggestedFilename(), /[<>/\\]/);
    await page.click('#fileClose');
    assert.equal(await page.title(), 'Plop');
});

test('what arrives damaged is thrown away, and the sender is told why', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    const files = [{ name: 'a.txt', type: 'text/plain', size: 5_000_000 }];
    const cases = { size: 'wrong_size', 'gzip-size': 'invalid_chunk', gzip: 'invalid_chunk', codec: 'unsupported_codec', place: 'invalid_chunk', digest: 'digest_mismatch', trailer: 'invalid_trailer' };
    for (const [broken, reason] of Object.entries(cases)) {
        const id = await send(home, me, { text: broken, files }, { until: '0' });
        await home.pc.do('finish', { transfer: id, break: broken }).catch(() => {}); // it may be over before all of it was sent
        const t = await until(`${broken} to fail`, async () => {
            const now = await home.pc.do('transfer', { transfer: id });
            return now.state === 'failed' && now;
        });
        assert.equal(t.reason, reason, broken);
        assert.ok((await receipt(home, id, 'failed')).valid, broken);
    }
    // The server checks signatures too, so this is one it lied about.
    h.line.onAny = async (req, res) => {
        if (req.method !== 'GET' || !/^\/api\/v1\/transfers\/[^/?]+$/.test(req.url)) return false;
        const answer = await fetch(`http://127.0.0.1:${h.PORT + 1}${req.url}`, { headers: { cookie: req.headers.cookie, 'plop-client': 'web/0.6.0' } });
        const body = await answer.json();
        body.signature = body.signature.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
        res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        return true;
    };
    const forged = await send(home, me, { text: 'forged' });
    await until('the forged one', async () => (await home.pc.do('transfer', { transfer: forged })).reason === 'invalid_signature');
    h.line.onAny = null;
    for (const [content, reason] of [[{ text: 'new', V: 2 }, 'unsupported_version'], [{ text: '' }, 'invalid_manifest'], [{ text: 'x', tags: [''] }, 'invalid_manifest'], [{ text: 'x', chunk_size: 100_000 }, 'invalid_manifest']]) {
        const id = await send(home, me, content);
        await until(reason, async () => (await home.pc.do('transfer', { transfer: id })).reason === reason);
    }
    assert.equal(await page.locator('#inboxList li').count(), 0);
    await until('the files to go', async () => Object.keys(own(await kept(page))).length === 0);
    await go(page, 'activity');
    await activity(page, 'It arrived damaged').waitFor();
    await h.shot(page, 'phone-activity-failed');
});

const threeChunks = (seed = 1) => [{ name: 'clip.mp4', type: 'video/mp4', size: 12 * 1048576, seed }];

test('a reload and a cut in the middle: it goes on where it was, and is saved once', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    const fetched = [];
    h.line.onAny = (req) => { if (req.method === 'GET' && /\/chunks\/\d+$/.test(req.url)) fetched.push(req.url.split('/').at(-1)); return false; };
    const id = await send(home, me, { files: [{ name: 'big.bin', size: 60 * 1048576, seed: 3 }] }, { until: '8' });
    await until('some of it', async () => (await home.pc.do('transfer', { transfer: id })).received?.length > 0 || fetched.length >= 8);
    await go(page, 'activity');
    await activity(page, 'big.bin').locator('text=is still sending it').waitFor();
    await h.shot(page, 'phone-activity-receiving');
    await page.reload();
    await page.locator('#sendView').waitFor();
    h.cut();
    await h.sleep(500);
    h.restore();
    await home.pc.do('finish', { transfer: id });
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid, 60_000);
    assert.equal(new Set(fetched).size, 15);
    assert.ok(fetched.length <= 15 + 2, `${fetched.length} fetches`);
    await go(page, 'inbox');
    assert.equal(await page.locator('#inboxList .item').count(), 1);
    const hashes = await home.pc.do('hashes', { transfer: id });
    assert.deepEqual(await page.evaluate(async (path) => {
        let folder = await navigator.storage.getDirectory();
        for (const part of path) folder = await folder.getDirectoryHandle(part);
        const file = await (await folder.getFileHandle('0')).getFile();
        const all = [];
        for (let at = 0; at < file.size; at += 4194304) {
            const hash = await crypto.subtle.digest('SHA-256', await file.slice(at, at + 4194304).arrayBuffer());
            all.push(Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join(''));
        }
        return all;
    }, ['received', id]), hashes[0]);
});

test('a cut while chunks are on their way, and a server that restarts', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    h.line.down_rate = 6e6;
    const id = await send(home, me, { files: [{ name: 'big.bin', size: 40 * 1048576 }] });
    await go(page, 'activity');
    await activity(page, /[1-9]\d?%/).waitFor();
    h.cut();
    await activity(page, 'No connection').waitFor();
    await h.sleep(1000);
    h.restore();
    await activity(page, /%/).waitFor();
    await h.stopServer();
    await h.sleep(500);
    await h.startServer();
    h.line.down_rate = 0;
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid, 90_000);
});

test('declining, and the sender canceling, while it is on its way', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    const first = await send(home, me, { files: threeChunks() }, { until: '2' });
    await go(page, 'activity');
    await activity(page, 'clip.mp4').getByRole('button', { name: 'Decline' }).click();
    await activity(page, 'Declined').waitFor();
    await until('the sender to know', async () => (await receipt(home, first, 'declined')).valid);
    const second = await send(home, me, { text: 'second', files: threeChunks() }, { until: '2' });
    await activity(page, 'is still sending').waitFor();
    await home.pc.do('cancel', { transfer: second });
    await activity(page, 'stopped sending it').waitFor();
    await until('the files to go', async () => Object.keys(own(await kept(page))).length === 0);
    assert.equal(await page.locator('#inboxList li').count(), 0);
});

test('nothing from a device that was removed meanwhile is ever saved', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const other = await h.scanIn(home.pc, 'Laptop');
    const me = await ownId(home);
    const from = { pc: other };
    const id = await send(from, me, { text: 'from the laptop', files: threeChunks() }, { until: '2' });
    await go(page, 'activity');
    await activity(page, 'clip.mp4').waitFor();
    await home.pc.do('revoke', { device: other.id });
    await h.sleep(1500);
    assert.equal(await page.locator('#inboxList li').count(), 0);
    await activity(page, 'clip.mp4').waitFor();
    assert.doesNotMatch(await page.locator('#activityList').innerText(), /Received/);
    await until('the files to go', async () => { await page.reload(); await h.sleep(800); return Object.keys(own(await kept(page))).length === 0; });
    assert.ok(id);
});

test('two tabs: one receives, both show it, and what one deletes is gone in the other', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const second = await page.context().newPage();
    h.watch(second);
    await second.goto(`${h.ORIGIN}/app`);
    await second.locator('#sendView').waitFor();
    const me = await ownId(home);
    const posted = [];
    h.line.onAny = (req) => { if (req.url.endsWith('/receipt')) posted.push(req.url); return false; };
    for (const text of ['one', 'two', 'three']) await send(home, me, { text, files: threeChunks() });
    for (const tab of [page, second]) await tab.waitForFunction(() => document.querySelectorAll('#inboxList .item').length === 3);
    assert.equal(posted.length, 3);
    await page.bringToFront();
    await go(page, 'inbox');
    await item(page, 'two').getByRole('button', { name: /^Delete/ }).click();
    await page.click('#askYes');
    for (const tab of [page, second]) await tab.waitForFunction(() => document.querySelectorAll('#inboxList .item').length === 2);
    // The tab that receives goes away: the other takes over.
    await second.close();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await send(home, me, { text: 'four' });
    await item(page, 'four').waitFor();
});

test('deleting one, several and all of it, and nothing comes back', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    await go(page, 'inbox');
    for (const text of ['one', 'two', 'three', 'four', 'five']) {
        await send(home, me, { text, files: [{ name: `${text}.bin`, size: 100_000 }] });
        await item(page, text).waitFor();
    }
    assert.deepEqual(await page.locator('.item-text').allInnerTexts(), ['five', 'four', 'three', 'two', 'one']);
    await item(page, 'three').getByRole('button', { name: /^Delete/ }).click();
    await h.shot(page, 'phone-inbox-delete');
    await page.locator('#askDialog button[value=no]').click();
    assert.equal(await page.locator('#inboxList .item').count(), 5);
    await item(page, 'three').getByRole('button', { name: /^Delete/ }).click();
    await page.click('#askYes');
    await page.waitForFunction(() => document.querySelectorAll('#inboxList .item').length === 4);
    await page.click('#inboxSelect');
    await item(page, 'one').locator('input').check();
    await item(page, 'two').locator('input').check();
    await h.shot(page, 'phone-inbox-select');
    await page.click('#selectionDelete');
    await page.click('#askYes');
    await page.waitForFunction(() => document.querySelectorAll('#inboxList .item').length === 2);
    await page.locator('#selection').waitFor({ state: 'hidden' });
    await page.reload();
    await page.locator('#inboxList .item').nth(1).waitFor();
    await page.click('#settingsButton');
    await page.locator('#receivedText', { hasText: '2 things, 200 KB' }).waitFor();
    await h.shot(page, 'phone-settings');
    await page.click('#deleteReceived');
    await page.click('#askYes');
    await page.locator('#receivedText', { hasText: 'Nothing right now' }).waitFor();
    assert.deepEqual(own(await kept(page)), {});
    await page.reload();
    await h.sleep(1000);
    assert.equal(await page.locator('#inboxList .item').count(), 0);
});

test('files the browser took away are not offered any more', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    const id = await send(home, me, { text: 'with a file', files: [{ name: 'a.bin', size: 1000 }, { name: 'b.png', type: 'image/png', size: 1000 }] });
    await page.locator('#inboxTab .count').waitFor();
    await page.evaluate(async (name) => (await (await navigator.storage.getDirectory()).getDirectoryHandle('received')).removeEntry(name, { recursive: true }), id);
    await page.reload();
    await page.locator('#sendView').waitFor();
    await go(page, 'inbox');
    await item(page, 'with a file').locator('.gone').waitFor();
    assert.equal(await item(page, 'with a file').getByRole('button', { name: /^Save/ }).isVisible(), false);
    await h.shot(page, 'phone-inbox-gone');
    await item(page, 'with a file').getByRole('button', { name: /^Delete/ }).click();
    await page.click('#askYes');
    await item(page, 'with a file').waitFor({ state: 'detached' });
});

test('files no record knows are swept, and signing out or leaving takes everything', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    await send(home, me, { text: 'keep', files: [{ name: 'a.bin', size: 1000 }] });
    await page.locator('#inboxTab .count').waitFor();
    await page.evaluate(async () => {
        const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('received');
        await root.getDirectoryHandle('AAAAAAAAAAAAAAAAAAAAAA', { create: true });
    });
    const folders = () => page.evaluate(async () => {
        const names = [];
        const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('received', { create: true });
        for await (const name of root.keys()) names.push(name);
        return names;
    }).catch(() => ['one that was deleted while it was looked at']);
    assert.equal((await folders()).length, 2);
    await page.reload();
    await until('the sweep', async () => (await folders()).length === 1);
    await page.click('#settingsButton');
    await page.click('#signOut');
    await page.click('#moveWithout');
    await page.locator('#askText', { hasText: 'everything received here' }).waitFor();
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    assert.deepEqual(await until('nothing left', async () => { const f = await folders(); return f.length === 0 && f; }), []);
    // The same device signs in again: what it had doesn't come back.
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.click('#passwordButton');
    await page.locator('#sendView').waitFor();
    await send(home, me, { text: 'after', files: [{ name: 'b.bin', size: 1000 }] });
    await page.waitForFunction(() => document.querySelectorAll('#inboxList .item').length === 1);
    await page.click('#settingsButton');
    await page.click('#leave');
    await page.click('#moveWithout');
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    await until('nothing left', async () => (await folders()).length === 0);
});

test('a thousand files, empty ones among them, and the longest text', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    const files = Array.from({ length: 1000 }, (_, i) => ({ name: `file ${i % 500}.txt`, type: 'text/plain', data: Buffer.from(i % 3 === 0 ? '' : `number ${i}`) }));
    const started = Date.now();
    const id = await send(home, me, { text: 'ü'.repeat(131_072), files });
    console.log(`1000 files, sent after ${Date.now() - started} ms`);
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid, 110_000);
    console.log(`1000 files: ${Date.now() - started} ms`);
    await go(page, 'inbox');
    const row = page.locator('#inboxList .item').first();
    await row.locator('text=Show all').click();
    assert.equal((await row.locator('.item-text').innerText()).length, 131_072);
    await row.locator('text=Show less').click();
    await row.locator('text=Show 995 more').click();
    assert.equal(await row.locator('.file').count(), 1000);
    assert.equal(await row.locator('.file-name').nth(999).innerText(), 'file 499 (2).txt');
    await row.locator('.file').nth(999).click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#fileSave')]);
    assert.equal(fs.readFileSync(await download.path(), 'utf8'), '');
});

test('no room: it says so, and goes on once there is some', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    await page.addInitScript(() => {
        const { estimate } = StorageManager.prototype;
        StorageManager.prototype.estimate = async function () { return window.__full ? { quota: 60e6, usage: 40e6 } : estimate.call(this); };
        window.__full = !sessionStorage.getItem('room');
    });
    await page.reload();
    await page.locator('#sendView').waitFor();
    const id = await send(home, me, { files: threeChunks() });
    await go(page, 'activity');
    await activity(page, 'No room').waitFor();
    await h.shot(page, 'phone-activity-full');
    await page.evaluate(() => { window.__full = false; window.dispatchEvent(new Event('focus')); });
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid);
});

test('a browser that counts more than Plop holds does not stop it', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    // WebKit counts what it set aside for open files: 960 MB while 145 MB were there
    await page.addInitScript(() => { StorageManager.prototype.estimate = async () => ({ quota: 1000e6, usage: 990e6 }); });
    await page.reload();
    await page.locator('#sendView').waitFor();
    const id = await send(home, me, { files: threeChunks() });
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid);
});

test('a device from before this version says by itself that it can receive', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const said = () => page.evaluate(async () => (await (await fetch('/api/v1/devices', { headers: { 'Plop-Client': 'web/0.6.0' } })).json()).devices.find((d) => d.name === 'iPhone').capabilities);
    assert.equal((await said()).receive, true);
    assert.equal((await said()).max_file_bytes, 500e6);
    await page.evaluate(() => fetch('/api/v1/devices/self/capabilities', { method: 'PUT', headers: { 'Plop-Client': 'web/0.6.0', 'Content-Type': 'application/json' },
        body: JSON.stringify({ protocol: 1, codecs: ['stored', 'gzip'], receive: false, direct: false, max_file_bytes: null }) }));
    assert.equal((await said()).receive, false);
    await page.reload();
    await until('the update', async () => (await said()).receive);
});

test('without private storage it only sends, and says why', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.addInitScript(() => { delete StorageManager.prototype.getDirectory; });
    const { link } = await home.pc.do('invite');
    await page.goto(h.ORIGIN + link);
    await page.locator('#iphoneHere').click();
    await page.locator('.destination').first().waitFor();
    await go(page, 'inbox');
    await page.locator('#inboxWhy', { hasText: "can't keep files" }).waitFor();
    await h.shot(page, 'phone-inbox-cannot');
    await page.click('#settingsButton');
    await page.locator('#receivedText', { hasText: "can't keep files" }).waitFor();
});

test("in an iPhone's app on the home screen, files are shared, and saved only if they can't be", async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.addInitScript(() => {
        const given = { standalone: true, canShare: ({ files }) => files.every((f) => f.name !== 'odd.bin'), share: async (data) => { window.__shared = data.files.map((f) => f.name); } };
        for (const [name, value] of Object.entries(given)) Object.defineProperty(navigator, name, { value });
    });
    await page.reload();
    await page.locator('#sendView').waitFor();
    const me = await ownId(home);
    for (const name of ['plain.bin', 'odd.bin']) await send(home, me, { text: `the ${name}`, files: [{ name, size: 1000 }] });
    await go(page, 'inbox');
    const button = (words, name) => item(page, words).getByRole('button', { name });
    await button('plain.bin', /^Share/).click();
    assert.deepEqual(await page.evaluate(() => window.__shared), ['plain.bin']);
    assert.equal(await button('plain.bin', /^Save/).isVisible(), false);
    await item(page, 'plain.bin').locator('.file').click();
    await page.locator('#fileShare').waitFor();
    assert.equal(await page.locator('#fileSave').isVisible(), false);
    await page.click('#fileClose');
    // What can't be shared is saved, but not without a word about it.
    await button('odd.bin', /^Save/).waitFor();
    assert.equal(await button('odd.bin', /^Share/).isVisible(), false);
    let downloads = 0;
    page.on('download', () => { downloads++; });
    await button('odd.bin', /^Save/).click();
    await page.locator('#askText', { hasText: 'close Plop and open it again' }).waitFor();
    await page.locator('#askDialog button[value=no]').click();
    await h.sleep(300);
    assert.equal(downloads, 0);
    await button('odd.bin', /^Save/).click();
    await Promise.all([page.waitForEvent('download'), page.click('#askYes')]);
    await page.click('#inboxSelect');
    assert.equal(await page.locator('#selectionSave').isVisible(), false);
});
