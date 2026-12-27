// Moving what a phone received to a PC. Nothing may be deleted here before the PC has proved that it has it.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';
import { change, go, item, kept, own, ownId, records, send, until } from './receive.mjs';

before(() => h.setup());
after(h.teardown);
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { onAny: null, onChunk: null, rate: 0 });
    for (const c of h.browser.contexts()) await c.close();
});

const received = async (home) => (await home.pc.do('received')).received ?? [];
const texts = async (home) => (await received(home)).map((r) => r.text).sort();
const here = async (page) => (await records(page, 'received')).filter((r) => r.state === 'saved' && !r.gone);
const files = async (page) => Object.keys(own(await kept(page))).length;
const isEmpty = (page) => until('nothing left here', async () => (await here(page)).length === 0);

/** A phone with these in its Inbox. */
async function phoneWith(contents, options) {
    const home = await h.household();
    const page = await h.joined(home, options);
    const id =
        (await ownId(home, options?.desktop ? 'Chrom' : 'iPhone').catch(() => null)) ??
        (await home.pc.do('devices')).find((d) => d.state === 'trusted' && d.name !== 'Desk PC').id;
    for (const content of contents) await send(home, id, content);
    await until('all are here', async () => (await here(page)).length === contents.length);
    await go(page, 'inbox');
    return { home, page, id };
}
const FILE = (name = 'a.bin', size = 100_000, seed = 3) => ({ name, size, seed, type: 'application/x-thing' });
const few = (n, more = {}) => Array.from({ length: n }, (_, i) => ({ text: `thing ${i}`, ...more }));

async function moveAll(page) {
    await page.click('#inboxSelect');
    await page.click('#selectionAll');
    await page.click('#selectionMove');
    await page.click('#moveYes');
    await page.locator('#moveDialog').waitFor({ state: 'hidden' });
}
const state = (page, words) => page.locator('#moving', { hasText: words }).waitFor();
async function reopen(page) {
    await page.reload();
    await page.locator('#sendView').waitFor();
    await go(page, 'inbox');
}
async function open(context) {
    const page = await context.newPage();
    h.watch(page);
    await page.goto(`${h.ORIGIN}/app`);
    await page.locator('#sendView').waitFor();
    await go(page, 'inbox');
    return page;
}

test('what was chosen goes to the PC whole, and is deleted here once it has it', async () => {
    const { home, page, id } = await phoneWith([
        { text: 'two files and a text', tags: ['work', 'later'], files: [FILE('a.bin', 6_000_000), FILE('photo.jpg', 5000, 9)] },
        { text: 'only words' },
        { text: 'stays' },
    ]);
    await page.click('#inboxSelect');
    for (const words of ['two files', 'only words']) await item(page, words).locator('.pick').click();
    await h.shot(page, 'phone-move-select');
    await page.click('#selectionMove');
    assert.equal(await page.locator('#movePlaces input').isChecked(), true);
    await h.shot(page, 'move-dialog', false);
    await page.click('#moveYes');
    await until('two arrived', async () => (await received(home)).length === 2);
    await until('two are gone', async () => (await here(page)).length === 1);
    await state(page, '2 things moved to Desk PC.');
    await item(page, 'stays').waitFor();
    assert.equal(await files(page), 0);
    const got = (await received(home)).find((r) => r.text.startsWith('two'));
    assert.deepEqual(got.tags, ['work', 'later']);
    assert.deepEqual(
        got.files.map((f) => [f.name, f.size, f.type]),
        [
            ['a.bin', 6_000_000, 'application/x-thing'],
            ['photo.jpg', 5000, 'application/x-thing'],
        ],
    );
    const [sent] = await records(page, 'sends');
    assert.equal(sent.state, 'delivered');
    // They never come back, though the PC sends the phone other things.
    await send(home, id, { text: 'another' });
    await item(page, 'another').waitFor();
    assert.equal((await here(page)).length, 2);
    await page.click('#movingClose');
    await page.locator('#moving').waitFor({ state: 'hidden' });
});

