import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as h from './harness.mjs';

const dir = '/tmp/files';
fs.mkdirSync(dir, { recursive: true });
/** A file of random bytes, which don't compress. */
function file(name, mb) {
    const p = path.join(dir, name);
    if (!fs.existsSync(p) || fs.statSync(p).size !== mb * 1048576) {
        const out = fs.openSync(p, 'w');
        for (let i = 0; i < mb; i += 4) fs.writeSync(out, crypto.randomBytes(Math.min(4, mb - i) * 1048576));
        fs.closeSync(out);
    }
    return p;
}
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

before(() => h.setup());
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { rate: 0, onChunk: null, onAny: null, quiet: false });
    assert.deepEqual(h.complaints, []);
    for (const c of h.browser.contexts()) await c.close();
});
const send = async (page, { text, files } = {}) => {
    await h.pane(page, 'send');
    if (text) await page.fill('#message', text);
    if (files) await page.setInputFiles('#fileInput', files);
    await page.click('#sendButton');
};
const state = (page, words) => page.locator('#activityList li', { hasText: words }).first().waitFor({ timeout: 60_000 });

test('several files, an empty one, emoji, and text that looks like HTML', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const names = ['🥞 päncakes 日本.jpg', 'empty.bin', 'log.txt', '..\\..\\evil<img src=x>.html'];
    const bodies = [crypto.randomBytes(5e6), Buffer.alloc(0), Buffer.from('the same line again\n'.repeat(400_000)), Buffer.from('<script>alert(1)</script>')];
    const text = '<img src=x onerror="document.title=\'owned\'"> & "quotes" 🫠';
    await page.fill('#tag', '<b>work</b>, zwei');
    await send(page, { text, files: names.map((name, i) => ({ name, mimeType: ['image/jpeg', '', 'text/plain', 'text/html'][i], buffer: bodies[i] })) });
    const [got] = await h.received(home.pc);
    assert.equal(got.text, text);
    assert.deepEqual(got.tags, ['<b>work</b>', 'zwei']);
    assert.deepEqual(
        got.files.map((f) => f.name),
        names,
    );
    got.files.forEach((f, i) => assert.equal(f.sha256, crypto.createHash('sha256').update(bodies[i]).digest('hex')));
    await state(page, 'Delivered');
    assert.equal(await page.title(), 'Plop');
    // only files, then only text
    await send(page, { files: [{ name: 'a.bin', mimeType: '', buffer: Buffer.from('a') }] });
    await send(page, { text: 'just this' });
    const all = await h.received(home.pc, 3);
    assert.deepEqual(
        all
            .slice(1)
            .map((g) => g.text)
            .sort(),
        ['', 'just this'],
    );
});

test('nothing to send, too long a message', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.click('#sendButton');
    await page.getByText('Type a message or add a file first.').waitFor();
    await page.fill('#message', 'é'.repeat(140_000));
    await page.click('#sendButton');
    await page.getByText('This message is too long.').waitFor();
    assert.equal(await page.inputValue('#message').then((v) => v.length), 140_000);
});

test('the connection breaks in the middle and the send goes on from there', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const p = file('cut.bin', 60);
    h.line.rate = 12e6;
    h.line.chunkPuts = 0;
    await send(page, { files: [p] });
    while (h.line.chunkPuts < 9) await h.sleep(30);
    h.cut();
    await state(page, 'No connection. It goes on by itself.');
    await h.shot(page, 'phone-no-connection');
    const before = h.line.chunkPuts;
    await h.sleep(3000);
    h.restore();
    h.line.rate = 0;
    const [got] = await h.received(home.pc);
    assert.equal(got.files[0].sha256, sha(p));
    assert.ok(h.line.chunkPuts - before < 15, `sent ${h.line.chunkPuts - before} of 15 chunks again`);
    await state(page, 'Delivered');
});

