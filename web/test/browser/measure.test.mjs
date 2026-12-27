// With MEASURE=1: 300 MB each way, directly and through the server. How fast, and how much memory the pages take.
import { after, before, afterEach, test } from 'node:test';
import fs from 'node:fs';
import * as h from './harness.mjs';
import { fileOf, isOnline, joined, routeOf, sendTo, shows, twoBrowsers } from './direct-app.mjs';
import { endAll, enginePC, hasEngine } from './engine-pc.mjs';
import { go } from './receive.mjs';

const MB = 1e6;
const options = { timeout: 10 * 60_000, skip: !process.env.MEASURE };

before(() => h.setup());
after(h.teardown);
afterEach(async () => {
    for (const c of h.browser.contexts()) await c.close();
    await endAll();
    fs.rmSync('/tmp/files', { recursive: true, force: true });
});

/** The memory of all of the browser's pages, in MB. */
function memory() {
    let sum = 0;
    for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
        try {
            if (!/WebKit|MiniBrowser|--type=/i.test(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'))) continue;
            sum += Number(fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/RssAnon:\s+(\d+)/)?.[1] ?? 0);
        } catch {
            /* it just ended */
        }
    }
    return Math.round(sum / 1024);
}

/** Has something sent, and tells how it went. */
async function timed(t, what, send, isThere, route) {
    await h.sleep(3_000);
    const start = memory();
    let most = start;
    const watch = setInterval(() => {
        most = Math.max(most, memory());
    }, 200);
    const begun = performance.now();
    await send();
    await isThere();
    const seconds = (performance.now() - begun) / 1000;
    clearInterval(watch);
    t.diagnostic(`${h.kind}, ${what}: ${Math.round(300 / seconds)} MB/s (${seconds.toFixed(1)} s), memory ${start} to ${most} MB, ${await route()}`);
}
const allow = async (page, isAllowed) => {
    if (await page.locator('#backButton').isHidden()) await page.click('#settingsButton');
    await page.locator('#allowsDirect').setChecked(isAllowed);
    await page.click('#backButton');
};

async function bothWays(t, { phone, laptop }, mark) {
    for (const [from, to, name] of [
        [phone, laptop, 'Laptop'],
        [laptop, phone, 'iPhone'],
    ]) {
        const film = fileOf(`${name}${mark}.bin`, 300 * MB);
        await go(phone, 'activity');
        await timed(
            t,
            `${mark}, to the ${name}`,
            () => sendTo(from, name, [film]),
            async () => {
                await go(from, 'activity').catch(() => {});
                await shows(from, film.name, /Delivered/);
                await shows(to, film.name, /Received/);
            },
            () => (mark === 'v0.7.0' ? 'through the server' : routeOf(from, film.name)),
        );
    }
}

test('300 MB between two browsers', options, async (t) => {
    const pages = await twoBrowsers();
    for (const isDirect of [true, false]) {
        await allow(pages.laptop, isDirect);
        await h.sleep(1_000);
        await bothWays(t, pages, isDirect ? 'allowed' : 'turned off');
    }
});

test('300 MB between two browsers with v0.7.0', options, async (t) => {
    await h.stopServer();
    await h.startServer({ exe: 'plop-v0.7.0', version: 'v0.7.0' });
    try {
        const home = await h.household();
        await bothWays(t, { phone: await joined(home), laptop: await joined(home, { desktop: true }) }, 'v0.7.0');
    } finally {
        await h.stopServer();
        await h.startServer();
    }
});

test('300 MB between a phone and a PC', { ...options, skip: options.skip || !hasEngine }, async (t) => {
    const pc = await enginePC();
    const phone = await joined({ pc });
    const me = await pc.idOf('iPhone');
    for (const isDirect of [true, false]) {
        await pc.run({ set_direct: { on: isDirect } });
        await isOnline(phone, isDirect ? 2 : 1);
        const up = fileOf(`up${isDirect}.bin`, 300 * MB);
        const down = fileOf(`down${isDirect}.bin`, 300 * MB);
        const isDelivered = ({ state }) => state === 'delivered';
        await timed(
            t,
            'to the PC',
            () => sendTo(phone, 'Desk PC', [up]),
            () => pc.sees(up.name, 'delivered', isDelivered),
            async () => JSON.stringify((await pc.transfer(up.name)).route),
        );
        await go(phone, 'activity');
        await timed(
            t,
            'from the PC',
            () => pc.send(me, down),
            () => pc.sees(down.name, 'delivered', isDelivered),
            () => routeOf(phone, down.name),
        );
    }
});