test('all of it goes a few at a time, and each only once', async () => {
    const { home, page } = await phoneWith(few(14));
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('ten wait', async () => (await records(page, 'sends')).filter((s) => s.state === 'ready').length === 10);
    await h.sleep(1500);
    assert.equal((await records(page, 'sends')).length, 10, 'the rest waits here');
    assert.equal((await here(page)).length, 14, 'nothing is deleted before it was confirmed');
    await state(page, 'Waiting for Desk PC to confirm');
    await h.shot(page, 'phone-moving');
    await home.pc.do('mode', { mode: '' });
    await isEmpty(page);
    assert.deepEqual(
        await texts(home),
        few(14)
            .map((c) => c.text)
            .sort(),
    );
});

test('closed halfway through an upload: it goes on when Plop is opened, and arrives once', async () => {
    const { home, page } = await phoneWith([{ text: 'big', files: [FILE('big.bin', 20_000_000)] }, { text: 'small' }]);
    h.line.rate = 1_500_000;
    await moveAll(page);
    await until('part of it is there', async () => h.line.chunkPuts >= 2);
    const context = page.context();
    await page.close();
    h.line.rate = 0;
    const next = await open(context);
    await isEmpty(next);
    assert.deepEqual(await texts(home), ['big', 'small']);
    assert.equal(await files(next), 0);
});

