// What's on its way: pausing it, sending it to another device, how far it is, and small things ahead of big ones.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import * as h from './harness.mjs';
import { activity, go, own, kept, ownId, receipt, records, send as sendHere, until } from './receive.mjs';

before(() => h.setup());
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { rate: 0, down_rate: 0, total: 0, onChunk: null, onAny: null, quiet: false, requests: [] });
    assert.deepEqual(h.complaints, []);
    for (const c of h.browser.contexts()) await c.close();
});

const PIECE = 4 * 1048576;
const random = (name, size) => ({ name, mimeType: '', buffer: crypto.randomBytes(size) });
const hash = (data) => crypto.createHash('sha256').update(data).digest('hex');
const send = async (page, { text, files, to } = {}) => {
    await go(page, 'send');
    if (to) await page.locator('#destinationList .destination', { hasText: to }).click();
    if (text) await page.fill('#message', text);
    if (files) await page.setInputFiles('#fileInput', files);
    await page.click('#sendButton');
};
const press = (page, words, name) => activity(page, words).getByRole('button', { name, exact: true }).click();
const shows = async (page, words, pattern) => {
    let text;
    await until(`${words} to say ${pattern}`, async () => pattern.test((text = await activity(page, words).innerText()))).catch((err) => {
        throw new Error(`${err.message}; it says: ${text}`);
    });
};
const requests = (pattern) => h.line.requests.filter((r) => pattern.test(r));
const uploads = () => requests(/^PUT .*\/chunks\/\d+$/);
const downloads = () => requests(/^GET .*\/chunks\/\d+$/);
const answer = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
    return true;
};
const refuse = (res, status, code, headers) => answer(res, status, { error: { code, message: 'No.' } }, headers);
/** Chooses another device in the dialog that asks. */
async function elsewhere(page, words, name) {
    await press(page, words, 'Another device');
    await page.locator('#redirectPlaces .destination', { hasText: name }).click();
    await page.click('#redirectYes');
    await page.locator('#redirectDialog').waitFor({ state: 'hidden' });
}
const has = (pc, n) => until(`${n} to be there`, async () => ((await pc.do('received')).received?.length ?? 0) === n);
/** How the server says a transfer of this page's stands. */
const stateOf = (page, id) =>
    page.evaluate(async (transfer) => (await (await fetch(`/api/v1/transfers/${transfer}`, { headers: { 'Plop-Client': 'web/0.7.0' } })).json()).state, id);
/** What the phone does when it needs the room: Plop is gone at once. */
const close = (page) => page.goto('about:blank');
async function reopen(page) {
    await page.goto(`${h.ORIGIN}/app`);
    await page.locator('.destination .online').first().waitFor();
    await go(page, 'activity');
}
/** Answers a chunk's upload as the server does when it took too long. */
const cutShort = (req, res) => {
    req.resume();
    req.on('end', () => answer(res, 400, { error: { code: 'invalid_request', message: "The chunk's upload was cut short." } }));
    return true;
};

test('a paused send stays where it is, holds up nothing, and goes on with what is missing', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.rate = 1.5e6;
    const film = random('film.bin', 8 * PIECE);
    await send(page, { files: [film] });
    await go(page, 'activity');
    await shows(page, 'film.bin', /[2-9]\d%/);
    await press(page, 'film.bin', 'Pause');
    await shows(page, 'film.bin', /% is sent/);
    await h.shot(page, 'phone-paused');
    h.line.rate = 0;
    const before = uploads().length;
    await send(page, { text: 'meanwhile', files: [random('small.bin', 1000)] });
    assert.equal((await h.received(home.pc))[0].text, 'meanwhile');
    assert.equal(uploads().length, before + 1);
    await go(page, 'activity');
    assert.match(await activity(page, 'film.bin').innerText(), /Paused/);
    await press(page, 'film.bin', 'Resume');
    const got = await h.received(home.pc, 2);
    assert.equal(got[1].files[0].sha256, hash(film.buffer));
    await shows(page, 'film.bin', /Delivered/);
    assert.equal(requests(/^POST \/api\/v1\/transfers$/).length, 2, 'it is still the same transfer');
    assert.ok(uploads().length <= before + 1 + 8, 'nothing the server has is sent again');
});

