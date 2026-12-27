// A phone and the desktop app's own engine: what goes straight from one to the other, and how it goes on when that ends.
import { after, afterEach, before, beforeEach, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as h from './harness.mjs';
import { seeds, shuffled } from './shuffled.mjs';
import { fileOf, holds, isOnline, joined, linksOf, routeOf, sendTo, shows } from './direct-app.mjs';
import { endAll, enginePC, hasEngine, hashOf } from './engine-pc.mjs';
import { activity, go, item, kept, own, until } from './receive.mjs';

const MB = 1e6;
const test = (name, act) => nodeTest(name, { timeout: 6 * 60_000, skip: !hasEngine && "the desktop app's program is not here" }, act);

before(() => h.setup());
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    const complaints = [...h.complaints];
    h.restore();
    Object.assign(h.line, { rate: 0, down_rate: 0, total: 0, onChunk: null, onAny: null, quiet: false, requests: [] });
    for (const c of h.browser.contexts()) await c.close();
    await endAll();
    fs.rmSync('/tmp/files', { recursive: true, force: true });
    // WebKit writes this itself when the other end closes while something is being sent.
    assert.deepEqual(
        complaints.filter((complaint) => !complaint.endsWith('Error sending binary data through RTCDataChannel.')),
        [],
    );
});

/** Without looking for the button's place first, which scrolls the panes when the row is just being drawn again. */
const press = (page, words, name) => activity(page, words).getByRole('button', { name, exact: true }).dispatchEvent('click');
const allClosed = (page) => until('the connections to be closed', async () => (await linksOf(page)).open === 0);
const wentDirectly = (route) => route === 'direct' || route?.both?.direct_bytes > 0;
const isDelivered = ({ state }) => state === 'delivered';

/** A PC that runs the desktop app's engine, and a phone. */
async function pcAndPhone() {
    const pc = await enginePC();
    const phone = await joined({ pc });
    await isOnline(phone, 2);
    return { pc, phone, me: await pc.idOf('iPhone') };
}

/** A film on its way to the PC ("up") or to the phone ("down"), slowly enough to do something meanwhile. */
async function underway(way, { megabytes = 160 } = {}) {
    const { pc, phone, me } = await pcAndPhone();
    const film = fileOf('film.bin', megabytes * MB);
    await phone.evaluate(() => {
        window.storeDelay = window.readDelay = 300;
    });
    if (way === 'up') await sendTo(phone, 'Desk PC', [film]);
    else await pc.send(me, film);
    await go(phone, 'activity');
    const { id } = await pc.sees('film.bin', 'partly there directly', ({ route, done_bytes: done }) => wentDirectly(route) && done > 20 * MB);
    return { pc, phone, film, id };
}
const hurry = (page) =>
    page.evaluate(() => {
        window.storeDelay = window.readDelay = 0;
    });

/** Waits until all of it arrived, whole. Returns what the PC says about it. */
async function arrives(way, { pc, phone, film }) {
    const there = await pc.sees(film.name, 'delivered', isDelivered).catch(async (err) => {
        const row = await activity(phone, film.name)
            .innerText({ timeout: h.PATIENCE })
            .catch(() => 'nothing');
        throw new Error(`${err.message}; the phone shows ${JSON.stringify(row)} and wrote ${JSON.stringify(h.complaints)}`);
    });
    await shows(phone, film.name, way === 'up' ? /Delivered/ : /Received/);
    if (way === 'up') assert.equal(await hashOf(there.files[0].path), film.sha256);
    else assert.ok(await holds(phone, film));
    return there;
}