test('the server restarts in the middle', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const p = file('restart.bin', 48);
    h.line.rate = 12e6;
    h.line.chunkPuts = 0;
    await send(page, { text: 'over a restart', files: [p] });
    while (h.line.chunkPuts < 7) await h.sleep(30);
    await h.stopServer();
    await h.sleep(1500);
    await h.startServer();
    h.line.rate = 0;
    const [got] = await h.received(home.pc);
    assert.equal(got.files[0].sha256, sha(p));
    await state(page, 'Delivered');
});

test('offline: it waits and then sends by itself', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.context().setOffline(true);
    await send(page, { text: 'written offline' });
    await state(page, 'No connection. It goes on by itself.');
    await h.sleep(1500);
    await page.context().setOffline(false);
    assert.equal((await h.received(home.pc))[0].text, 'written offline');
});

test('a PC that is offline gets it later', async () => {
    const home = await h.household('Laptop');
    const page = await h.joined(home);
    await home.pc.do('online', { online: 'no' });
    await page.getByText("“Laptop” is offline. This waits, and arrives when it's back, within 24 hours.").waitFor();
    await send(page, { text: 'for later' });
    await state(page, "Laptop gets it when it's back online");
    await h.shot(page, 'phone-pc-offline');
    // Plop closed meanwhile: the list still learns of the delivery
    await page.goto('about:blank');
    await home.pc.do('online', { online: 'yes' });
    await h.received(home.pc);
    await page.goto(h.ORIGIN + '/app');
    await state(page, 'Delivered');
});

test('cancel in the middle', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.rate = 4e6;
    await send(page, { text: 'never mind', files: [file('cut.bin', 60)] });
    await state(page, /[1-9]\d*%/);
    h.line.rate = 1e5; // so it isn't done before the tap, however long the pictures take
    await h.shot(page, 'phone-sending');
    await h.pane(page, 'activity');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await state(page, 'Canceled');
    h.line.rate = 0;
    await h.sleep(800);
    assert.equal((await home.pc.do('received')).received, null);
    // back to the composer with everything
    await h.pane(page, 'activity');
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.locator('#fileList').getByText('cut.bin').waitFor();
    assert.equal(await page.inputValue('#message'), 'never mind');
    await page.locator('#activityList li').waitFor({ state: 'detached' });
});