test('closed while it waits for the PC: still here, and deleted only once it was confirmed', async () => {
    const { home, page } = await phoneWith([{ text: 'waits', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('sent', async () => (await records(page, 'sends'))[0]?.state === 'ready');
    const context = page.context();
    await page.close();
    const next = await open(context);
    await item(next, 'waits').waitFor();
    await h.sleep(1000);
    assert.equal(await files(next), 1);
    await home.pc.do('mode', { mode: '' });
    await isEmpty(next);
    assert.deepEqual(await texts(home), ['waits']);
});

test("closed before it knew that all was sent: the PC's receipt settles it, and nothing is sent twice", async () => {
    const { home, page } = await phoneWith([{ text: 'once', files: [FILE()] }]);
    const context = page.context();
    const closed = closeAtComplete(page);
    await moveAll(page).catch(() => {});
    await closed;
    await until('the PC has it', async () => (await received(home)).length === 1);
    // Looking up the files may take so long that the server's answer about the first transfer comes in between.
    await slowly(context);
    const next = await open(context);
    await isEmpty(next);
    await h.sleep(1500);
    assert.deepEqual(await texts(home), ['once']);
});

/** Closes the page once the server has a transfer whole, but before the page hears of it. Resolves when it's closed. */
function closeAtComplete(page) {
    return new Promise((closed) => {
        h.line.onAny = async (req) => {
            if (!req.url.endsWith('/complete')) return false;
            h.line.onAny = null;
            const parts = [];
            for await (const part of req) parts.push(part);
            await fetch(`http://127.0.0.1:${h.PORT + 1}${req.url}`, {
                method: 'POST',
                body: Buffer.concat(parts),
                headers: { cookie: req.headers.cookie, 'plop-client': req.headers['plop-client'], 'content-type': 'application/json' },
            });
            await page.close();
            req.socket.destroy();
            closed();
            return true;
        };
    });
}
/** Has a browser take a while to look up files. */
const slowFiles = (ms) => {
    const { getDirectoryHandle } = FileSystemDirectoryHandle.prototype;
    FileSystemDirectoryHandle.prototype.getDirectoryHandle = async function slowly(...args) {
        await new Promise((ok) => {
            setTimeout(ok, ms);
        });
        return getDirectoryHandle.apply(this, args);
    };
};
const slowly = (context) => context.addInitScript(slowFiles, 800);
const canceled = () => h.line.requests.filter((r) => r.endsWith('/cancel'));

test('closed with one of several at the PC already and another halfway: each arrives once', async () => {
    const { home, page } = await phoneWith([{ text: 'small' }, { text: 'big', files: [FILE('big.bin', 20_000_000)] }]);
    const context = page.context();
    h.line.rate = 1_500_000;
    const closed = closeAtComplete(page);
    await moveAll(page).catch(() => {});
    await closed;
    h.line.rate = 0;
    await until('the PC has the small one', async () => (await received(home)).length === 1);
    // While the big one's files are looked up, the server's answer about the small one comes in.
    await slowly(context);
    const next = await open(context);
    await isEmpty(next);
    await h.sleep(1500);
    assert.deepEqual(await texts(home), ['big', 'small']);
});

test('closed right after all of it was sent: it goes on waiting for the PC, and is neither canceled nor sent again', async () => {
    const { home, page } = await phoneWith([{ text: 'once', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    const context = page.context();
    const closed = closeAtComplete(page);
    await moveAll(page).catch(() => {});
    await closed;
    const [puts, cancels] = [h.line.chunkPuts, canceled().length];
    const next = await open(context);
    await item(next, "hasn't confirmed it yet").waitFor();
    assert.deepEqual([h.line.chunkPuts, canceled().length], [puts, cancels]);
    await home.pc.do('mode', { mode: '' });
    await isEmpty(next);
    assert.deepEqual(await texts(home), ['once']);
});

test('opened again just as the PC finishes: it arrives once', async () => {
    const { home, page } = await phoneWith([{ text: 'once', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'slow' });
    const context = page.context();
    const closed = closeAtComplete(page);
    await moveAll(page).catch(() => {});
    await closed;
    await h.sleep(600); // by now the PC has all of it, and is about to say so
    const next = await open(context);
    await h.sleep(500);
    await home.pc.do('mode', { mode: '' });
    await isEmpty(next);
    await h.sleep(1500);
    assert.deepEqual(await texts(home), ['once']);
});

test('closed right after all of it was sent, then stopped: it is canceled', async () => {
    const { home, page } = await phoneWith([{ text: 'stays', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    const context = page.context();
    const closed = closeAtComplete(page);
    await moveAll(page).catch(() => {});
    await closed;
    // It can't ask yet whether all of it was sent.
    h.line.onAny = async (req, res) => {
        if (!/transfers\/[^/?]+(\/cancel)?$/.test(req.url)) return false;
        res.writeHead(503).end();
        return true;
    };
    await slowly(context); // or else it's sent again before it can be stopped
    const next = await open(context);
    await next.click('#movingStop');
    await next.locator('#moving').waitFor({ state: 'hidden' });
    h.line.onAny = null;
    await next.reload();
    await until('told', async () => (await records(next, 'values')).every((v) => !v?.transfer));
    await home.pc.do('mode', { mode: '' });
    await h.sleep(1000);
    assert.deepEqual(await texts(home), []);
    assert.equal((await here(next)).length, 1);
});

test('stopped just as it turns out that all of it was sent: it is canceled', async () => {
    const { home, page } = await phoneWith([{ text: 'stays', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    const context = page.context();
    const closed = closeAtComplete(page);
    await moveAll(page).catch(() => {});
    await closed;
    // Remembering what to cancel takes the browser a second, and the server's answer comes during it.
    await context.addInitScript(() => {
        const complete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
        Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
            ...complete,
            set(act) {
                complete.set.call(this, this.mode === 'readwrite' && this.objectStoreNames.contains('values') ? () => setTimeout(act, 1000) : act);
            },
        });
    });
    await slowly(context); // or else it's sent again before it can be stopped
    let asked, stopped;
    const isAsked = new Promise((ok) => {
        asked = ok;
    });
    const isStopped = new Promise((ok) => {
        stopped = ok;
    });
    h.line.onAny = async (req) => {
        if (req.method === 'GET' && /\/transfers\/[^/?]+$/.test(req.url)) {
            asked();
            await isStopped;
        }
        return false;
    };
    const cancels = canceled().length;
    const next = await open(context);
    await isAsked;
    await next.click('#movingStop');
    await h.sleep(300);
    stopped();
    await until('canceled', () => canceled().length === cancels + 1);
    await home.pc.do('mode', { mode: '' });
    await h.sleep(1500);
    assert.deepEqual(await texts(home), []);
    assert.equal((await here(next)).length, 1);
});

test('a copy of a send that was read before it changed does not replace it', async () => {
    const { home, page } = await phoneWith([{ text: 'once', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    const context = page.context();
    const closed = closeAtComplete(page);
    await moveAll(page).catch(() => {});
    await closed;
    const puts = h.line.chunkPuts;
    // What the browser reads comes back late, as it was when it was read.
    await context.addInitScript(() => {
        const complete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
        Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
            ...complete,
            set(act) {
                complete.set.call(this, this.mode === 'readonly' && this.objectStoreNames.contains('sends') ? () => setTimeout(act, 1000) : act);
            },
        });
    });
    h.line.onAny = async (req) => {
        if (/\/transfers\/[^/?]+$/.test(req.url)) await h.sleep(300);
        return false;
    };
    const next = await open(context);
    await item(next, "hasn't confirmed it yet").waitFor();
    await h.sleep(2000);
    assert.equal(h.line.chunkPuts, puts);
    await home.pc.do('mode', { mode: '' });
    await isEmpty(next);
    assert.deepEqual(await texts(home), ['once']);
});

test('removed in the middle of a move, with its Inbox kept: added again, it does not go on moving', async () => {
    const { home, page, id } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('sent', async () => (await records(page, 'sends'))[0]?.state === 'ready');
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await page.locator('#keptText', { hasText: '1 thing' }).waitFor();
    await home.pc.do('mode', { mode: '' });
    await h.joinByPassword(home, page);
    await go(page, 'inbox');
    await item(page, 'mine').waitFor();
    await h.sleep(1000);
    assert.equal(await page.locator('#moving').isVisible(), false);
    assert.equal((await here(page))[0].move, undefined);
    assert.deepEqual(await texts(home), []);
});

const unknown = (req, res) => {
    if (!/^\/api\/v1\/transfers\/[^/?]+(\/cancel)?$/.test(req.url)) return false;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'There is no such transfer.' } }));
    return true;
};
const UNSURE = "Whether Desk PC has it couldn't be checked. Look there before you try again.";

test('the server forgot what became of it: Plop says that it does not know', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('sent', async () => (await records(page, 'sends'))[0]?.state === 'ready');
    h.line.onAny = unknown;
    await reopen(page);
    await item(page, UNSURE).waitFor();
    assert.equal(await files(page), 1);
    await go(page, 'activity');
    await page.locator('#activityList li', { hasText: 'Not confirmed' }).waitFor();
});

test('closed for so long that the server forgot what became of it: it is not sent again by itself', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
    const context = page.context();
    const closed = closeAtComplete(page);
    await moveAll(page).catch(() => {});
    await closed;
    await until('the PC has it', async () => (await received(home)).length === 1);
    const beside = await context.newPage();
    await beside.goto(`${h.ORIGIN}/health`);
    const [{ key, at }] = await records(beside, 'sends');
    await change(beside, 'sends', key, { at: at - 8 * 24 * 3600_000 });
    h.line.onAny = unknown;
    const next = await open(context);
    await item(next, UNSURE).waitFor();
    assert.deepEqual(await texts(home), ['mine']);
});

test('canceled without a connection, though the PC had it already: it counts as moved', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('sent', async () => (await records(page, 'sends'))[0]?.state === 'ready');
    h.cut();
    await home.pc.do('mode', { mode: '' });
    await until('the PC has it', async () => (await received(home)).length === 1);
    await go(page, 'activity');
    await page.locator('#activityList').getByRole('button', { name: 'Cancel' }).click();
    await go(page, 'inbox');
    await item(page, 'You canceled it').waitFor();
    h.restore();
    await isEmpty(page);
    await state(page, '1 thing moved to Desk PC.');
    assert.equal(await files(page), 0);
    assert.deepEqual(await texts(home), ['mine']);
});

test('stopped and moved again without a connection, though the PC had it already: it arrives once', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('sent', async () => (await records(page, 'sends'))[0]?.state === 'ready');
    h.cut();
    await home.pc.do('mode', { mode: '' });
    await until('the PC has it', async () => (await received(home)).length === 1);
    await page.click('#movingStop');
    await page.locator('#moving').waitFor({ state: 'hidden' });
    await page.evaluate(slowFiles, 3000); // so the server's answer comes before it's sent
    await moveAll(page);
    h.restore();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await isEmpty(page);
    await h.sleep(1000);
    assert.deepEqual(await texts(home), ['mine']);
});

test('stopped, though the PC had it already: it stays here and says so, and is sent again if it is moved again', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('sent', async () => (await records(page, 'sends'))[0]?.state === 'ready');
    h.cut();
    await home.pc.do('mode', { mode: '' });
    await until('the PC has it', async () => (await received(home)).length === 1);
    await page.click('#movingStop');
    await page.locator('#moving').waitFor({ state: 'hidden' });
    h.restore();
    await item(page, 'Desk PC got this already.').waitFor({ timeout: 60_000 });
    assert.equal(await files(page), 1);
    // It may have been deleted on the PC by now, so only a new receipt proves that it's there.
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await item(page, "hasn't confirmed it yet").waitFor();
    assert.equal(await files(page), 1);
    await home.pc.do('mode', { mode: '' });
    await isEmpty(page);
    assert.deepEqual(await texts(home), ['mine', 'mine']);
});

for (const [what, receiptOf] of [
    ['a forged receipt', () => Buffer.alloc(64, 7).toString('base64url')],
    ['a receipt that is garbage', () => 'none=of/this+is it'],
    ['no receipt', () => undefined],
]) {
    test(`${what} deletes nothing`, async () => {
        const { home, page } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
        await home.pc.do('mode', { mode: 'hold' });
        h.line.onAny = h.changing([/^\/api\/v1\/transfers\/[^/?]+$/], (body) => {
            Object.assign(body, { state: 'delivered', result: 'delivered', receipt: receiptOf() });
        });
        await moveAll(page);
        await until('sent', async () => ['ready', 'delivered'].includes((await records(page, 'sends'))[0]?.state));
        await reopen(page);
        await state(page, "couldn't be checked");
        await h.sleep(500);
        assert.equal((await here(page)).length, 1);
        assert.equal(await files(page), 1);
        await reopen(page);
        await state(page, "couldn't be checked");
        assert.equal(await files(page), 1);
    });
}

test('turned down, failed or canceled: it stays, says why, and can be tried again', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'decline' });
    await moveAll(page);
    await state(page, "1 thing couldn't be moved to Desk PC. It's still here.");
    await item(page, "didn't take it").waitFor();
    await h.shot(page, 'phone-not-moved');
    await home.pc.do('mode', { mode: 'damaged' });
    const again = async () => {
        await page.click('#movingRetry');
        await page.click('#moveYes');
    };
    await again();
    await item(page, 'arrived damaged').waitFor();
    await home.pc.do('mode', { mode: 'hold' });
    await again();
    await item(page, "hasn't confirmed it yet").waitFor();
    await go(page, 'activity');
    await page.locator('#activityList').getByRole('button', { name: 'Cancel' }).click();
    await go(page, 'inbox');
    await item(page, 'You canceled it').waitFor();
    assert.equal(await files(page), 1);
    await home.pc.do('mode', { mode: '' });
    await again();
    await isEmpty(page);
    assert.deepEqual(await texts(home), ['mine']);
});