test('a phone and a PC send each other files without the server', async () => {
    const { pc, phone, me } = await pcAndPhone();
    for (const [way, name] of [
        ['up', 'film.bin'],
        ['down', 'other.bin'],
    ]) {
        Object.assign(h.line, { rate: 2e6, down_rate: 2e6, requests: [] });
        const film = fileOf(name, 90 * MB);
        if (way === 'up') await sendTo(phone, 'Desk PC', [film]);
        else await pc.send(me, film);
        await go(phone, 'activity');
        const { route } = await arrives(way, { pc, phone, film });
        assert.ok(wentDirectly(route), JSON.stringify(route));
        // The first pieces may have been at the server before there was a connection.
        assert.match(await routeOf(phone, name), new RegExp(`^(Directly ${way === 'up' ? 'to' : 'from'} Desk PC|\\d+ MB directly, .* through your server)$`));
        const through = h.line.requests.filter((r) => /^(PUT|GET) .*\/chunks\/\d+$/.test(r)).length;
        assert.ok(through < 20, `${through} pieces went through the server`);
        await allClosed(phone);
    }
});

test("small things, and those of a PC that doesn't want it, never cause a connection", async () => {
    const { pc, phone, me } = await pcAndPhone();
    await sendTo(phone, 'Desk PC', [fileOf('small.bin', 8 * 1024 * 1024)]);
    await pc.sees('small.bin', 'delivered', isDelivered);
    await pc.send(me, fileOf('tiny.bin', 5 * MB));
    await pc.sees('tiny.bin', 'delivered', isDelivered);
    await pc.run({ set_direct: { on: false } });
    await isOnline(phone, 1);
    const film = fileOf('film.bin', 30 * MB);
    await sendTo(phone, 'Desk PC', [film]);
    await go(phone, 'activity');
    assert.equal((await arrives('up', { pc, phone, film })).route, 'server');
    assert.equal(await routeOf(phone, 'film.bin'), 'Through your server');
    const back = fileOf('back.bin', 30 * MB);
    await pc.send(me, back);
    assert.equal((await arrives('down', { pc, phone, film: back })).route, 'server');
    assert.equal((await linksOf(phone)).made, 0);
});

for (const way of ['up', 'down']) {
    const where = way === 'up' ? 'to the PC' : 'to the phone';

    test(`${where}: turned off in the middle on either side, it goes on through the server`, async () => {
        for (const side of ['PC', 'phone']) {
            const all = await underway(way);
            if (side === 'PC') await all.pc.run({ set_direct: { on: false } });
            else {
                await all.phone.click('#settingsButton');
                await all.phone.locator('#allowsDirect').uncheck();
                await all.phone.click('#backButton');
            }
            await allClosed(all.phone);
            await hurry(all.phone);
            const { route } = await arrives(way, all);
            assert.ok(route.both, JSON.stringify(route));
            assert.match(await routeOf(all.phone, 'film.bin'), /directly, .*through your server/);
            await all.phone.context().close();
        }
    });

    test(`${where}: a connection that breaks is no error, and little is sent again`, async () => {
        const all = await underway(way);
        await all.phone.evaluate(() => window.breakLinks());
        await hurry(all.phone);
        const { retries } = await arrives(way, all);
        assert.ok(retries <= 18, `${retries} parts went again`);
    });

    test(`${where}: without a network to the server it goes on, and is delivered once the server hears of it`, async () => {
        const all = await underway(way);
        h.cut();
        await hurry(all.phone);
        if (way === 'up') await all.pc.sees('film.bin', 'all there', ({ done_bytes: done, total_bytes: total }) => done === total);
        else await until('all of it to be there', async () => /100%|Waiting/.test(await activity(all.phone, 'film.bin').innerText()));
        h.restore();
        await all.phone.evaluate(() => window.dispatchEvent(new Event('online')));
        await arrives(way, all);
    });

    test(`${where}: paused on either side, the connection is closed, and resumed it goes on with what is missing`, async () => {
        const all = await underway(way, { megabytes: 240 });
        await all.pc.run({ pause: { transfer: all.id } });
        await allClosed(all.phone);
        await h.sleep(500);
        await all.pc.run({ resume: { transfer: all.id } });
        await all.pc.sees('film.bin', 'moving again', ({ done_bytes: done, state }) => done > 60 * MB || state === 'delivered');
        await press(all.phone, 'film.bin', 'Pause');
        await allClosed(all.phone);
        await hurry(all.phone);
        await press(all.phone, 'film.bin', 'Resume');
        await arrives(way, all);
    });

    test(`${where}: canceled by the sender or declined by the other, the connection is closed at once and nothing is left`, async () => {
        for (const side of ['PC', 'phone']) {
            const all = await underway(way);
            const word = (side === 'phone') === (way === 'up') ? 'cancel' : 'decline';
            if (side === 'PC') await all.pc.run({ [word]: { transfer: all.id } });
            else {
                await press(all.phone, 'film.bin', word === 'cancel' ? 'Cancel' : 'Decline');
                const dialog = all.phone.locator('dialog[open]');
                if ((await dialog.count()) > 0) await dialog.getByRole('button', { name: 'Decline', exact: true }).click();
            }
            await allClosed(all.phone);
            await all.pc.sees('film.bin', 'over', ({ state }) => state === (word === 'cancel' ? 'canceled' : 'declined'));
            await shows(all.phone, 'film.bin', /Canceled|Declined|Turned down/);
            await until('nothing of it to be left', async () => Object.keys(own(await kept(all.phone))).length === 0);
            await all.phone.context().close();
        }
    });
}

