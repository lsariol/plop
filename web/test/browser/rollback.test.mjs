// The app of v0.5.0 on a browser where a newer one already changed the database.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';
import { go, item, kept, own, ownId, records, send as sendTo, sheet, until } from './receive.mjs';

const V050 = { exe: 'plop-v0.5.0', version: 'v0.5.0' };
const V070 = { exe: 'plop-v0.7.0', version: 'v0.7.0' };
const NOW = { version: 'v0.9.0' };
before(() => h.setup({ serve: V050 }));
after(h.teardown);
afterEach(async () => {
    for (const c of h.browser.contexts()) await c.close();
});
const serve = async (version) => {
    await h.stopServer();
    await h.startServer(version);
};
const release = (page) => page.locator('meta[name="plop-version"]').getAttribute('content');
const databaseVersion = (page) => page.evaluate(async () => (await indexedDB.databases()).find((d) => d.name === 'plop').version);
const upgraded = async (page) => {
    for (let i = 0; (await databaseVersion(page)) !== 2; i++) {
        assert.ok(i < 100, 'the database was not upgraded');
        await h.sleep(100);
    }
};
const send = async (page, text) => {
    await page.fill('#message', text);
    await page.click('#sendButton');
};
const arrived = async (pc, text, n) => assert.equal((await h.received(pc, n)).at(-1).text, text);

test('back to v0.5.0: it still opens and sends, and what was received is there after the next update', async () => {
    await serve(NOW);
    const home = await h.household();
    const page = await h.joined(home);
    await upgraded(page);
    const me = (await home.pc.do('devices')).find((d) => d.name === 'iPhone').id;
    await home.pc.do('send', { device: me, content: JSON.stringify({ text: 'kept for later' }) });
    await page.locator('#inboxTab .count').waitFor();

    await serve(V050);
    await page.goto('about:blank');
    await page.goto(`${h.ORIGIN}/app`);
    await page.locator('.destination').first().waitFor();
    assert.equal(await release(page), '0.5.0');
    await send(page, 'from the older one');
    await arrived(home.pc, 'from the older one', 1);

    await serve(NOW);
    await page.goto('about:blank');
    await page.goto(`${h.ORIGIN}/app`);
    await page.locator('.destination').first().waitFor();
    assert.equal(await release(page), '0.9.0');
    await h.pane(page, 'inbox');
    await page.locator('#inboxList .item', { hasText: 'kept for later' }).waitFor();
});

test('a tab of v0.5.0 goes on sending after a newer one was opened beside it', async () => {
    await serve(V050);
    const home = await h.household();
    const old = await h.joined(home);
    await old.fill('#message', 'from the old tab');
    await serve(NOW);
    const page = await old.context().newPage();
    await page.goto(`${h.ORIGIN}/app`);
    await page.locator('.destination').first().waitFor();
    assert.equal(await release(page), '0.9.0');
    await upgraded(page);
    assert.equal(await release(old), '0.5.0');
    await old.click('#sendButton');
    await arrived(home.pc, 'from the old tab', 1);
    assert.equal(await old.getByText("can't keep this device's keys").count(), 0);
});

const reload = async (page) => {
    await page.goto('about:blank');
    await page.goto(`${h.ORIGIN}/app`);
};
const files = async (page) => Object.keys(own(await kept(page))).length;

async function phoneWithOne() {
    await serve(NOW);
    const home = await h.household();
    const page = await h.joined(home);
    const id = await ownId(home);
    await sendTo(home, id, { text: 'kept for later', files: [{ name: 'a.bin', size: 1000 }] });
    await until('the PC was told', async () => (await records(page, 'received'))[0]?.answered);
    return { home, page, id };
}