test('a paused send that the server gave up starts again on Resume, not before', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.rate = 1.5e6;
    const film = random('film.bin', 6 * PIECE);
    await send(page, { files: [film] });
    await go(page, 'activity');
    await shows(page, 'film.bin', /[1-9]\d?%/);
    await press(page, 'film.bin', 'Pause');
    await shows(page, 'film.bin', /Paused/);
    const [first] = (await records(page, 'sends')).map((r) => r.transfer);
    h.line.rate = 0;
    h.line.onAny = async (req, res) => {
        if (!req.url.includes(`/transfers/${first}`)) return false;
        if (req.url.endsWith(first)) return answer(res, 200, { ...(await (await h.upstream(req)).json()), state: 'expired', reason: null });
        return refuse(res, 409, 'wrong_state');
    };
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    // Something else goes all the way meanwhile.
    await send(page, { text: 'meanwhile' });
    await has(home.pc, 1);
    await go(page, 'activity');
    assert.equal(requests(/^POST \/api\/v1\/transfers$/).length, 2);
    assert.match(await activity(page, 'film.bin').innerText(), /Paused/);
    await press(page, 'film.bin', 'Resume');
    assert.equal((await h.received(home.pc, 2))[1].files[0].sha256, hash(film.buffer));
    await shows(page, 'film.bin', /Delivered/);
    assert.equal(requests(/^POST \/api\/v1\/transfers$/).length, 3);
});

test('to another device while it is sent: the first gets nothing', async () => {
    const home = await h.household();
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    h.line.rate = 1.5e6;
    const film = random('film.bin', 6 * PIECE);
    await send(page, { text: 'for you', files: [film], to: 'Desk PC' });
    await send(page, { text: 'a later one', to: 'Desk PC' });
    await go(page, 'activity');
    await shows(page, 'film.bin', /[1-9]\d?%/);
    await press(page, 'film.bin', 'Another device');
    await h.shot(page, 'phone-another-device', false);
    await page.keyboard.press('Escape');
    const [first] = (await records(page, 'sends')).filter((r) => r.size > 0).map((r) => r.transfer);
    await elsewhere(page, 'film.bin', 'Laptop');
    await shows(page, 'film.bin', /To Laptop/);
    h.line.rate = 0;
    const [got] = await h.received(laptop);
    assert.equal(got.text, 'for you');
    assert.equal(got.files[0].sha256, hash(film.buffer));
    await shows(page, 'film.bin', /Delivered/);
    assert.equal(await stateOf(page, first), 'canceled');
    assert.deepEqual(
        (await h.received(home.pc)).map((r) => r.text),
        ['a later one'],
    );
    // It kept its place below what was sent after it.
    assert.match(await page.locator('#activityList li').nth(1).innerText(), /film\.bin/);
});

test('to another device while there is no connection: it happens once there is one', async () => {
    const home = await h.household();
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    await home.pc.do('mode', { mode: 'hold' });
    await send(page, { text: 'wrong device', to: 'Desk PC' });
    await go(page, 'activity');
    await shows(page, 'wrong device', /On its way/);
    h.cut();
    await elsewhere(page, 'wrong device', 'Laptop');
    await shows(page, 'wrong device', /No connection/);
    h.restore();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    assert.equal((await h.received(laptop))[0].text, 'wrong device');
    await home.pc.do('mode', { mode: '' });
    await shows(page, 'wrong device', /Delivered[\s\S]*To Laptop|To Laptop[\s\S]*Delivered/);
    assert.equal((await home.pc.do('received')).received?.length ?? 0, 0);
});