test('stopping leaves everything here, and what was on the way is canceled', async () => {
    const { home, page } = await phoneWith([{ text: 'one' }, { text: 'two', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('both are sent', async () => (await records(page, 'sends')).filter((s) => s.state === 'ready').length === 2);
    await page.click('#movingStop');
    await page.locator('#moving').waitFor({ state: 'hidden' });
    await until('canceled', async () => (await records(page, 'sends')).every((s) => s.state === 'canceled'));
    await home.pc.do('mode', { mode: '' });
    await h.sleep(1500);
    assert.deepEqual(await texts(home), []);
    assert.equal((await here(page)).length, 2);
});

test('a lost connection holds it up, and loses nothing', async () => {
    const { home, page } = await phoneWith([{ text: 'one', files: [FILE('a.bin', 12_000_000)] }, { text: 'two' }]);
    h.line.rate = 3_000_000;
    await moveAll(page);
    await until('it began', async () => h.line.chunkPuts >= 1);
    h.cut();
    await state(page, 'No connection. It goes on by itself.');
    assert.ok((await here(page)).some((r) => r.text === 'one'));
    h.line.rate = 0;
    h.restore();
    await isEmpty(page);
    assert.deepEqual(await texts(home), ['one', 'two']);
});

test('two tabs: one moves, the other takes over what it left, and nothing goes twice', async () => {
    const { home, page } = await phoneWith([{ text: 'big', files: [FILE('big.bin', 16_000_000)] }, ...few(3)]);
    h.line.rate = 1_500_000;
    await moveAll(page);
    await until('it began', async () => h.line.chunkPuts >= 1);
    const other = await open(page.context());
    await h.sleep(2500);
    await page.close();
    h.line.rate = 0;
    await isEmpty(other);
    assert.deepEqual(await texts(home), ['big', 'thing 0', 'thing 1', 'thing 2']);
    await other.locator('#inboxEmpty').waitFor();
});

test("two tabs: one that lost the server's attention still finishes, and the other shows it", async () => {
    const { home, page } = await phoneWith(few(3));
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('sent', async () => (await records(page, 'sends')).filter((s) => s.state === 'ready').length === 3);
    const other = await open(page.context());
    await other.locator('#moving').waitFor();
    await home.pc.do('mode', { mode: '' });
    await other.locator('#inboxEmpty').waitFor({ timeout: 60_000 });
    assert.deepEqual(
        await texts(home),
        few(3).map((c) => c.text),
    );
});

test('a PC that is offline: things wait on the server where the account allows that, and else here', async () => {
    const { home, page } = await phoneWith(few(2));
    await home.pc.do('online', { online: 'no' });
    await page.click('#inboxSelect');
    await page.click('#selectionAll');
    await page.click('#selectionMove');
    await page.locator('#moveNote', { hasText: "Your server keeps what's moved until it's back, for up to" }).waitFor();
    assert.equal(await page.locator('#moveYes').isEnabled(), true);
    await page.locator('#moveDialog [value=no]').click();
    h.plop('limits', home.username, '--keep', 'no');
    await reopen(page);
    await page.click('#inboxSelect');
    await page.click('#selectionAll');
    await page.click('#selectionMove');
    await page.locator('#moveNote', { hasText: 'is offline, so nothing can be moved there yet' }).waitFor();
    assert.equal(await page.locator('#moveYes').isEnabled(), false);
    await home.pc.do('online', { online: 'yes' });
    await page.locator('#moveYes:enabled').waitFor();
    await page.click('#moveYes');
    await isEmpty(page);
    assert.equal((await texts(home)).length, 2);
});

test("the account's limits: big things go one after another, and what never fits stays", async () => {
    const big = (name) => ({ text: name, files: [FILE(`${name}.bin`, 15_000_000)] });
    const { home, page } = await phoneWith([big('one'), big('two'), big('three'), { text: 'huge', files: [FILE('huge.bin', 30_000_000)] }]);
    h.plop('limits', home.username, '--waiting', '25MB');
    await reopen(page);
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('one waits', async () => (await records(page, 'sends')).some((s) => s.state === 'ready'));
    await item(page, 'more than your account takes at once').waitFor();
    await h.sleep(1500);
    assert.equal((await records(page, 'sends')).length, 1, 'a second would not fit');
    await home.pc.do('mode', { mode: '' });
    await until('three are gone', async () => (await here(page)).length === 1, 60_000);
    assert.deepEqual(await texts(home), ['one', 'three', 'two']);
    await state(page, "1 thing couldn't be moved");
});

test('no room on the server because of something else: it waits and goes on', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE('a.bin', 8_000_000)] }]);
    h.plop('limits', home.username, '--waiting', '20MB');
    await reopen(page);
    const second = await h.scanIn(home.pc, 'Laptop');
    await second.do('mode', { mode: 'hold' });
    const other = await send(home, second.id, { files: [FILE('other.bin', 15_000_000)] });
    await page.click('#inboxSelect');
    await page.click('#selectionAll');
    await page.click('#selectionMove');
    await page.locator('#movePlaces label', { hasText: 'Desk PC' }).click();
    await page.click('#moveYes');
    await state(page, 'Too much is waiting for your devices already');
    assert.equal(await files(page), 1);
    await home.pc.do('cancel', { transfer: other });
    await isEmpty(page);
    assert.deepEqual(await texts(home), ['mine']);
});