test('a draft survives a reload, with tags and destination', async () => {
    const home = await h.household();
    await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    await page.locator('.destination', { hasText: 'Laptop' }).click();
    await page.fill('#message', 'half a thou');
    await page.fill('#tag', 'ideas');
    await page.press('#tag', 'Enter');
    await page.setInputFiles('#fileInput', [{ name: 'IMG_1.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('x') }]);
    await h.shot(page, 'phone-several-pcs');
    await page.reload();
    await page.locator('.destination').nth(1).waitFor();
    assert.equal(await page.inputValue('#message'), 'half a thou');
    assert.equal(await page.locator('.destination', { hasText: 'Laptop' }).locator('input').isChecked(), true);
    await page.locator('#tagList').getByText('ideas').waitFor();
    await page.getByText('Choose your files again: IMG_1.jpg').waitFor();
    await h.shot(page, 'phone-draft');
});

test('Plop closed in the middle: said so, with the text to send again', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.rate = 3e6;
    await send(page, { text: 'the long one', files: [file('cut.bin', 60)] });
    await state(page, /[1-9]\d*%/);
    page.on('dialog', (d) => d.accept());
    await page.reload();
    await state(page, 'Plop was closed before everything was sent.');
    await h.shot(page, 'phone-closed');
    await h.pane(page, 'activity');
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByText('Choose your files again: cut.bin').waitFor();
    assert.equal(await page.inputValue('#message'), 'the long one');
});

test('removed in the middle', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.rate = 3e6;
    await send(page, { files: [file('cut.bin', 60)] });
    await state(page, /[1-9]\d*%/);
    const me = (await home.pc.do('devices')).find((d) => d.name === 'iPhone').id;
    await home.pc.do('revoke', { device: me });
    await page.getByText('This device was removed from the account.').waitFor();
    const puts = h.line.chunkPuts;
    await h.sleep(2500);
    assert.ok(h.line.chunkPuts - puts <= 1, 'it went on sending');
    const keys = await page.evaluate(
        () =>
            new Promise((r) => {
                const o = indexedDB.open('plop');
                o.onsuccess = () => {
                    const t = o.result.transaction(['values', 'sends']);
                    const out = [];
                    t.objectStore('values').getAllKeys().onsuccess = (e) => out.push(...e.target.result);
                    t.objectStore('sends').getAllKeys().onsuccess = (e) => out.push(...e.target.result);
                    t.oncomplete = () => r(out);
                };
            }),
    );
    assert.deepEqual(keys, []);
});

test('the destination is removed in the middle', async () => {
    const home = await h.household();
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    await page.locator('.destination', { hasText: 'Laptop' }).click();
    h.line.rate = 3e6;
    await send(page, { files: [file('cut.bin', 60)] });
    await state(page, /[1-9]\d*%/);
    await home.pc.do('revoke', { device: laptop.id });
    await state(page, 'that device was removed from your account');
    await h.shot(page, 'phone-destination-removed');
});

test('the destination is removed in the middle, and the upload hears of it before the page does', async () => {
    const home = await h.household();
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    await page.locator('.destination', { hasText: 'Laptop' }).click();
    h.line.rate = 3e6;
    await send(page, { files: [file('cut.bin', 60)] });
    await state(page, /[1-9]\d*%/);
    h.line.quiet = true;
    h.hangUp();
    await home.pc.do('revoke', { device: laptop.id });
    h.line.rate = 0;
    await state(page, "Didn't send");
    await state(page, 'that device was removed from your account');
    assert.equal(await page.getByRole('button', { name: 'Send again' }).count(), 0);
});

test('quota full, and more than fits at all', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await home.pc.do('online', { online: 'no' });
    const big = file('big700.bin', 700);
    h.line.onChunk = (req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(503);
            res.end();
        });
        return true;
    };
    await send(page, { files: [big] }); // reserves 700 of 1000 MB
    await state(page, 'Something is holding it up.');
    await send(page, { text: 'and this', files: [file('cut400.bin', 400)] });
    await state(page, 'too much is waiting for your devices already');
    await h.shot(page, 'phone-quota-full');
    // together more than ever fits: refused before anything is sent
    await page.setInputFiles('#fileInput', [big, file('cut400.bin', 400)]);
    await page.click('#sendButton');
    await page.getByText('Together these files are').waitFor();
    await h.shot(page, 'phone-too-large');
    // when there's room again, sending again works
    await h.pane(page, 'activity');
    await Promise.all([
        page.waitForResponse(/\/cancel$/),
        page.locator('#activityList li', { hasText: 'big700' }).getByRole('button', { name: 'Cancel' }).click(),
    ]);
    h.line.onChunk = null;
    await home.pc.do('online', { online: 'yes' });
    await h.sleep(500);
    await h.pane(page, 'activity');
    await page.locator('#activityList li', { hasText: 'cut400' }).getByRole('button', { name: 'Send again' }).click();
    const got = await h.received(home.pc, 1, 60_000).catch(async (err) => {
        throw new Error(`${err.message}; shown: ${await page.locator('#activityList').innerText()}; last: ${h.line.requests.slice(-15).join(', ')}`);
    });
    assert.equal(got[0].text, 'and this');
});