test("a removed phone that kept its Inbox asks a server that doesn't know about that: nothing is erased", async () => {
    const { home, page, id } = await phoneWithOne();
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await page.locator('#keptText', { hasText: '1 thing' }).waitFor();
    await serve(V050);
    const asked = h.line.requests.length;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await until('it asked', async () => h.line.requests.slice(asked).includes('GET /api/v1/devices'));
    await h.sleep(1000);
    assert.equal(await files(page), 1);
    await serve(NOW);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await h.sleep(1000);
    assert.equal(await files(page), 1);
    await home.pc.do('revoke', { device: id });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await until('nothing left', async () => (await files(page)) === 0);
});

/** A phone whose removal only v0.5.0 heard of. It forgets the account, but doesn't know that there's an Inbox. */
async function forgottenByV050() {
    const { home, page, id } = await phoneWithOne();
    await page.goto('about:blank');
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await serve(V050);
    await reload(page);
    await page.getByText('This device was removed from the account.').waitFor();
    assert.equal(await release(page), '0.5.0');
    await serve(NOW);
    await reload(page);
    await page.locator('#signInView').waitFor();
    assert.equal(await release(page), '0.9.0');
    await h.sleep(1000);
    assert.equal(await page.getByText('kept for later').count(), 0, 'nobody is signed in');
    assert.equal(await page.locator('#keptHere').isVisible(), false);
    return { home, page };
}

test('removed with its Inbox kept, and v0.5.0 opened first: the Inbox is back with the account', async () => {
    const { home, page } = await forgottenByV050();
    assert.equal(await files(page), 1);
    await h.joinByPassword(home, page);
    await h.pane(page, 'inbox');
    await page.locator('#inboxList .item', { hasText: 'kept for later' }).waitFor();
});

test('the same, but somebody else signs in: they are asked, and see nothing of it', async () => {
    const { page } = await forgottenByV050();
    const other = await h.household();
    await page.fill('#username', other.username);
    await page.fill('#password', other.password);
    await page.click('#passwordButton');
    await page.locator('#askText', { hasText: 'still has 1 thing from another account' }).waitFor();
    await page.click('#askYes');
    await page.locator('#waitingView').waitFor();
    assert.equal(await files(page), 0);
    const { id } = (await other.pc.do('devices')).find((d) => d.state === 'pending');
    await other.pc.do('compare', { device: id });
    await page.click('#waitingMatch');
    await other.pc.do('approve', { device: id });
    await page.locator('.destination').first().waitFor();
    await h.pane(page, 'inbox');
    await page.locator('#inboxEmpty').waitFor();
    assert.equal(await page.getByText('kept for later').count(), 0);
});

test('after one of three files was deleted, v0.7.0 shows and shares the right others, and so does the next update', async () => {
    await serve(NOW);
    const home = await h.household();
    const page = await h.joined(home);
    await sheet(page, { standalone: true });
    const files = [1000, 2000, 3000].map((size, i) => ({ name: `${'abc'[i]}.pdf`, size, type: 'application/pdf' }));
    await sendTo(home, await ownId(home), { text: 'three papers', files });
    await go(page, 'inbox');
    const file = (name) => item(page, 'three papers').locator('.file', { hasText: name });
    await page.locator('#inboxList .file').first().waitFor();
    await sendTo(home, await ownId(home), { text: 'another' });
    await page.click('#inboxSelect');
    await file('b.pdf').click();
    await page.click('#selectionDelete');
    await page.click('#askYes');
    await file('b.pdf').waitFor({ state: 'detached' });

    await serve(V070);
    await reload(page);
    await page.locator('#sendView').waitFor();
    assert.equal(await release(page), '0.7.0');
    await go(page, 'inbox');
    await file('c.pdf').click();
    await page.locator('#fileShare').click();
    await until('it was shared', () => page.evaluate(() => window.shared.length === 1));
    assert.deepEqual(await page.evaluate(() => [window.shared, window.sizes]), [[['c.pdf']], [3000]]);

    await serve(NOW);
    await reload(page);
    await page.locator('#sendView').waitFor();
    await go(page, 'inbox');
    await file('a.pdf').waitFor();
    assert.equal(await page.locator('#inboxList .file').count(), 2);
});