test('deleted here meanwhile, or its files are gone: nothing is made up', async () => {
    const { home, page, id } = await phoneWith([
        { text: 'whole', files: [FILE()] },
        { text: 'broken', files: [FILE()] },
    ]);
    const { id: broken } = (await here(page)).find((r) => r.text === 'broken');
    await page.evaluate(
        async (name) => (await (await navigator.storage.getDirectory()).getDirectoryHandle('received')).removeEntry(name, { recursive: true }),
        broken,
    );
    await moveAll(page);
    await item(page, "Its files aren't all here any more").waitFor();
    await until('one is gone', async () => (await here(page)).length === 1);
    assert.deepEqual(await texts(home), ['whole']);

    await send(home, id, { text: 'deleted', files: [FILE('b.bin', 12_000_000)] });
    await item(page, 'deleted').waitFor();
    h.line.rate = 1_000_000;
    const puts = h.line.chunkPuts;
    await item(page, 'deleted').locator('.item-from').waitFor();
    await page.click('#movingClose');
    await moveAll(page);
    await until('it began', async () => h.line.chunkPuts > puts);
    await item(page, 'deleted')
        .getByRole('button', { name: /^Delete/ })
        .click();
    await page.click('#askYes');
    await until('given up', async () => (await records(page, 'sends')).every((s) => ['delivered', 'canceled', 'failed'].includes(s.state)));
    h.line.rate = 0;
    await h.sleep(1000);
    assert.ok(!(await texts(home)).includes('deleted'));
});