test('more than may wait on the server is refused before the draft is gone, also right at the limit', async () => {
    const home = await h.household();
    h.plop('limits', home.username, '--waiting', '40MB', '--largest', '500MB');
    const page = await h.joined(home);
    const most = 40 * 1048576; // which the app shows as 42 MB, like a phone does
    let created = 0;
    h.line.onAny = async (req) => {
        if (req.method === 'POST' && req.url === '/api/v1/transfers') created++;
    };
    const refused = async (bytes, text) => {
        await page.setInputFiles('#fileInput', [{ name: 'some.bin', mimeType: '', buffer: Buffer.alloc(bytes, 'x') }]);
        await page.fill('#message', 'still here');
        await page.click('#sendButton');
        await page
            .locator('#composerError:not([hidden])')
            .waitFor({ timeout: 4000 })
            .catch(async (e) => {
                throw new Error((await page.locator('#activityList, #filesTotal, #composerError').allInnerTexts()) + e.message);
            });
        assert.equal(await page.locator('#composerError').innerText(), text);
        assert.equal(await page.inputValue('#message'), 'still here');
        assert.equal(await page.locator('#fileList li').count(), 1);
        await page.getByRole('button', { name: 'Remove some.bin' }).click();
    };
    await refused(45e6, '“some.bin” is 45 MB. Up to 42 MB can be sent at once.');
    await refused(most, '“some.bin” is 42 MB. A little less than 42 MB can be sent at once.');
    assert.equal(created, 0);
    // the most that fits is taken
    await send(page, { text: 'fits', files: [{ name: 'fits.bin', mimeType: '', buffer: Buffer.alloc(most - 10 * 29, 'x') }] });
    assert.equal((await h.received(home.pc))[0].text, 'fits');
    // under Relay nothing has to wait there, so only the largest counts
    h.plop('limits', home.username, '--keep', 'no', '--waiting', '40MB', '--largest', '500MB');
    await page.reload();
    await page.locator('.destination', { hasText: 'Online' }).waitFor();
    await send(page, { text: 'relayed', files: [{ name: 'more.bin', mimeType: '', buffer: Buffer.alloc(45e6, 'x') }] });
    assert.equal((await h.received(home.pc, 2)).at(-1).text, 'relayed');
});

test('canceled before the server knew of it: nothing stays reserved', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    let created = false;
    let letGo;
    const isCanceled = new Promise((ok) => {
        letGo = ok;
    });
    h.line.onAny = async (req) => {
        if (req.method !== 'POST' || req.url !== '/api/v1/transfers') return;
        created = true;
        await isCanceled;
    };
    await send(page, { files: [file('cut.bin', 60)] });
    while (!created) await h.sleep(20);
    await h.pane(page, 'activity');
    const cancels = () => h.line.requests.filter((r) => r.endsWith('/cancel')).length;
    const before = cancels();
    await page.locator('#activityList').getByRole('button', { name: 'Cancel' }).click();
    while (cancels() === before) await h.sleep(20); // the server doesn't know what that's about
    letGo();
    while (cancels() === before + 1) await h.sleep(20);
    await state(page, 'Canceled');
    const used = async () =>
        (await page.evaluate(async () => (await (await fetch('/api/v1/account', { headers: { 'Plop-Client': 'web/0.5.0' } })).json()).used)).pending_bytes;
    for (const until = Date.now() + h.PATIENCE; (await used()) > 0; ) {
        assert.ok(Date.now() < until, 'it stays reserved');
        await h.sleep(100);
    }
});

for (const [how, act] of [
    ['coming back', (page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))],
    ['a few minutes', (page) => page.clock.fastForward(181_000)],
]) {
    test(`the event of a delivery gets lost: asked again after ${how}`, async () => {
        const home = await h.household();
        const page = await h.joined(home);
        await page.routeWebSocket(/events/, (ws) => {
            const server = ws.connectToServer();
            server.onMessage((m) => {
                if (!String(m).includes('delivered')) ws.send(m);
            });
        });
        await page.clock.install();
        await page.reload();
        await page.locator('.destination .online').waitFor();
        await home.pc.do('mode', { mode: 'hold' });
        await send(page, { text: 'quiet' });
        await state(page, 'On its way');
        await h.sleep(300);
        await home.pc.do('mode', { mode: '' });
        await h.received(home.pc);
        await h.sleep(1500);
        assert.match(await page.locator('#activityList').innerText(), /On its way/);
        await page.clock.fastForward(4_000);
        await act(page);
        await state(page, 'Delivered');
    });
}