test('to another device when the first already has it: nothing is sent twice', async () => {
    const home = await h.household();
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    await home.pc.do('mode', { mode: 'hold' });
    await send(page, { text: 'too late', to: 'Desk PC' });
    await go(page, 'activity');
    await shows(page, 'too late', /On its way/);
    h.line.quiet = true; // the page doesn't hear of the delivery
    h.hangUp();
    await home.pc.do('mode', { mode: '' });
    await h.received(home.pc);
    await elsewhere(page, 'too late', 'Laptop');
    await shows(page, 'too late', /Desk PC received it already, so it didn't go to Laptop/);
    await h.shot(page, 'phone-had-it-already');
    assert.equal(requests(/^POST \/api\/v1\/transfers$/).length, 1);
    assert.equal((await laptop.do('received')).received?.length ?? 0, 0);
    h.line.quiet = false;
});

for (const isClosed of [false, true])
    test(`to another device, and the first turns out to have it as well${isClosed ? ', while Plop was closed' : ''}: the list says so`, async () => {
        const home = await h.household();
        const laptop = await h.scanIn(home.pc, 'Laptop');
        const page = await h.joined(home);
        await home.pc.do('mode', { mode: 'late' });
        await send(page, { text: 'for one', to: 'Desk PC' });
        await has(home.pc, 1); // but the server doesn't know yet
        await go(page, 'activity');
        await elsewhere(page, 'for one', 'Laptop');
        await has(laptop, 1);
        await shows(page, 'for one', /Delivered/);
        assert.doesNotMatch(await activity(page, 'for one').innerText(), /Desk PC/);
        if (isClosed) await close(page);
        await home.pc.do('confirm');
        if (isClosed) await reopen(page);
        await shows(page, 'for one', /To Laptop\. Desk PC received it too\.\s+Delivered/);
        if (!isClosed) await h.shot(page, 'phone-both-have-it');
        await close(page);
        await reopen(page);
        await shows(page, 'for one', /Desk PC received it too/);
    });

test('canceled, and it turns out that the device has it while Plop is closed: the list says so', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await home.pc.do('mode', { mode: 'late' });
    await send(page, { text: 'never mind' });
    await has(home.pc, 1);
    await go(page, 'activity');
    await press(page, 'never mind', 'Cancel');
    await shows(page, 'never mind', /Canceled/);
    await close(page);
    await home.pc.do('confirm');
    await reopen(page);
    await shows(page, 'never mind', /Delivered/);
});

test('to another device, and then Plop is closed: it never goes to the first', async () => {
    const home = await h.household();
    await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    await home.pc.do('mode', { mode: 'hold' });
    // The server has all of it, but the page never hears that.
    h.line.quiet = true;
    h.hangUp();
    let isComplete = false;
    h.line.onAny = async (req, res) => {
        if (isComplete && req.url.includes('/transfers/')) return refuse(res, 503, 'unavailable');
        if (!req.url.endsWith('/complete')) return false;
        await new Promise((ok, no) => {
            req.pipe(
                http
                    .request({ port: h.PORT + 1, method: 'POST', path: req.url, headers: { ...req.headers, 'cf-connecting-ip': '10.1.2.3' } }, (taken) => {
                        taken.resume().on('end', ok);
                    })
                    .on('error', no),
            );
        });
        isComplete = true;
        return refuse(res, 503, 'unavailable');
    };
    await send(page, { text: 'for the laptop', to: 'Desk PC' });
    await go(page, 'activity');
    await shows(page, 'for the laptop', /Plop keeps trying/);
    const [{ transfer: first }] = await records(page, 'sends');
    await elsewhere(page, 'for the laptop', 'Laptop');
    await close(page);
    Object.assign(h.line, { onAny: null, quiet: false });
    await reopen(page);
    await until('it to be canceled there', async () => (await stateOf(page, first)) === 'canceled');
    await shows(page, 'for the laptop', /Plop was closed before everything was sent/);
    await home.pc.do('mode', { mode: '' });
    await send(page, { text: 'a later one', to: 'Desk PC' });
    assert.deepEqual(
        (await h.received(home.pc)).map((r) => r.text),
        ['a later one'],
    );
});

