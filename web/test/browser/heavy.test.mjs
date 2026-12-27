import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as h from './harness.mjs';
import { ownId, until } from './receive.mjs';

const { kind } = h;
before(() => h.setup());
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { rate: 0, down_rate: 0, onChunk: null, onAny: null });
    assert.deepEqual(h.complaints, []);
    for (const c of h.browser.contexts()) await c.close();
});
const send = async (home, to, content, extra = {}) => (await home.pc.do('send', { device: to, content: JSON.stringify(content), ...extra })).transfer;
const valid = async (home, transfer) => (await home.pc.do('receipt', { transfer, result: 'delivered' })).valid;

/** The memory of the browser's own processes, in MB. */
function memory() {
    // Chromium's windows are private ones here, whose files its main process holds in memory.
    const counted = kind === 'webkit' ? /WebKit|MiniBrowser/i : /--type=renderer/;
    let sum = 0;
    for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
        try {
            if (counted.test(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')))
                sum += Number(fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/RssAnon:\s+(\d+)/)?.[1] ?? 0);
        } catch {
            /* it ended */
        }
    }
    return Math.round(sum / 1000);
}

test('300 MB, with a reload and a cut in the middle, in little memory', { timeout: 280_000 }, async (t) => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    const start = memory();
    let most = 0;
    let watching = true;
    t.after(() => {
        watching = false;
    });
    const watch = (async () => {
        while (watching) {
            most = Math.max(most, memory());
            await h.sleep(300);
        }
    })();
    h.line.down_rate = 30e6;
    const fetched = [];
    h.line.onAny = (req) => {
        if (req.method === 'GET' && /\/chunks\/\d+$/.test(req.url)) fetched.push(req.url);
        return false;
    };
    const at = Date.now();
    const sending = send(home, me, { files: [{ name: 'film.mp4', type: 'video/mp4', size: 300 * 1048576 }], contents: [{ seed: 4 }] });
    await h.pane(page, 'activity');
    await page.locator('#activityList .state', { hasText: /[3-9]\d%/ }).waitFor({ timeout: 100_000 });
    await page.reload();
    await page.locator('#sendView').waitFor();
    await h.pane(page, 'activity');
    await page.locator('#activityList .state', { hasText: /[5-9]\d%/ }).waitFor({ timeout: 100_000 });
    h.cut();
    await h.sleep(1500);
    h.restore();
    h.line.down_rate = 0;
    const id = await sending;
    await until('the receipt', () => valid(home, id), 150_000);
    watching = false;
    await watch;
    console.log(`300 MB: ${Date.now() - at} ms, ${start} MB before, at most ${most} MB, ${fetched.length} fetches of 75 chunks`);
    assert.ok(most - start < 320, `${start} MB before, at most ${most} MB`);
    assert.ok(fetched.length < 100, `${fetched.length} fetches`);
    const hashes = (await home.pc.do('hashes', { transfer: id }))[0];
    const own = await page.evaluate(async (transfer) => {
        const root = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('received')).getDirectoryHandle(transfer);
        const file = await (await root.getFileHandle('0')).getFile();
        const all = [];
        for (let from = 0; from < file.size; from += 4194304) {
            const hash = await crypto.subtle.digest('SHA-256', await file.slice(from, from + 4194304).arrayBuffer());
            all.push(Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join(''));
        }
        return all;
    }, id);
    assert.deepEqual(own, hashes);
});

test('the storage fills up while a file is written', { skip: kind !== 'chromium' }, async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    const cdp = await page.context().newCDPSession(page);
    // The browser believes there is room until it isn't.
    await page.addInitScript(() => {
        StorageManager.prototype.estimate = async () => ({ quota: 10e9, usage: 0 });
    });
    await page.reload();
    await page.locator('.destination .online').waitFor();
    await cdp.send('Storage.overrideQuotaForOrigin', { origin: h.ORIGIN, quotaSize: 20e6 });
    const id = await send(home, me, { text: 'too much', files: [{ name: 'big.bin', size: 40e6 }], contents: [{ seed: 1 }] });
    await h.pane(page, 'activity');
    await page.locator('#activityList .state', { hasText: 'No room' }).waitFor();
    await cdp.send('Storage.overrideQuotaForOrigin', { origin: h.ORIGIN });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await until('the receipt', () => valid(home, id));
    h.complaints.splice(0, h.complaints.length, ...h.complaints.filter((c) => !/storage/i.test(c)));
});

test('Relay: what arrived is reported, so the server frees its room while it goes on', async () => {
    const home = await h.household();
    h.plop('limits', home.username, '--keep', 'no', '--waiting', '40MB', '--largest', '500MB');
    const page = await h.joined(home);
    const me = await ownId(home);
    const reports = [];
    h.line.onAny = (req) => {
        if (req.url.endsWith('/received')) reports.push(req.url);
        return false;
    };
    // More than Relay holds at once: it only fits if this device reports what it has.
    const id = await send(home, me, { files: [{ name: 'big.bin', size: 120 * 1048576 }], contents: [{ seed: 9 }] });
    await until('the receipt', () => valid(home, id), 60_000);
    assert.ok(reports.length > 0);
    // To an offline device it can't be sent, and the draft stays.
    await home.pc.do('online', { online: 'no' });
    await page.locator('#composerHint', { hasText: "so this can't be sent yet" }).waitFor();
    await page.fill('#message', 'stays here');
    await page.click('#sendButton');
    await page.locator('#composerError', { hasText: 'is offline. Open Plop there first' }).waitFor();
    assert.equal(await page.inputValue('#message'), 'stays here');
});