test('too many uploads: waits and goes on', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    let refused = 0;
    h.line.onChunk = (req, res) => {
        if (refused >= 6) return false;
        refused++;
        req.resume();
        req.on('end', () => {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
            res.end('{"error":{"code":"rate_limited","message":"Too many uploads at once."}}');
        });
        return true;
    };
    const p = file('restart.bin', 48);
    await send(page, { files: [p] });
    assert.equal((await h.received(home.pc))[0].files[0].sha256, sha(p));
    assert.equal(refused, 6);
});

test('turned down, failed there, and content lost on the server', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await home.pc.do('mode', { mode: 'decline' });
    await send(page, { text: 'one' });
    await state(page, "Desk PC didn't take it");
    await home.pc.do('mode', { mode: 'fail' });
    await send(page, { text: 'two' });
    await state(page, 'something went wrong on Desk PC');
    await home.pc.do('mode', { mode: 'damaged' });
    await send(page, { text: 'two again' });
    await state(page, 'it arrived damaged');
    await home.pc.do('mode', { mode: 'hold' });
    await send(page, { text: 'three', files: [{ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: crypto.randomBytes(3e6) }] });
    await state(page, 'On its way');
    const store = path.join(h.payloads, 'v1');
    const chunks = fs.readdirSync(store, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    const newest = chunks.map((f) => path.join(f.parentPath, f.name)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    fs.rmSync(newest);
    await home.pc.do('mode', { mode: '' });
    await state(page, 'the server lost part of it. Send it again.');
    await h.shot(page, 'phone-recent-failed');
    await h.pane(page, 'activity');
    await page.locator('#activityList li', { hasText: 'photo.jpg' }).getByRole('button', { name: 'Send again' }).click();
    const got = await h.received(home.pc);
    assert.equal(got.at(-1).text, 'three');
});

test('a delivery the PC did not sign is not called delivered', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.onAny = async (req, res) => {
        if (req.method !== 'GET' || !/^\/api\/v1\/transfers\/[^/?]+$/.test(req.url)) return false;
        const answer = await fetch(`http://127.0.0.1:${h.PORT + 1}${req.url}`, { headers: { cookie: req.headers.cookie, 'plop-client': 'web/0.5.0' } });
        const body = await answer.json();
        if (body.state === 'delivered') body.receipt = body.receipt.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
        return true;
    };
    await send(page, { text: 'really?' });
    await state(page, "The server says Desk PC has it, but that couldn't be checked");
    assert.equal(await page.locator('.delivered').count(), 0);
});

test('a file that changes while it is sent', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const p = path.join(dir, 'changing.bin');
    fs.copyFileSync(file('cut.bin', 60), p);
    fs.utimesSync(p, 1.7e9, 1.7e9); // WebKit compares whole seconds
    h.line.rate = 5e6;
    await send(page, { text: 'with a file', files: [p] });
    await state(page, /[1-9]\d*%/);
    fs.appendFileSync(p, 'more');
    await state(page, 'Choose it again.');
    assert.equal(await page.getByRole('button', { name: 'Send again' }).count(), 0);
    await h.pane(page, 'activity');
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.locator('#filesAgain', { hasText: 'changing.bin' }).waitFor();
    assert.equal(await page.inputValue('#message'), 'with a file');
});

test('signed out in the middle: goes on after signing in again', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.rate = 4e6;
    await send(page, { text: 'patience', files: [file('restart.bin', 48)] });
    await state(page, /[1-9]\d*%/);
    const cookies = await page.context().cookies();
    await page.context().clearCookies({ name: 'plop_session' });
    assert.ok(cookies.length > 0);
    await page.getByRole('heading', { name: 'Sign in again' }).waitFor({ timeout: 60_000 });
    await h.shot(page, 'phone-signed-out');
    h.line.rate = 0;
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.click('#passwordButton');
    assert.equal((await h.received(home.pc))[0].text, 'patience');
});
