import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';

before(() => h.setup({ serve: { version: 'v0.5.0' } }));
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { rate: 0, onChunk: null, onAny: null, slowPage: 0 });
    assert.deepEqual(h.complaints, []);
    for (const c of h.browser.contexts()) await c.close();
    await h.stopServer();
    await h.startServer({ version: 'v0.5.0' });
});
const deploy = async (version) => {
    await h.stopServer();
    await h.startServer({ version });
};
const release = (page) => page.locator('meta[name="plop-version"]').getAttribute('content');
const comeBack = (page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
/** page.waitForFunction doesn't wait for a promise. */
const until = async (page, check) => {
    for (let i = 0; !(await page.evaluate(check).catch(() => false)); i++) {
        assert.ok(i < 200, String(check));
        await h.sleep(50);
    }
};
/** Waits until the service worker has everything and looks after the page. */
const settled = async (page) => {
    await page.evaluate(() => navigator.serviceWorker.ready);
    await until(page, async () => (await caches.keys()).length === 1 && (await (await caches.open((await caches.keys())[0])).keys()).length > 20);
};

test('a new version is taken on returning, by itself, and the draft stays', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await settled(page);
    await page.fill('#message', 'a draft');
    await page.locator('#message').blur();
    await deploy('v0.6.0');
    assert.equal(await release(page), '0.5.0');
    await Promise.all([page.waitForEvent('load'), comeBack(page)]);
    await page.locator('.destination').waitFor();
    assert.equal(await release(page), '0.6.0');
    assert.equal(await page.inputValue('#message'), 'a draft');
    // the old version's files are gone, the new one's are there
    await until(page, async () => (await caches.keys()).length === 1);
    await settled(page);
    // both versions have the same files here, so only the kept page tells which one it is
    await until(page, async () => (await (await caches.match('/app')).text()).includes('content="0.6.0"'));
    h.cut();
    await page.reload();
    await page.locator('.destination').waitFor();
    assert.equal(await release(page), '0.6.0');
    assert.equal(await page.inputValue('#message'), 'a draft');
});

test('it waits while files are chosen or on their way, then takes it', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await settled(page);
    await page.setInputFiles('#fileInput', [
        { name: 'a.bin', mimeType: '', buffer: Buffer.alloc(20e6, 'x') },
        { name: 'b.jpg', mimeType: 'image/jpeg', buffer: (await import('node:crypto')).randomBytes(20e6) },
    ]);
    await deploy('v0.6.0');
    await comeBack(page);
    await h.sleep(1200);
    assert.equal(await release(page), '0.5.0');
    h.line.rate = 6e6;
    await page.click('#sendButton');
    await h.sleep(500);
    await comeBack(page);
    await h.sleep(500);
    assert.equal(await release(page), '0.5.0');
    await h.received(home.pc);
    await until(page, () => document.querySelector('meta[name="plop-version"]')?.content === '0.6.0');
    await page.locator('.delivered').waitFor();
});

test('while typing it does not reload', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.fill('#message', 'in the mid');
    await page.locator('#message').focus();
    await deploy('v0.6.0');
    await comeBack(page);
    await h.sleep(1000);
    assert.equal(await release(page), '0.5.0');
});

test('launching opens the newest version, or the kept one without a server', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await settled(page);
    await page.goto('about:blank');
    await deploy('v0.6.0');
    await page.goto(h.ORIGIN + '/app');
    assert.equal(await release(page), '0.6.0');
    await until(page, async () => (await caches.keys()).join() === `plop-${document.querySelector('script[type=module]').src.split('/')[4]}`);
    await settled(page);
    await page.goto('about:blank');
    // a server that takes very long
    h.line.slowPage = 9000;
    const start = Date.now();
    await page.goto(h.ORIGIN + '/app');
    await page.locator('.destination').waitFor();
    assert.ok(Date.now() - start < 7500, `${Date.now() - start} ms`);
    h.line.slowPage = 0;
    // none at all
    await page.goto('about:blank');
    h.cut();
    await page.goto(h.ORIGIN + '/app');
    await page.locator('.destination').waitFor();
    await page.locator('.offline').first().waitFor();
    await h.shot(page, 'phone-offline');
    h.restore();
});

test('/phone is never held up by the service worker', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await settled(page);
    await page.goto(h.ORIGIN + '/phone');
    await page.locator('#iphoneSteps').waitFor();
});

test('the server no longer accepts this version', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    h.line.onAny = (req, res) => {
        if (!req.url.startsWith('/api/v1/')) return false;
        res.writeHead(426, { 'Content-Type': 'application/json' });
        res.end('{"error":{"code":"client_too_old","message":"old"}}');
        return true;
    };
    await page.click('#settingsButton');
    await page.getByText('Plop has a new version.').waitFor();
    await h.shot(page, 'phone-outdated');
    h.line.onAny = null;
    await Promise.all([page.waitForEvent('load'), page.click('#outdatedButton')]);
});