test('a file here is shorter than what was received: it is not passed on as if it were whole', async () => {
    const { home, page } = await phoneWith([{ text: 'cut off', files: [FILE()] }]);
    const [{ id }] = await here(page);
    await page.evaluate(async (name) => {
        const folder = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('received')).getDirectoryHandle(name);
        const file = await (await folder.getFileHandle('0')).createWritable({ keepExistingData: true });
        await file.truncate(1000);
        await file.close();
    }, id);
    await moveAll(page);
    await item(page, "Its files aren't all here any more").waitFor();
    assert.equal((await here(page)).length, 1);
    assert.deepEqual(await texts(home), []);
});

test('the PC is removed meanwhile: everything stays', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
    const second = await h.scanIn(home.pc, 'Laptop');
    await second.do('mode', { mode: 'hold' });
    await page.click('#inboxSelect');
    await page.click('#selectionAll');
    await page.click('#selectionMove');
    await page.locator('#movePlaces label', { hasText: 'Laptop' }).click();
    await page.click('#moveYes');
    await until('sent', async () => (await records(page, 'sends'))[0]?.state === 'ready');
    await home.pc.do('revoke', { device: second.id });
    await state(page, "1 thing couldn't be moved to Laptop");
    assert.equal(await files(page), 1);
});

test('a receipt that comes after the move was stopped deletes nothing', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    await moveAll(page);
    await until('sent', async () => (await records(page, 'sends'))[0]?.state === 'ready');
    // As another tab stops it, just before this one looks.
    const [{ id }] = await here(page);
    await change(page, 'received', id, { move: null });
    await home.pc.do('mode', { mode: '' });
    await until('delivered', async () => (await records(page, 'sends'))[0].state === 'delivered');
    await h.sleep(1000);
    assert.equal((await here(page)).length, 1);
    assert.equal(await files(page), 1);
});