for (const way of ['up', 'down'])
    test(`more than the server keeps goes directly ${way === 'up' ? 'to the PC' : 'to the phone'}, once both are there`, async () => {
        const { pc, phone, me } = await pcAndPhone();
        h.plop('limits', pc.username, '--waiting', '30MB');
        h.hangUp(); // each hears of it when it connects again
        await phone.reload();
        await isOnline(phone, 2);
        await until('the PC to know', async () => (await pc.look()).sending.most_bytes < 100 * MB);
        const film = fileOf('film.bin', 60 * MB);
        h.line.requests = [];
        if (way === 'up') await sendTo(phone, 'Desk PC', [film]);
        else {
            await phone.goto('about:blank');
            await pc.send(me, film);
            await pc.sees('film.bin', 'waiting', ({ stage }) => stage !== 'moving');
            await phone.goto(`${h.ORIGIN}/app`);
            await phone.locator('#tabs').waitFor();
        }
        await go(phone, 'activity');
        assert.equal((await arrives(way, { pc, phone, film })).route, 'direct');
        assert.equal(
            h.line.requests.some((r) => /^PUT .*chunks/.test(r)),
            false,
        );
    });

test('several large things both ways at once all arrive', async () => {
    const { pc, phone, me } = await pcAndPhone();
    const up = Array.from({ length: 3 }, (_, i) => fileOf(`up${i}.bin`, 40 * MB));
    const down = Array.from({ length: 3 }, (_, i) => fileOf(`down${i}.bin`, 40 * MB));
    for (const film of up) await sendTo(phone, 'Desk PC', [film]);
    for (const film of down) await pc.send(me, film);
    await go(phone, 'activity');
    for (const film of up) await arrives('up', { pc, phone, film });
    for (const film of down) await arrives('down', { pc, phone, film });
});

for (const room of ['1GB', '30MB'])
    test(`what is moved from the Inbox to the PC goes directly, and is deleted here once the PC has it (the server keeps ${room})`, async () => {
        const { pc, phone, me } = await pcAndPhone();
        const film = fileOf('film.bin', 60 * MB);
        await pc.send(me, film);
        await go(phone, 'activity');
        await arrives('down', { pc, phone, film });
        await allClosed(phone);
        h.plop('limits', pc.username, '--waiting', room);
        await phone.reload();
        await isOnline(phone, 2);
        await go(phone, 'inbox');
        await phone.click('#inboxSelect');
        await item(phone, 'film.bin').locator('.pick').click();
        await phone.click('#selectionMove');
        await phone.click('#moveYes');
        const there = await pc.sees('film.bin', 'back', ({ direction, state }) => direction === 'incoming' && state === 'delivered');
        assert.ok(wentDirectly(there.route), JSON.stringify(there.route));
        assert.equal(await hashOf(there.files[0].path), film.sha256);
        await until('nothing of it to be left', async () => Object.keys(own(await kept(phone))).length === 0);
    });

