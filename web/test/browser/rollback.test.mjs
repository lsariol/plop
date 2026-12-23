// The app of v0.5.0 on a browser where a newer one already changed the database.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';

const V050 = { exe: 'plop-v0.5.0', version: 'v0.5.0' };
const V060 = { version: 'v0.6.0' };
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
    for (let i = 0; await databaseVersion(page) !== 2; i++) {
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
    await serve(V060);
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

    await serve(V060);
    await page.goto('about:blank');
    await page.goto(`${h.ORIGIN}/app`);
    await page.locator('.destination').first().waitFor();
    assert.equal(await release(page), '0.6.0');
    await h.pane(page, 'inbox');
    await page.locator('#inboxList .item', { hasText: 'kept for later' }).waitFor();
});

test('a tab of v0.5.0 goes on sending after a newer one was opened beside it', async () => {
    await serve(V050);
    const home = await h.household();
    const old = await h.joined(home);
    await old.fill('#message', 'from the old tab');
    await serve(V060);
    const page = await old.context().newPage();
    await page.goto(`${h.ORIGIN}/app`);
    await page.locator('.destination').first().waitFor();
    assert.equal(await release(page), '0.6.0');
    await upgraded(page);
    assert.equal(await release(old), '0.5.0');
    await old.click('#sendButton');
    await arrived(home.pc, 'from the old tab', 1);
    assert.equal(await old.getByText("can't keep this device's keys").count(), 0);
});