test('signing out offers to move first, waits for it, and then goes on', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE('a.bin', 9_000_000)] }, { text: 'two' }]);
    h.line.rate = 4_000_000;
    await page.click('#settingsButton');
    await page.click('#signOut');
    await page.locator('#moveTitle', { hasText: "Move what's here to a PC first?" }).waitFor();
    await h.shot(page, 'phone-leave-first', false);
    await page.click('#moveYes');
    await page.locator('#waitText', { hasText: 'Moving to Desk PC' }).waitFor();
    await h.shot(page, 'phone-leave-wait', false);
    await page.locator('#signInView').waitFor({ timeout: 60_000 });
    assert.deepEqual(await texts(home), ['mine', 'two']);
});

for (const [what, begin, signedIn] of [
    [
        'a move',
        async (page) => {
            await page.click('#inboxSelect');
            await page.click('#selectionAll');
            await page.click('#selectionMove');
        },
    ],
    [
        'the move before signing out',
        async (page) => {
            await page.click('#settingsButton');
            await page.click('#signOut');
        },
        true,
    ],
]) {
    test(`${what} that has just begun: Escape and the other buttons don't call off half of it`, async () => {
        const { home, page } = await phoneWith([{ text: 'mine' }]);
        await home.pc.do('mode', { mode: 'hold' });
        await begin(page);
        await page.locator('#moveDialog').waitFor();
        // Noting the move takes a while.
        await page.evaluate(() => {
            const complete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
            Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
                ...complete,
                set(act) {
                    complete.set.call(this, this.mode === 'readwrite' && this.objectStoreNames.contains('received') ? () => setTimeout(act, 1500) : act);
                },
            });
        });
        await page.click('#moveYes');
        for (const id of ['[value=no]', '#moveWithout']) assert.equal(await page.locator(`#moveDialog ${id}`).isDisabled(), true);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#moveDialog').isVisible(), true);
        for (let i = 0; i < 2; i++) await page.keyboard.press('Escape'); // the browser itself may close it now
        if (signedIn) {
            await page.locator('#waitDialog').waitFor();
            await page.locator('#waitWhy', { hasText: 'Waiting for Desk PC to confirm' }).waitFor();
            await page.locator('#waitDialog [value=no]').click();
            await page.locator('#settingsView').waitFor();
        } else await state(page, 'Waiting for Desk PC to confirm');
        assert.equal((await here(page)).length, 1);
    });
}

