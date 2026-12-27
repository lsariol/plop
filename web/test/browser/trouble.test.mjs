// Receiving when something goes wrong: lost writes, damaged pieces, other tabs, full storage and a server that lies.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';
import { activity, change, damage, go, item, kept, own, ownId, receipt, records, send, until } from './receive.mjs';

before(() => h.setup());
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { down_rate: 0, onAny: null, quiet: false, requests: [] });
    for (const c of h.browser.contexts()) await c.close();
});

const PIECE = 4 * 1048576;
const clip = (count = 3, name = 'clip.bin') => [{ name, size: count * PIECE, seed: 7 }];
const oneTransfer = /^\/api\/v1\/transfers\/[^/?]+$/;
const chunkList = /\/chunks$/;
const isChunk = (req) => req.method === 'GET' && /\/chunks\/\d+$/.test(req.url);
/** Closes Plop, but keeps a page that can reach its storage. */
const close = async (page) => {
    await page.goto(`${h.ORIGIN}/health`);
    await h.sleep(300); // the worker lets go of its files
};
const reopen = async (page) => {
    await page.goto(`${h.ORIGIN}/app`);
    await page.locator('#sendView').waitFor();
};
const stateOf = async (home, transfer) => home.pc.do('transfer', { transfer });
/** The hash of each piece of the first file. */
const hashesHere = (page, id) =>
    page.evaluate(
        async ([name, size]) => {
            const folder = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('received')).getDirectoryHandle(name);
            const file = await (await folder.getFileHandle('0')).getFile();
            const all = [];
            for (let at = 0; at < file.size; at += size) {
                const hash = await crypto.subtle.digest('SHA-256', await file.slice(at, at + size).arrayBuffer());
                all.push(Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join(''));
            }
            return all;
        },
        [id, PIECE],
    );
const isWhole = async (home, page, id) => assert.deepEqual(await hashesHere(page, id), (await home.pc.do('hashes', { transfer: id }))[0]);
/** Has the first two chunks received, then closes Plop. */
async function halfReceived(home, page, count = 3) {
    const id = await send(home, await ownId(home), { files: clip(count) }, { until: '2' });
    await until('two chunks', async () => (await records(page, 'pieces')).length === 2);
    await until('the report', async () => h.line.requests.some((r) => r.endsWith(`/${id}/received`)));
    await h.sleep(300);
    await close(page);
    return id;
}

// ─── Lost writes ──────────────────────────────────────────────────────────

/** Has everything received and answered, but loses the last write, as a crash can. */
async function lostWrite(home, page) {
    await page.addInitScript(() => {
        if (sessionStorage.getItem('safe')) return;
        const { put, delete: remove } = IDBObjectStore.prototype;
        IDBObjectStore.prototype.put = function (value, ...key) {
            return put.call(this, this.name === 'received' && value.state === 'saved' ? { ...value, state: 'receiving', answered: false } : value, ...key);
        };
        IDBObjectStore.prototype.delete = function (key) {
            return this.name === 'pieces' ? this.count() : remove.call(this, key);
        };
    });
    await page.reload();
    await page.locator('#sendView').waitFor();
    const id = await send(home, await ownId(home), {
        text: 'nearly lost',
        files: [...clip(), { name: 'empty.txt', size: 0 }, { name: 'small.txt', size: 10 }],
    });
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid);
    await h.sleep(500);
    await close(page);
    await page.evaluate(() => sessionStorage.setItem('safe', 'yes'));
    const [record] = await records(page, 'received');
    assert.equal(record.state, 'receiving');
    assert.equal((await records(page, 'pieces')).length, 4);
    return id;
}

test('a last write that got lost: what was delivered is still here', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const id = await lostWrite(home, page);
    await reopen(page);
    await go(page, 'inbox');
    await item(page, 'nearly lost').waitFor();
    await isWhole(home, page, id);
    const [record] = await until('the record', async () => (await records(page, 'received')).filter((r) => r.state === 'saved' && r.answered));
    assert.equal(record.files.length, 3);
    assert.deepEqual(await records(page, 'pieces'), []);
});

