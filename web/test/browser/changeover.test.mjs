// The app as it's installed now becomes the new one, in place.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';

before(() => h.setup({ serve: { exe: 'plop-v0.4.0', version: 'v0.4.0' } }));
after(h.teardown);

test('from the version on main to this one, with the account it had', async () => {
    const username = `old${Date.now().toString(36)}`;
    const page = await h.phone();
    await page.goto(h.ORIGIN + '/login');
    const made = await page.evaluate(
        async (u) =>
            (
                await fetch('/auth/register', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: u, password: 'from the old days' }),
                })
            ).status,
        username,
    );
    assert.ok(made < 300, String(made));
    await page.goto(h.ORIGIN + '/login');
    await page.evaluate(
        async (u) =>
            fetch('/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: u, password: 'from the old days' }),
            }),
        username,
    );
    await page.goto(h.ORIGIN + '/app');
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(async () => (await caches.keys()).length > 0);
    await page.reload();
    const old = await page.evaluate(async () => ({
        controlled: Boolean(navigator.serviceWorker.controller),
        caches: await caches.keys(),
        theme: document.querySelector('meta[name=theme-color]').content,
    }));
    assert.equal(old.controlled, true);

    await page.goto('about:blank');
    await h.stopServer();
    await h.startServer({ version: 'v0.7.0' });
    await page.goto(h.ORIGIN + '/app');
    await page.locator('#signInView').waitFor();
    await page.fill('#username', username);
    await page.fill('#password', 'from the old days');
    await page.click('#passwordButton');
    // The old version's service worker can go away in the middle of a request, which then fails. The page says so.
    const cutOff = page.locator('#passwordError', { hasText: "Couldn't reach the server" });
    await page.locator('#sendView').or(cutOff).first().waitFor();
    if (await cutOff.isVisible()) await page.click('#passwordButton');
    await page.locator('#sendView').waitFor();
    for (let i = 0; ; i++) {
        const now = await page.evaluate(() => caches.keys());
        if (now.length === 1 && !old.caches.includes(now[0])) break;
        assert.ok(i < 100, now.join());
        await h.sleep(100);
    }
    const now = await page.evaluate(async () => {
        const cache = await caches.open((await caches.keys())[0]);
        const icon = await (await fetch((await (await fetch(document.querySelector('link[rel=manifest]').href)).json()).icons[0].src)).arrayBuffer();
        await document.fonts.ready;
        return {
            registrations: (await navigator.serviceWorker.getRegistrations()).length,
            kept: (await cache.keys()).map((r) => new URL(r.url).pathname),
            icon: icon.byteLength,
            font: document.fonts.check('600 16px Figtree') && [...document.fonts].some((f) => f.status === 'loaded'),
        };
    });
    assert.equal(now.registrations, 1);
    assert.ok(now.kept.some((p) => p.endsWith('figtree.woff2')) && now.kept.some((p) => p.endsWith('logo-inverted.svg')));
    assert.ok(now.icon > 1000);
    assert.equal(now.font, true);
    h.cut();
    await page.goto('about:blank');
    await page.goto(h.ORIGIN + '/app');
    await page.locator('#composer').waitFor();
    assert.equal(
        await page.evaluate(async () => {
            await document.fonts.load('600 16px Figtree');
            return [...document.fonts].some((f) => f.status === 'loaded');
        }),
        true,
    );
    h.restore();
    assert.deepEqual(h.complaints, []);
});