/** A phone that is moving one of three files, which gets nowhere. */
async function movingOne() {
    const { home, page, id } = await phoneWith([{ text: 'three papers', files: [FILE('a.pdf', 5000, 1), FILE('b.pdf', 5000, 2), FILE('c.pdf', 5000, 3)] }]);
    h.line.onChunk = (_req, res) => {
        res.writeHead(503, { 'Retry-After': '1' }).end();
        return true;
    };
    const file = (name) => item(page, 'three papers').locator('.file', { hasText: name });
    await page.click('#inboxSelect');
    await file('b.pdf').click();
    await page.click('#selectionMove');
    await page.click('#moveYes');
    await item(page, 'three papers').locator('.moves', { hasText: '1 file of this:' }).waitFor();
    return { home, page, id, file };
}

test('signing out while a single file is moved: the rest is offered too, and all of it arrives', async () => {
    const { home, page } = await movingOne();
    await page.click('#settingsButton');
    await page.click('#signOut');
    await page.locator('#moveTitle', { hasText: "Move what's here to a PC first?" }).waitFor();
    await page.click('#moveYes');
    h.line.onChunk = null;
    await page.locator('#askTitle', { hasText: 'Sign out?' }).waitFor(); // the list still has the move that was replaced
    assert.equal((await here(page)).length, 0);
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    const got = (await received(home)).flatMap((r) => r.files.map(({ name }) => name));
    assert.deepEqual([...new Set(got)].sort(), ['a.pdf', 'b.pdf', 'c.pdf']);
});

test('removed while a single file is moved, with its Inbox kept: the rest can be deleted, and nothing goes on moving later', async () => {
    const { home, page, id, file } = await movingOne();
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await page.getByText('This device was removed from the account.').waitFor();
    h.line.onChunk = null;
    await until('the move to be forgotten', async () => (await here(page))[0].partMove === undefined);
    await page.click('#keptShow');
    await file('a.pdf').waitFor();
    await page.click('#inboxSelect');
    await file('a.pdf').click();
    await page.click('#selectionDelete');
    await page.click('#askYes');
    await file('a.pdf').waitFor({ state: 'detached' });
    await page.click('#backButton');
    await h.joinByPassword(home, page);
    await go(page, 'inbox');
    await item(page, 'three papers').waitFor();
    // What is sent now goes all the way, and nothing came before it.
    await go(page, 'send');
    await page.fill('#message', 'a new one');
    await page.click('#sendButton');
    assert.deepEqual(
        (await h.received(home.pc)).map((r) => r.text),
        ['a new one'],
    );
    assert.equal(await file('b.pdf').count(), 1);
});

test('removing this device: one can go on without moving, stay, or stop waiting', async () => {
    const { home, page } = await phoneWith([{ text: 'mine', files: [FILE()] }]);
    await home.pc.do('mode', { mode: 'hold' });
    await page.click('#settingsButton');
    await page.click('#leave');
    await page.locator('#moveDialog [value=no]').click();
    assert.equal(await page.locator('#askDialog').isVisible(), false);
    await page.click('#leave');
    await page.click('#moveYes');
    await page.locator('#waitWhy', { hasText: 'Waiting for Desk PC to confirm' }).waitFor();
    await page.locator('#waitDialog [value=no]').click();
    assert.equal(await page.locator('#settingsView').isVisible(), true);
    assert.equal(await files(page), 1);
    await page.click('#leave');
    await page.click('#waitGoOn');
    await page.locator('#askText', { hasText: "What's still on its way to your other devices is canceled." }).waitFor();
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    await until('nothing left', async () => (await files(page)) === 0);
});

test('with the keyboard, in a narrow window with large text', async () => {
    const { home, page } = await phoneWith(few(2), { viewport: { width: 320, height: 640 } });
    await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
    });
    await page.click('#inboxSelect');
    await page.click('#selectionAll');
    for (const id of ['selectionMove', 'moveYes']) {
        if (id === 'moveYes') await h.shot(page, 'narrow-move-dialog', false);
        else await h.shot(page, 'narrow-move-select');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const box = await page.locator(`#${id}`).boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 320, `${id} fits`);
        await page.focus(`#${id}`);
        await page.keyboard.press('Enter');
    }
    await isEmpty(page);
    assert.equal((await texts(home)).length, 2);
});