test('a last write that got lost, and a file that is damaged: it says it did not arrive', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const id = await lostWrite(home, page);
    await damage(page, id, PIECE + 5);
    await reopen(page);
    await go(page, 'activity');
    await activity(page, "Didn't arrive").waitFor();
    await until('the files to go', async () => Object.keys(own(await kept(page))).length === 0);
    assert.equal(await page.locator('#inboxList .item').count(), 0);
});

test("the server's word that something was delivered is not enough", async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await lostWrite(home, page);
    h.line.onAny = h.changing([oneTransfer], (t) => {
        t.receipt = t.receipt.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
    });
    await reopen(page);
    await go(page, 'activity');
    await activity(page, "Didn't arrive").waitFor();
    assert.equal(await page.locator('#inboxList .item').count(), 0);
});

test('a last write that got lost, from a device that was removed since: it is not saved', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const other = await h.scanIn(home.pc, 'Laptop');
    await lostWrite({ pc: other }, page);
    await home.pc.do('revoke', { device: other.id });
    await reopen(page);
    await go(page, 'activity');
    await activity(page, "doesn't trust").waitFor();
    assert.equal(await page.locator('#inboxList .item').count(), 0);
});

test('records are written so that a power cut keeps them', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.addInitScript(() => {
        window.__written = [];
        const { transaction } = IDBDatabase.prototype;
        IDBDatabase.prototype.transaction = function (stores, mode, options) {
            if (mode === 'readwrite') window.__written.push([[stores].flat().join(), options?.durability]);
            return transaction.call(this, stores, mode, options);
        };
    });
    const { link } = await home.pc.do('invite');
    await page.goto(h.ORIGIN + link);
    await page.locator('#iphoneHere').click();
    await page.locator('.destination').first().waitFor();
    await send(home, await ownId(home), { files: clip() });
    await page.locator('#inboxTab .count').waitFor();
    const written = (await page.evaluate(() => window.__written)).filter(([stores]) => /received|pieces/.test(stores));
    assert.ok(written.length >= 4);
    assert.deepEqual(
        written.filter(([, durability]) => durability !== 'strict'),
        [],
    );
});

// ─── Other tabs ───────────────────────────────────────────────────────────

test('a tab that is displaced while it receives stops, and can receive again', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    h.line.down_rate = 1e6;
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push(await send(home, me, { files: clip(2, `clip ${i}.bin`) }));
    await until('all four', async () => new Set(h.line.requests.filter((r) => /GET .*\/chunks\/\d+$/.test(r)).map((r) => r.split('/')[4])).size === 4);
    const second = await page.context().newPage();
    h.watch(second);
    await second.goto(`${h.ORIGIN}/app`);
    await second.locator('#sendView').waitFor();
    await h.sleep(1500);
    h.line.requests.length = 0;
    await h.sleep(4000);
    const lists = h.line.requests.filter((r) => /GET .*\/chunks$/.test(r)).length;
    assert.ok(lists <= 12, `${lists} requests in 4 s`);
    h.line.down_rate = 0;
    for (const id of ids) await until('each to arrive', async () => (await receipt(home, id, 'delivered')).valid);
    // The first tab takes over again, with every place for a transfer free.
    await second.close();
    await page.bringToFront();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    for (let i = 0; i < 4; i++) {
        const id = await send(home, me, { text: `again ${i}`, files: clip(1, 'more.bin') });
        await until('more to arrive', async () => (await receipt(home, id, 'delivered')).valid);
    }
});

// ─── Damage on the way, and what is said ──────────────────────────────────

