// Direct connections beside v0.7.0, which knows nothing of them: a tab that's still open, and going back to it.
import { after, afterEach, before, beforeEach, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as h from './harness.mjs';
import { fileOf, holds, joined, linksOf, routeOf, sendTo, shows, twoBrowsers } from './direct-app.mjs';
import { go, kept, own, records, until } from './receive.mjs';

const V070 = { exe: 'plop-v0.7.0', version: 'v0.7.0' };
const NOW = { version: 'v0.9.0' };
const MB = 1e6;
const test = (name, act) => nodeTest(name, { timeout: 15 * 60_000 }, act);

before(() => h.setup({ serve: V070 }));
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    Object.assign(h.line, { rate: 0, down_rate: 0, requests: [] });
    assert.deepEqual(
        h.complaints.filter((complaint) => !complaint.endsWith('Error sending binary data through RTCDataChannel.')),
        [],
    );
    for (const c of h.browser.contexts()) await c.close();
    fs.rmSync('/tmp/files', { recursive: true, force: true });
});
const serve = async (version) => {
    await h.stopServer();
    await h.startServer(version);
};
const release = (page) => page.locator('meta[name="plop-version"]').getAttribute('content');
const isAt = (page, version) => page.locator(`meta[name="plop-version"][content="${version}"]`).waitFor({ state: 'attached' });
async function reopen(page, version) {
    await page.goto('about:blank');
    await page.goto(`${h.ORIGIN}/app`);
    await isAt(page, version);
    await page.locator('.destination').first().waitFor();
}

test('a tab of v0.7.0 and this version send each other files through the server, as before', async () => {
    await serve(V070);
    const home = await h.household();
    const laptop = await joined(home, { desktop: true });
    await serve(NOW);
    const phone = await joined(home);
    assert.deepEqual([await release(laptop), await release(phone)], ['0.7.0', '0.9.0']);
    for (const [from, to, name, words] of [
        [phone, laptop, 'Laptop', 'film.bin'],
        [laptop, phone, 'iPhone', 'other.bin'],
    ]) {
        const film = fileOf(words, 40 * MB);
        await sendTo(from, name, [film]);
        for (const page of [from, to]) await go(page, 'activity').catch(() => {});
        await shows(from, words, /Delivered/);
        await shows(to, words, /Received/);
        assert.ok(await holds(to, film));
        assert.equal(await routeOf(phone, words), 'Through your server');
        const [{ how }] = await records(phone, from === phone ? 'sends' : 'received');
        assert.deepEqual([how.repeated, how.problem], [0, null]);
    }
    assert.deepEqual([(await linksOf(phone)).made, (await linksOf(laptop)).made], [0, 0]);
    assert.equal(
        h.line.requests.some((r) => /signals/.test(r)),
        false,
    );
});

test('back to v0.7.0 with something half received directly, and forth again: it arrives', async () => {
    await serve(NOW);
    const { phone, laptop } = await twoBrowsers();
    const film = fileOf('film.bin', 100 * MB);
    await laptop.evaluate(() => {
        window.storeDelay = 400;
    });
    h.line.rate = 2e6; // it isn't done before there's a connection
    await sendTo(phone, 'Laptop', [film]);
    await go(phone, 'activity');
    await until('some of it to be there directly', async () => (await records(laptop, 'received'))[0]?.directBytes > 20 * MB);
    await serve(V070);
    await reopen(laptop, '0.7.0');
    // The sender still has this version open, and brings the rest to the server.
    h.line.rate = 0;
    await shows(phone, 'film.bin', /Delivered/);
    assert.ok(await holds(laptop, film));
    await shows(laptop, 'film.bin', /Received/);
    await serve(NOW);
    await reopen(laptop, '0.9.0');
    await until(
        'a direct connection to be possible again',
        async () =>
            (
                await phone.evaluate(async () =>
                    (await (await fetch('/api/v1/devices', { headers: { 'Plop-Client': 'web/0.7.0' } })).json()).devices.find((d) => d.name === 'Laptop'),
                )
            ).capabilities.direct,
    );
    assert.equal(Object.keys(own(await kept(laptop))).length, 1);
    const second = fileOf('second.bin', 60 * MB);
    h.line.rate = 2e6;
    await sendTo(phone, 'Laptop', [second]);
    await go(phone, 'activity');
    await shows(phone, 'second.bin', /Delivered/);
    assert.match(await routeOf(phone, 'second.bin'), /[Dd]irectly/);
});