test('paused and sent to another device: it stays paused, says so, and goes there once it may', async () => {
    const home = await h.household();
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    h.line.rate = 1e6;
    const film = random('film.bin', 6 * PIECE);
    await send(page, { files: [film], to: 'Desk PC' });
    await go(page, 'activity');
    await shows(page, 'film.bin', /[1-9]\d?%/);
    await press(page, 'film.bin', 'Pause');
    await shows(page, 'film.bin', /Paused/);
    const [{ transfer: first }] = await records(page, 'sends');
    h.line.rate = 0;
    await press(page, 'film.bin', 'Another device');
    await page.locator('#redirectPlaces .destination', { hasText: 'Laptop' }).click();
    await page.locator('#redirectNote', { hasText: 'It goes to Laptop once you resume it.' }).waitFor();
    await h.shot(page, 'phone-another-device-paused', false);
    await page.click('#redirectYes');
    await shows(page, 'film.bin', /It goes to Laptop once you resume it\.\s+Paused/);
    await h.shot(page, 'phone-paused-elsewhere');
    await until('it to be canceled for the first', async () => (await stateOf(page, first)) === 'canceled');
    assert.equal(requests(/^POST \/api\/v1\/transfers$/).length, 1, 'nothing goes to the second yet');
    await press(page, 'film.bin', 'Resume');
    assert.equal((await h.received(laptop))[0].files[0].sha256, hash(film.buffer));
    await shows(page, 'film.bin', /To Laptop[\s\S]*Delivered/);
    assert.equal((await home.pc.do('received')).received?.length ?? 0, 0);
});

test('paused just as all of it was sent: it waits for the other device, and no longer keeps other tabs from it', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await home.pc.do('mode', { mode: 'hold' });
    let letGo;
    const isPaused = new Promise((ok) => {
        letGo = ok;
    });
    h.line.onAny = async (req) => {
        if (req.url.endsWith('/complete')) await isPaused;
        return false;
    };
    h.line.rate = 4e6;
    await send(page, { files: [random('film.bin', 2 * PIECE)] });
    await go(page, 'activity');
    const pause = await activity(page, 'film.bin').getByRole('button', { name: 'Pause', exact: true }).elementHandle();
    await until('all to be sent', async () => requests(/\/complete$/).length === 1);
    await pause.evaluate((button) => button.click()); // tapped before it went away
    await until('it to be paused', async () => (await records(page, 'sends'))[0].paused);
    letGo();
    await shows(page, 'film.bin', /On its way/);
    await until('its lock to be free', () =>
        page.evaluate(async () => !(await navigator.locks.query()).held.some(({ name }) => name.startsWith('plop-send-'))),
    );
});

test('Try now goes on at once, however long the server asked to wait', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    let refused = 0;
    h.line.onAny = (req, res) => {
        if (refused > 0 || req.method !== 'POST' || !req.url.endsWith('/transfers')) return false;
        refused++;
        req.resume();
        return refuse(res, 429, 'rate_limited', { 'Retry-After': '1800' });
    };
    let isFull = true;
    h.line.onChunk = (req, res) => {
        if (!isFull) return false;
        req.resume();
        req.on('end', () => refuse(res, 429, 'rate_limited', { 'Retry-After': '1800' }));
        return true;
    };
    await send(page, { files: [random('film.bin', 6 * PIECE)] });
    await go(page, 'activity');
    await shows(page, 'film.bin', /Plop keeps trying/);
    await press(page, 'film.bin', 'Try now');
    await until('a piece to be refused', async () => uploads().length > 0);
    await shows(page, 'film.bin', /Plop keeps trying/);
    isFull = false;
    await press(page, 'film.bin', 'Try now');
    await shows(page, 'film.bin', /Delivered/);
});