/** Damages chunks on their way, as many times as `times` says. */
const damaging = (n, times) => async (req, res) => {
    if (!isChunk(req) || !req.url.endsWith(`/chunks/${n}`) || times.length === times.most) return false;
    times.push(Date.now());
    const answer = await h.upstream(req);
    const body = Buffer.from(await answer.arrayBuffer());
    body[100] ^= 1;
    res.writeHead(answer.status, { 'Content-Type': 'application/octet-stream', 'Content-Digest': answer.headers.get('content-digest') }).end(body);
    return true;
};

test('a chunk damaged on the way is asked for again', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const times = Object.assign([], { most: 1 });
    h.line.onAny = damaging(1, times);
    const id = await send(home, await ownId(home), { files: clip() });
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid);
    assert.equal(times.length, 1);
    await isWhole(home, page, id);
});

test('a chunk that is always damaged is asked for less and less often, and does not hold up the rest', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const times = [];
    h.line.onAny = damaging(1, times);
    const id = await send(home, await ownId(home), { files: clip(12) });
    await go(page, 'activity');
    await activity(page, 'Waiting').waitFor();
    assert.doesNotMatch(await activity(page, 'Waiting').innerText(), /No connection/);
    await h.sleep(15_500);
    const pauses = times.slice(1).map((t, i) => t - times[i]);
    assert.ok(times.length >= 3 && times.length <= 5, `${times.length} fetches, ${pauses}`);
    for (let i = 1; i < pauses.length; i++) assert.ok(pauses[i] > pauses[i - 1], `${pauses}`);
    assert.ok(pauses.at(-1) > 3000, `${pauses}`);
    assert.equal((await records(page, 'pieces')).length, 11);
    h.line.onAny = null;
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid);
});

test('"No connection" is said only without one', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.onAny = (req, res) => {
        if (!/\/transfers\/[^/]+\/chunks$/.test(req.url) && !(req.method === 'PUT' && req.url.includes('/chunks/'))) return false;
        res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'internal', message: 'No.' } }));
        return true;
    };
    await send(home, await ownId(home), { files: clip() });
    await go(page, 'activity');
    await activity(page, 'Waiting').waitFor();
    assert.doesNotMatch(await activity(page, 'Waiting').innerText(), /No connection/);
    await go(page, 'send');
    await page.setInputFiles('#fileInput', { name: 'mine.bin', mimeType: '', buffer: Buffer.alloc(1000) });
    await page.click('#sendButton');
    await go(page, 'activity');
    await activity(page, 'mine.bin').locator('text=Waiting').waitFor();
    assert.doesNotMatch(await activity(page, 'mine.bin').innerText(), /No connection/);
    h.cut();
    await until(
        'it to say so',
        async () => /No connection/.test(await activity(page, 'mine.bin').innerText()) && /No connection/.test(await activity(page, 'clip.bin').innerText()),
    );
});

// ─── Full storage ─────────────────────────────────────────────────────────

/** Puts code in front of a script of the app. */
const patching = (path, code) => async (req, res) => {
    if (!req.url.endsWith(path)) return false;
    const answer = await h.upstream(req);
    const headers = Object.fromEntries([...answer.headers].filter(([name]) => !['content-length', 'content-encoding', 'etag'].includes(name)));
    res.writeHead(answer.status, headers).end(`${code}\n${await answer.text()}`);
    return true;
};
const saysItReceives = (page, id) =>
    page.evaluate(
        async (me) =>
            (await (await fetch('/api/v1/devices', { headers: { 'Plop-Client': 'web/0.6.0' } })).json()).devices.find((d) => d.id === me).capabilities.receive,
        id,
    );
const WORKER = '/js/engine/files-worker.js';