for (const seed of seeds)
    test(`pausing, breaking, turning off and losing the network in any order (seed ${seed}): all of it arrives once`, async () => {
        const pick = shuffled(seed);
        const { pc, phone, me } = await pcAndPhone();
        h.line.rate = h.line.down_rate = 4e6;
        await phone.evaluate(() => {
            window.storeDelay = window.readDelay = 100;
        });
        const films = [];
        for (let i = 0; i < 8; i++) {
            const film = fileOf(`film${i}.bin`, [60, 3, 21, 40][i && pick(4)] * MB);
            films.push({ ...film, way: i % 2 === 0 ? 'up' : 'down' });
            if (i % 2 === 0) await sendTo(phone, 'Desk PC', [film]);
            else await pc.send(me, film);
        }
        await go(phone, 'activity');
        await until('a direct connection', () => phone.evaluate(() => window.opened > 0));
        const log = [];
        let isOn = true;
        const resumePhone = async () => {
            for (const button of await phone.locator('#activityList').getByRole('button', { name: 'Resume', exact: true }).all())
                await button.evaluate((b) => b.click(), null, { timeout: 1000 }).catch(() => {});
        };
        const change = async (what, name) => {
            const { id, state } = (await pc.transfer(name)) ?? {};
            if (['sending', 'receiving'].includes(state)) await pc.run({ [what]: { transfer: id } }).catch((err) => log.push(err.message)); // it may be over by now
        };
        for (let i = 0; i < 70; i++) {
            const { name } = films[pick(films.length)];
            const what = pick(12);
            log.push(
                ['PC pauses', 'PC resumes', 'PC resumes', 'pause', 'resume', 'resume', 'broken', 'broken', 'cut', 'PC on or off', 'on or off', 'online'][what] +
                    (what < 6 ? ` ${name}` : ''),
            );
            if (what < 3) await change(what === 0 ? 'pause' : 'resume', name);
            else if (what < 6) {
                const button = activity(phone, name).getByRole('button', { name: what === 3 ? 'Pause' : 'Resume', exact: true });
                if ((await button.count()) > 0) await button.evaluate((b) => b.click(), null, { timeout: 1000 }).catch(() => {});
            } else if (what < 8) await phone.evaluate(() => window.breakLinks());
            else if (what === 8) {
                h.cut();
                await h.sleep(pick(3000));
                h.restore();
            } else if (what === 9) await pc.run({ set_direct: { on: (isOn = !isOn) } });
            else if (what === 10) await phone.evaluate(() => document.getElementById('allowsDirect').click());
            else await phone.evaluate(() => window.dispatchEvent(new Event('online')));
            await h.sleep(pick(900));
        }
        h.line.rate = h.line.down_rate = 0;
        await hurry(phone);
        try {
            for (const film of films) {
                await until(
                    `${film.name} to be delivered`,
                    async () => {
                        await resumePhone();
                        await change('resume', film.name);
                        return isDelivered(await pc.transfer(film.name));
                    },
                    3 * h.PATIENCE,
                );
                await arrives(film.way, { pc, phone, film });
            }
            assert.equal((await pc.look()).transfers.length, films.length);
        } catch (err) {
            throw new Error(
                `${err.message}\n${JSON.stringify((await pc.look()).transfers.map(({ files, state, stage, trouble, done_bytes: done }) => [files[0].name, state, stage, trouble, done]))}\n${(await phone.locator('#activityList li').allInnerTexts()).join('\n--\n')}\n${log.join(', ')}`,
                { cause: err },
            );
        }
    });