test('an upload that the server cut short because the line is slow goes on with less at once, and arrives', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    let underway = 0;
    let letGo;
    const isSaid = new Promise((ok) => {
        letGo = ok;
    });
    h.line.onChunk = async (req, res) => {
        if (underway > 0) return cutShort(req, res); // only one at a time is quick enough
        underway++;
        res.on('close', () => {
            underway--;
        });
        await isSaid;
        return false;
    };
    const film = random('film.bin', 6 * PIECE);
    await send(page, { files: [film] });
    await go(page, 'activity');
    await shows(page, 'film.bin', /%[\s\S]*To Desk PC, 25 MB\. The connection is slow\.|The connection is slow\.[\s\S]*%/);
    await h.shot(page, 'phone-slow');
    letGo();
    assert.equal((await h.received(home.pc, 1, 120_000))[0].files[0].sha256, hash(film.buffer));
    await shows(page, 'film.bin', /Delivered/);
    assert.equal(requests(/^POST \/api\/v1\/transfers$/).length, 1);
});

test('a download that breaks off with several pieces at once goes on with fewer, and arrives', async () => {
    const home = await h.household();
    await h.joined(home);
    let underway = 0;
    h.line.onAny = async (req, res) => {
        if (!/^\/api\/v1\/transfers\/[^/]+\/chunks\/\d+$/.test(req.url) || req.method !== 'GET') return false;
        if (underway === 0) {
            underway++;
            res.on('close', () => {
                underway--;
            });
            return false;
        }
        res.writeHead(200, { 'Content-Length': String(PIECE) });
        res.write(Buffer.alloc(1000), () => req.socket.destroy());
        return true;
    };
    const id = await sendHere(home, await ownId(home), { files: [{ name: 'film.bin', size: 6 * PIECE, seed: 3 }] });
    await until('all of it', async () => (await receipt(home, id, 'delivered')).valid, 120_000);
});

test('removed while it was sending, then added again: what left the list is not sent any more', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    let isBroken = true;
    h.line.onChunk = (_req, res) => isBroken && refuse(res, 503, 'unavailable');
    await send(page, { text: 'forgotten', files: [random('film.bin', 2 * PIECE)] });
    await go(page, 'activity');
    await shows(page, 'film.bin', /Plop keeps trying/);
    await home.pc.do('revoke', { device: await ownId(home) });
    await page.getByText('This device was removed from the account.').waitFor();
    h.line.requests.length = 0;
    await h.joinByPassword(home, page);
    isBroken = false;
    await until('nothing to be at work for it', () =>
        page.evaluate(async () => !(await navigator.locks.query()).held.some(({ name }) => name.startsWith('plop-send-'))),
    );
    await send(page, { text: 'a new one' });
    assert.deepEqual(
        (await h.received(home.pc)).map((r) => r.text),
        ['a new one'],
    );
    assert.equal(uploads().length, 0);
});

test('what failed because its device was removed can go to another one', async () => {
    const home = await h.household();
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    h.line.rate = 1e6;
    await send(page, { files: [random('film.bin', 8 * PIECE)], to: 'Laptop' });
    await go(page, 'activity');
    await shows(page, 'film.bin', /[1-9]\d?%/);
    await home.pc.do('revoke', { device: laptop.id });
    await shows(page, 'film.bin', /Didn't send/);
    h.line.rate = 0;
    assert.equal(await activity(page, 'film.bin').getByRole('button', { name: 'Send again' }).count(), 0);
    assert.equal(await activity(page, 'film.bin').getByRole('button', { name: 'Another device' }).count(), 1);
    await elsewhere(page, 'film.bin', 'Desk PC');
    await h.received(home.pc);
    await shows(page, 'film.bin', /Delivered/);
});

test('small sends arrive while a big one takes up all that goes at once', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    let letGo;
    const isThere = new Promise((ok) => {
        letGo = ok;
    });
    let big;
    h.line.onChunk = async (req) => {
        big ??= req.url.split('/')[4];
        if (req.url.includes(big)) await isThere; // it gets nowhere before the small ones are there
        return false;
    };
    await send(page, { files: [random('film.bin', 12 * PIECE)] });
    await until('as much of it as may go at once', async () => uploads().length === 4);
    for (const text of ['quick', 'as quick']) await send(page, { text, files: [random('photo.jpg', 6e6)] });
    assert.deepEqual((await h.received(home.pc, 2)).map((r) => r.text).sort(), ['as quick', 'quick']);
    assert.equal(uploads().filter((r) => r.includes(big)).length, 4);
    letGo();
    await h.received(home.pc, 3);
});