test('storage that is full at the start: it can receive, says there is no room, and goes on once there is', async () => {
    const home = await h.household();
    let full = true;
    const patch = patching(
        WORKER,
        `{
        const { write } = FileSystemSyncAccessHandle.prototype;
        FileSystemSyncAccessHandle.prototype.write = function (...args) {
            const ask = new XMLHttpRequest();
            ask.open('GET', '/api/is-it-full', false);
            ask.send();
            if (ask.responseText === 'yes') throw new DOMException('No.', 'QuotaExceededError');
            return write.apply(this, args);
        };
    }`,
    );
    h.line.onAny = async (req, res) => {
        if (req.url !== '/api/is-it-full') return patch(req, res);
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(full ? 'yes' : 'no');
        return true;
    };
    const page = await h.joined(home);
    const me = await ownId(home);
    assert.equal(await saysItReceives(page, me), true);
    const id = await send(home, me, { files: clip(1) });
    await go(page, 'activity');
    await activity(page, 'No room').waitFor();
    assert.doesNotMatch(await activity(page, 'clip.bin').innerText(), /No connection/);
    await go(page, 'inbox');
    assert.equal(await page.locator('#inboxWhy').isVisible(), false);
    full = false;
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid);
});

test('a browser that takes long to answer is not one that cannot receive', async () => {
    const home = await h.household();
    h.line.onAny = patching(
        WORKER,
        `{
        const { getDirectory } = StorageManager.prototype;
        const ready = new Promise((resolve) => { setTimeout(resolve, 7000); });
        StorageManager.prototype.getDirectory = async function () { await ready; return getDirectory.call(this); };
    }`,
    );
    const page = await h.joined(home);
    const me = await ownId(home);
    assert.equal(await saysItReceives(page, me), true);
    const id = await send(home, me, { files: clip(1) });
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid);
    assert.equal(await page.locator('#inboxWhy').isVisible(), false);
});

// ─── What keeps damage and lies out ───────────────────────────────────────

test('pieces that changed while Plop was closed are fetched again', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const id = await halfReceived(home, page);
    await damage(page, id, 5);
    await reopen(page);
    await home.pc.do('finish', { transfer: id });
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid);
    await isWhole(home, page, id);
});

test('pieces that were lost here and on the server end it, instead of waiting for them forever', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const id = await halfReceived(home, page);
    await damage(page, id, 5);
    h.line.onAny = h.changing([chunkList], (list) => {
        list.stored = [];
    });
    await reopen(page);
    await until('it to fail', async () => (await stateOf(home, id)).reason === 'chunks_lost');
    assert.ok((await receipt(home, id, 'failed')).valid);
    await go(page, 'activity');
    await activity(page, 'Part of it was lost on the way').waitFor();
});

test('another manifest under the same ID is refused', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const id = await halfReceived(home, page);
    await change(page, 'received', id, { manifestHash: Buffer.alloc(32, 1).toString('base64') });
    await reopen(page);
    await home.pc.do('finish', { transfer: id }).catch(() => {});
    await go(page, 'activity');
    await activity(page, 'It arrived damaged').waitFor();
    assert.equal(await page.locator('#inboxList .item').count(), 0);
});

