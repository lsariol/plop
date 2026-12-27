// The app of v0.5.0, which only sends, becomes this one in place. Needs a database no newer server has migrated.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';

before(() => h.setup({ serve: { exe: 'plop-v0.5.0', version: 'v0.5.0' } }));
after(h.teardown);
const release = (page) => page.locator('meta[name="plop-version"]').getAttribute('content');
const within = (promise, what) =>
    Promise.race([
        promise,
        h.sleep(h.PATIENCE).then(() => {
            throw new Error(`${what} took too long`);
        }),
    ]);

test('from v0.5.0: by itself, with its draft, its worker, and receiving from then on', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await within(
        page.evaluate(() => navigator.serviceWorker.ready.then(() => null)),
        'the old worker',
    );
    await page.waitForFunction(async () => (await caches.keys()).length > 0);
    const old = await page.evaluate(() => caches.keys());
    await page.fill('#message', 'a draft');
    await page.locator('#message').blur();
    await h.stopServer();
    await h.startServer({ exe: 'plop', version: 'v0.7.0' });
    await Promise.all([page.waitForEvent('load'), page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))]);
    await page.locator('.destination').first().waitFor();
    assert.equal(await release(page), '0.7.0');
    assert.equal(await page.inputValue('#message'), 'a draft');
    for (let i = 0; ; i++) {
        const now = await page.evaluate(() => caches.keys());
        if (now.length === 1 && now[0] !== old[0]) break;
        assert.ok(i < 100, `the worker is still the old one: ${now}`);
        await h.sleep(100);
    }
    let me;
    for (let i = 0; i < 50 && !me?.capabilities.receive; i++) {
        me = await page.evaluate(async () =>
            (await (await fetch('/api/v1/devices', { headers: { 'Plop-Client': 'web/0.6.0' } })).json()).devices.find((d) => d.kind === 'web'),
        );
        await h.sleep(100);
    }
    assert.equal(me.capabilities.receive, true);
    h.cut();
    await page.reload();
    await page.locator('.destination').first().waitFor();
    assert.equal(await release(page), '0.7.0');
    assert.equal(await page.inputValue('#message'), 'a draft');
    h.restore();
});