test('a small thing arrives while several big ones are on their way', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    h.line.total = 3e6;
    const big = [];
    for (let i = 0; i < 5; i++) big.push(await sendHere(home, me, { files: [{ name: `film ${i}.bin`, size: 6 * PIECE, seed: i + 1 }] }));
    await go(page, 'activity');
    await until('four of them to move', async () => new Set(downloads().map((r) => r.split('/')[4])).size === 4);
    await until('the fifth to wait', async () => /It waits for its turn/.test(await page.locator('#activityList').innerText()));
    await h.shot(page, 'phone-many');
    const small = await sendHere(home, me, { text: 'quick', files: [{ name: 'photo.bin', size: 1e6, seed: 9 }] });
    await until('the small one', async () => (await receipt(home, small, 'delivered')).valid);
    for (const id of big) assert.equal((await home.pc.do('transfer', { transfer: id })).state, 'ready');
    h.line.total = 0;
    for (const id of big) await until('the big ones', async () => (await receipt(home, id, 'delivered')).valid);
});

test('a server that takes no more for now is asked again when it says, without starting over', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    let isFull = true;
    h.line.onChunk = (req, res) => {
        if (!isFull) return false;
        req.resume();
        req.on('end', () => refuse(res, 429, 'buffer_full', { 'Retry-After': new Date(Math.ceil(Date.now() / 1000) * 1000 + 2000).toUTCString() }));
        return true;
    };
    const film = random('film.bin', 6 * PIECE);
    await send(page, { files: [film] });
    await go(page, 'activity');
    await shows(page, 'film.bin', /Desk PC has to get some of it first/);
    isFull = false;
    assert.equal((await h.received(home.pc))[0].files[0].sha256, hash(film.buffer));
    assert.equal(requests(/^GET .*\/chunks$/).length, 0, 'the attempt went on');
});

test('what is paused here stays paused, also after a restart, and nothing that came in is fetched again', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    h.line.down_rate = 1e6;
    const id = await sendHere(home, me, { files: [{ name: 'film.bin', size: 8 * PIECE, seed: 3 }] });
    await go(page, 'activity');
    await until('some of it to be safe', async () => (await records(page, 'pieces')).length >= 2);
    await press(page, 'film.bin', 'Pause');
    await shows(page, 'film.bin', /Paused/);
    await until('it to stop', async () => {
        const n = downloads().length;
        await h.sleep(1000);
        return downloads().length === n;
    });
    const safe = (await records(page, 'pieces')).length;
    const before = (await activity(page, 'film.bin').innerText()).match(/ [1-9]\d?% is here\. Your server keeps the rest until .+\./)?.[0];
    assert.ok(before, 'it says how much is here, and until when the rest is there');
    h.line.down_rate = 0;
    h.line.requests.length = 0;
    await page.reload();
    await page.locator('.destination .online').first().waitFor();
    // Something else comes in meanwhile.
    const other = await sendHere(home, me, { text: 'meanwhile', files: [{ name: 'small.bin', size: 1000, seed: 1 }] });
    await until('the other one', async () => (await receipt(home, other, 'delivered')).valid);
    await go(page, 'activity');
    await shows(page, 'film.bin', /Paused/);
    assert.match(await activity(page, 'film.bin').innerText(), new RegExp(` ${Math.floor((safe / 8) * 100)}% is here\\. Your server keeps the rest until`));
    assert.equal(downloads().filter((r) => r.includes(id)).length, 0);
    await press(page, 'film.bin', 'Resume');
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid);
    assert.equal(downloads().filter((r) => r.includes(id)).length, 8 - safe);
});