test('a sender that was removed at the very last moment: nothing is saved', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const other = await h.scanIn(home.pc, 'Laptop');
    let answer; // what the server says about the transfer before the removal, which a lying one could repeat
    let asked;
    let replaying = false;
    let release;
    const removed = new Promise((ok) => {
        release = ok;
    });
    let held = false;
    h.line.onAny = async (req, res) => {
        if (/\/devices(\/|$)/.test(req.url)) return false;
        if (req.method === 'GET' && oneTransfer.test(req.url)) {
            asked = req;
            if (!replaying) return false;
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(answer);
            return true;
        }
        if (isChunk(req) && !held) {
            held = true;
            const chunk = await h.upstream(req);
            const body = Buffer.from(await chunk.arrayBuffer());
            await removed;
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Digest': chunk.headers.get('content-digest') }).end(body);
            return true;
        }
        if (replaying && /\/transfers\//.test(req.url)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(req.method === 'GET' ? JSON.stringify({ stored: [[0, 0]], received: [] }) : '{}');
            return true;
        }
        return false;
    };
    await send({ pc: other }, await ownId(home), { text: 'too late', files: clip(1) });
    await until('the chunk to be on its way', async () => held);
    answer = await (await h.upstream(asked)).text();
    assert.equal(JSON.parse(answer).state, 'ready');
    h.line.quiet = true;
    h.hangUp();
    replaying = true;
    await home.pc.do('revoke', { device: other.id });
    release();
    await go(page, 'activity');
    await until('its end', async () => /Received|doesn't trust/.test(await page.locator('#activityList').innerText()));
    h.line.quiet = false;
    assert.match(await activity(page, 'clip.bin').innerText(), /doesn't trust/);
    assert.equal(await page.locator('#inboxList .item').count(), 0);
});

test('what was deleted does not come back when the server offers it again', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    let answer;
    h.line.onAny = async (req, res) => {
        if (req.method !== 'GET' || !oneTransfer.test(req.url)) return false;
        const now = await (await h.upstream(req)).json();
        if (now.state === 'ready') answer = now;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(now));
        return true;
    };
    await send(home, await ownId(home), { text: 'only once' });
    await go(page, 'inbox');
    await item(page, 'only once')
        .getByRole('button', { name: /^Delete/ })
        .click();
    await page.click('#askYes');
    await item(page, 'only once').waitFor({ state: 'detached' });
    let offered = 0;
    h.line.onAny = h.changing([oneTransfer, chunkList, /\/transfers\?role=destination/], (body) => {
        if (body.transfers) {
            body.transfers = [answer];
            offered++;
        } else if (body.id) Object.assign(body, answer);
    });
    await page.reload();
    await until('the offer', async () => offered > 0);
    await h.sleep(2000);
    assert.equal(await page.locator('#inboxList .item').count(), 0);
    assert.deepEqual(
        (await records(page, 'received')).map((r) => r.gone),
        [true],
    );
});

test('pieces are safely in a file before they are recorded', async () => {
    const home = await h.household();
    const page = await h.phone();
    h.line.onAny = patching(
        WORKER,
        `{
        const { write, flush } = FileSystemSyncAccessHandle.prototype;
        const log = [];
        const tell = (what) => { log.push([what, performance.timeOrigin + performance.now()]); };
        FileSystemSyncAccessHandle.prototype.write = function (data, options) { tell(options.at); return write.call(this, data, options); };
        FileSystemSyncAccessHandle.prototype.flush = function () { flush.call(this); tell('flush'); };
        new BroadcastChannel('test-log').onmessage = ({ target }) => target.postMessage(log);
    }`,
    );
    await page.addInitScript(() => {
        window.__recorded = [];
        const { put } = IDBObjectStore.prototype;
        IDBObjectStore.prototype.put = function (value, ...key) {
            if (this.name === 'pieces') window.__recorded.push([key[0][1], performance.timeOrigin + performance.now()]);
            return put.call(this, value, ...key);
        };
    });
    const { link } = await home.pc.do('invite');
    await page.goto(h.ORIGIN + link);
    await page.locator('#iphoneHere').click();
    await page.locator('.destination').first().waitFor();
    h.line.down_rate = 3e6;
    const id = await send(home, await ownId(home), { files: clip(8) });
    await until('the receipt', async () => (await receipt(home, id, 'delivered')).valid, 60_000);
    const log = await page.evaluate(
        () =>
            new Promise((ok) => {
                const channel = new BroadcastChannel('test-log');
                channel.onmessage = ({ data }) => ok(data);
                channel.postMessage('all of it');
                setTimeout(ok, 3000, []);
            }),
    );
    assert.ok(log.length > 0, 'the worker told nothing');
    const recorded = await page.evaluate(() => window.__recorded);
    assert.equal(recorded.length, 8);
    for (const [chunk, at] of recorded) {
        const [, written] = log.find(([what]) => what === chunk * PIECE);
        assert.ok(
            log.some(([what, when]) => what === 'flush' && when >= written && when <= at),
            `chunk ${chunk} was recorded before it was safe`,
        );
    }
});