test('something paused that its sender cancels goes away', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.down_rate = 1e6;
    const id = await sendHere(home, await ownId(home), { files: [{ name: 'film.bin', size: 6 * PIECE, seed: 3 }] });
    await go(page, 'activity');
    await shows(page, 'film.bin', /[1-9]\d?%/);
    await press(page, 'film.bin', 'Pause');
    await shows(page, 'film.bin', /Paused/);
    await home.pc.do('cancel', { transfer: id });
    await shows(page, 'film.bin', /Canceled/);
    await until('its files to go', async () => Object.keys(own(await kept(page))).length === 0);
});

test('a tap shows how far each file is, and later how it got there', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.rate = 1e6;
    let failed = 0;
    let letGo;
    const looked = new Promise((ok) => {
        letGo = ok;
    });
    h.line.onChunk = async (req, res) => {
        if (req.url.endsWith('/chunks/5')) await looked; // so it's still on its way
        if (failed > 0 || !req.url.endsWith('/chunks/1')) return false;
        failed++;
        req.resume();
        req.on('end', () => refuse(res, 500, 'internal'));
        return true;
    };
    const notes = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('the same line again\n'.repeat(200_000)) };
    await send(page, { files: [notes, random('film.bin', 5 * PIECE)] });
    await go(page, 'activity');
    const row = activity(page, 'notes.txt and 1 more');
    const opener = row.locator('.row-open');
    assert.equal(await opener.getAttribute('aria-expanded'), 'false');
    assert.equal(await row.locator('.details').isVisible(), false);
    await opener.click();
    await until('the first file to be done', async () => /notes\.txt\s+Done/.test(await row.locator('.parts').innerText()));
    await shows(page, 'notes.txt and 1 more', /\d [KM]B\/s/); // Safari may say early that all has left, and then there's no time to tell
    await h.shot(page, 'phone-details');
    await until('all but the last piece', async () => uploads().length >= 6);
    assert.match(await row.locator('.parts').innerText(), /film\.bin\s+[\d.]+ \w+ of 21 MB/);
    assert.match(await row.locator('.facts').innerText(), /Now\s+Moving[\s\S]*Sent\s+[\d.]+ MB of 25 MB/);
    h.line.rate = 0;
    letGo();
    await h.received(home.pc);
    await until('it to be delivered', async () => /Delivered/.test(await row.innerText()));
    assert.equal(await opener.getAttribute('aria-expanded'), 'true');
    const facts = await row.locator('.facts').innerText();
    assert.match(facts, /Size\s+25 MB/);
    assert.match(facts, /Route\s+Through your server/);
    assert.match(facts, /Compression saved\s+[34](\.\d)? MB/);
    assert.match(facts, /Sent again\s+\d parts?/);
    assert.match(facts, /Last problem\s+Something went wrong on the server/);
    assert.equal(await row.locator('.parts').isVisible(), false);
    // The same after a restart.
    await page.reload();
    await page.locator('.destination .online').waitFor();
    await go(page, 'activity');
    await opener.click();
    assert.match(await row.locator('.facts').innerText(), /Compression saved/);
});

test('what compression saved counts too when the answer about a piece got lost', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    let lost = 0;
    h.line.onChunk = async (req, res) => {
        if (lost > 0 || !req.url.endsWith('/chunks/0')) return false;
        lost++;
        await new Promise((ok, no) => {
            req.pipe(
                http
                    .request({ port: h.PORT + 1, method: 'PUT', path: req.url, headers: { ...req.headers, 'cf-connecting-ip': '10.1.2.3' } }, (taken) => {
                        taken.resume().on('end', ok);
                    })
                    .on('error', no),
            );
        });
        return refuse(res, 502, 'internal'); // a connection that breaks is tried again by the browser itself
    };
    await send(page, { files: [{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('the same line again\n'.repeat(200_000)) }] });
    await h.received(home.pc);
    await go(page, 'activity');
    await shows(page, 'notes.txt', /Delivered/);
    assert.equal(uploads().length, 1, 'the server had it already');
    await activity(page, 'notes.txt').locator('.row-open').click();
    assert.match(await activity(page, 'notes.txt').locator('.facts').innerText(), /Compression saved\s+[34](\.\d)? MB/);
});
