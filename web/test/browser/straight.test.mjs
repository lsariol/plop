// What goes straight from one browser to another in the app itself, and how it goes on when that ends.
import { after, afterEach, before, beforeEach, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as h from './harness.mjs';
import { fileOf, hashesOf, holds, isOnline, linksOf, processOf, routeOf, sendTo, shows, twoBrowsers } from './direct-app.mjs';
import { activity, go, own, kept, records, until } from './receive.mjs';

const MB = 1e6;
const test = (name, act) => nodeTest(name, { timeout: 5 * 60_000 }, act);

before(() => h.setup());
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { rate: 0, down_rate: 0, total: 0, onChunk: null, onAny: null, quiet: false, requests: [] });
    // WebKit writes this itself when the other end closes while something is being sent.
    assert.deepEqual(
        h.complaints.filter((complaint) => !complaint.endsWith('Error sending binary data through RTCDataChannel.')),
        [],
    );
    for (const c of h.browser.contexts()) await c.close();
    fs.rmSync('/tmp/files', { recursive: true, force: true });
});

/** Without looking for the button's place first, which scrolls the panes when the row is just being drawn again. */
const press = (page, words, name) => activity(page, words).getByRole('button', { name, exact: true }).dispatchEvent('click');
const uploads = () => h.line.requests.filter((r) => /^PUT .*\/chunks\/\d+$/.test(r));
const isDirect = (page) => until('a direct connection', async () => (await linksOf(page)).open > 0);
const allClosed = (page) => until('the connections to be closed', async () => (await linksOf(page)).open === 0);

/** A film on its way from one page to the other, slowly enough to do something meanwhile. */
async function underway(from, to, name, { megabytes = 160, part = /[1-9]\d%/ } = {}) {
    const film = fileOf('film.bin', megabytes * MB);
    await to.evaluate(() => {
        window.storeDelay = 400;
    });
    await sendTo(from, name, [film]);
    for (const page of [from, to]) await go(page, 'activity').catch(() => {});
    await isDirect(from);
    await shows(from, 'film.bin', part);
    await until('some of it to be there directly', async () => /^(Directly|[1-9].* directly)/.test(await routeOf(to, 'film.bin')));
    await shows(to, 'film.bin', part);
    return film;
}
const openSettings = async (page) => {
    await page.click('#settingsButton');
    await page.locator('#connections').waitFor();
};
const hurry = (page) =>
    page.evaluate(() => {
        window.storeDelay = 0;
    });

test('a phone and a laptop send each other files without the server', async () => {
    const { phone, laptop } = await twoBrowsers();
    for (const [from, to, name, sender, words] of [
        [phone, laptop, 'Laptop', 'iPhone', 'film.bin'],
        [laptop, phone, 'iPhone', 'Laptop', 'other.bin'],
    ]) {
        Object.assign(h.line, { rate: 2e6, down_rate: 2e6, requests: [] });
        const film = fileOf(words, 90 * MB);
        await sendTo(from, name, [film]);
        for (const page of [from, to]) await go(page, 'activity').catch(() => {});
        await shows(from, words, /Delivered/);
        await shows(to, words, /Received/);
        assert.ok(await holds(to, film));
        const there = [await routeOf(from, words), await routeOf(to, words)];
        // The first pieces may have been at the server before there was a connection.
        assert.match(there[0], new RegExp(`^(Directly to ${name}|\\d+ MB directly, .* through your server)$`));
        assert.match(there[1], new RegExp(`^(Directly from ${sender}|\\d+ MB directly, .* through your server)$`));
        assert.ok(uploads().length < 12, `${uploads().length} pieces went to the server`);
        await Promise.all([phone, laptop].map(allClosed));
        await h.shot(from, `phone-direct-${words[0]}`, false);
    }
});

test('small things, and a person who does not want it, never cause a connection', async () => {
    const { phone, laptop } = await twoBrowsers();
    const small = fileOf('small.bin', 8 * 1024 * 1024);
    await sendTo(phone, 'Laptop', [small], 'a few words');
    await go(phone, 'activity');
    await shows(phone, 'small.bin', /Delivered/);
    assert.deepEqual(
        [await linksOf(phone), await linksOf(laptop)],
        [
            { made: 0, open: 0 },
            { made: 0, open: 0 },
        ],
    );

    await openSettings(laptop);
    assert.equal(await laptop.locator('#allowsDirect').isChecked(), true);
    await h.shot(laptop, 'desktop-connections');
    await laptop.locator('#allowsDirect').uncheck();
    const capabilities = () =>
        phone.evaluate(
            async () =>
                (await (await fetch('/api/v1/devices', { headers: { 'Plop-Client': 'web/0.7.0' } })).json()).devices.find((d) => d.name === 'Laptop')
                    .capabilities.direct,
        );
    await until('the others to know', async () => (await capabilities()) === false);
    const film = fileOf('film.bin', 30 * MB);
    await sendTo(phone, 'Laptop', [film]);
    await go(phone, 'activity');
    await shows(phone, 'film.bin', /Delivered/);
    assert.equal(await routeOf(phone, 'film.bin'), 'Through your server');
    assert.ok(await holds(laptop, film));
    assert.deepEqual([(await linksOf(phone)).made, (await linksOf(laptop)).made], [0, 0]);

    // It's kept for this device.
    await laptop.reload();
    await laptop.locator('#connections').waitFor();
    assert.equal(await laptop.locator('#allowsDirect').isChecked(), false);
    await laptop.locator('#allowsDirect').check();
    await until('the others to know', async () => (await capabilities()) === true);
});

for (const which of ['sender', 'receiver'])
    test(`turned off by the ${which} in the middle, it goes on through the server`, async () => {
        const { phone, laptop } = await twoBrowsers();
        const film = await underway(phone, laptop, 'Laptop');
        const page = which === 'sender' ? phone : laptop;
        await openSettings(page);
        await page.locator('#allowsDirect').uncheck();
        await Promise.all([phone, laptop].map(allClosed));
        await page.click('#backButton');
        await hurry(laptop);
        await shows(phone, 'film.bin', /Delivered/);
        assert.ok(await holds(laptop, film));
        assert.match(await routeOf(phone, 'film.bin'), /directly, .*through your server/);
        assert.match(await routeOf(laptop, 'film.bin'), /directly, .*through your server/);
        assert.equal((await linksOf(phone)).made, 1);
    });

for (const which of ['sender', 'receiver'])
    test(`a connection that breaks at the ${which} is no error, and little is sent again`, async () => {
        const { phone, laptop } = await twoBrowsers();
        const film = await underway(phone, laptop, 'Laptop');
        await (which === 'sender' ? phone : laptop).evaluate(() => window.breakLinks());
        await hurry(laptop);
        await shows(phone, 'film.bin', /Delivered/);
        assert.ok(await holds(laptop, film));
        const [send] = await records(phone, 'sends');
        assert.equal(send.how.problem, null);
        assert.ok(send.how.repeated <= 18, `${send.how.repeated} parts went again`);
    });

test('without a network it goes on directly, and is delivered once the server hears of it', async () => {
    const { phone, laptop } = await twoBrowsers();
    const film = await underway(phone, laptop, 'Laptop');
    h.cut();
    await hurry(laptop);
    await until(
        'all of it to be there',
        async () => Object.values(own(await kept(laptop))).includes(film.bytes) && /100%|Waiting/.test(await activity(phone, 'film.bin').innerText()),
    );
    await h.sleep(2_000);
    h.restore();
    for (const page of [phone, laptop]) await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await shows(phone, 'film.bin', /Delivered/);
    assert.ok(await holds(laptop, film));
});

for (const which of ['sender', 'receiver'])
    test(`paused by the ${which}, the connection is closed, and resumed it goes on with what is missing`, async () => {
        const { phone, laptop } = await twoBrowsers();
        const film = await underway(phone, laptop, 'Laptop');
        const page = which === 'sender' ? phone : laptop;
        await press(page, 'film.bin', 'Pause');
        await Promise.all([phone, laptop].map(allClosed));
        await shows(page, 'film.bin', /Paused/);
        await hurry(laptop);
        if (which === 'sender') {
            const { length } = uploads();
            await h.sleep(3_000);
            assert.equal(uploads().length, length, 'nothing goes on');
        }
        await press(page, 'film.bin', 'Resume');
        await shows(phone, 'film.bin', /Delivered/);
        assert.ok(await holds(laptop, film));
    });

test('canceled, declined or sent elsewhere, the connection is closed at once and nothing is left', async () => {
    const { home, phone, laptop } = await twoBrowsers();
    for (const act of [
        () => press(phone, 'film.bin', 'Cancel'),
        async () => {
            await press(phone, 'film.bin', 'Another device');
            await phone.locator('#redirectPlaces .destination', { hasText: 'Desk PC' }).click();
            await phone.click('#redirectYes');
        },
        () => press(laptop, 'film.bin', 'Decline'),
    ]) {
        const film = await underway(phone, laptop, 'Laptop', { megabytes: 120 });
        await act();
        const confirm = laptop.getByRole('button', { name: 'Decline', exact: true });
        if ((await laptop.locator('dialog[open]').count()) > 0) await confirm.last().click();
        await Promise.all([phone, laptop].map(allClosed));
        await hurry(laptop);
        await until('nothing of it to be left', async () => Object.keys(own(await kept(laptop))).length === 0);
        await shows(laptop, 'film.bin', /Canceled|Declined/);
        await shows(phone, 'film.bin', /Canceled|Turned down|Delivered/);
        if (/Delivered/.test(await activity(phone, 'film.bin').innerText())) assert.equal((await h.received(home.pc))[0].files[0].sha256, film.sha256);
        for (const page of [phone, laptop]) await activity(page, 'film.bin').locator('.remove').click();
    }
});

test('signed out or removed, the connection is closed at once', async () => {
    const { home, phone, laptop } = await twoBrowsers();
    await underway(phone, laptop, 'Laptop');
    const { id } = (await home.pc.do('devices')).find((d) => d.name === 'Laptop');
    await home.pc.do('revoke', { device: id });
    await Promise.all([phone, laptop].map(allClosed));
    await shows(phone, 'film.bin', /That device was removed/);
    await until('nothing of it to be left', async () => Object.keys(own(await kept(laptop))).length === 0);
});

test('removed while something comes through the server, a device keeps nothing of it', async () => {
    const { home, phone, laptop } = await twoBrowsers();
    h.line.down_rate = 20e6;
    await phone.evaluate(() => document.getElementById('allowsDirect').click());
    await sendTo(phone, 'Laptop', [fileOf('film.bin', 160 * MB)]);
    await go(laptop, 'activity').catch(() => {});
    await shows(laptop, 'film.bin', /[2-9]\d%/);
    const { id } = (await home.pc.do('devices')).find((d) => d.name === 'Laptop');
    await home.pc.do('revoke', { device: id });
    await until('nothing of it to be left', async () => Object.keys(own(await kept(laptop))).length === 0);
});

for (const which of ['sender', 'receiver'])
    test(`the ${which} is closed in the middle`, async () => {
        const { phone, laptop } = await twoBrowsers();
        const film = await underway(phone, laptop, 'Laptop');
        if (which === 'sender') {
            await phone.goto('about:blank');
            await shows(laptop, 'film.bin', /Waiting|\d%/);
            await phone.goto(`${h.ORIGIN}/app`);
            await phone.locator('#tabs').waitFor();
            await go(phone, 'activity');
            await shows(phone, 'film.bin', /Plop was closed/);
            await shows(laptop, 'film.bin', /Canceled/);
            return;
        }
        await laptop.goto('about:blank');
        await shows(phone, 'film.bin', /Waiting|On its way|gets it when/);
        await laptop.goto(`${h.ORIGIN}/app`);
        await shows(phone, 'film.bin', /Delivered/);
        assert.ok(await holds(laptop, film));
        await shows(laptop, 'film.bin', /Received/);
        assert.match(await routeOf(laptop, 'film.bin'), /directly, .*through your server/);
    });

for (const which of ['sending', 'receiving'])
    test(`a phone that sleeps in the middle of ${which} goes on when it wakes`, async () => {
        const { phone, laptop } = await twoBrowsers();
        const [from, to, name] = which === 'sending' ? [phone, laptop, 'Laptop'] : [laptop, phone, 'iPhone'];
        const pid = await processOf(phone);
        const film = await underway(from, to, name);
        process.kill(pid, 'SIGSTOP');
        try {
            await allClosed(laptop);
            // What the phone misses waits for it on the server.
            if (which === 'receiving') await shows(laptop, 'film.bin', /Waiting|gets it when/);
            else await shows(laptop, 'film.bin', /\d%|Waiting/);
        } finally {
            process.kill(pid, 'SIGCONT');
        }
        await hurry(to);
        await shows(from, 'film.bin', /Delivered/);
        assert.ok(await holds(to, film));
        if (which === 'sending') assert.equal((await records(phone, 'sends'))[0].how.problem, null);
    });

/** A server whose room is taken up by other things. */
async function full(req, res) {
    req.resume();
    await new Promise((ok) => {
        req.on('end', ok);
    });
    res.writeHead(507, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'quota_full', message: 'No.' } }));
    return true;
}

test('what the server has no room for goes directly', async () => {
    const { phone, laptop } = await twoBrowsers();
    h.line.onChunk = full;
    const film = fileOf('film.bin', 60 * MB);
    await sendTo(phone, 'Laptop', [film]);
    for (const page of [phone, laptop]) await go(page, 'activity').catch(() => {});
    await shows(phone, 'film.bin', /Delivered/);
    assert.ok(await holds(laptop, film));
    assert.equal(await routeOf(phone, 'film.bin'), 'Directly to Laptop');
    assert.equal(await routeOf(laptop, 'film.bin'), 'Directly from iPhone');
});

/** Two browsers whose server keeps 30 MB for them. */
async function littleRoom() {
    const { home, phone, laptop } = await twoBrowsers();
    h.plop('limits', home.username, '--waiting', '30MB');
    for (const page of [phone, laptop]) await page.reload();
    await isOnline(phone, 2);
    return { home, phone, laptop };
}

test('more than the server keeps waits for a direct connection, and the app says so before', async () => {
    const { phone, laptop } = await littleRoom();
    const film = fileOf('film.bin', 60 * MB);
    await laptop.goto('about:blank');
    await go(phone, 'send');
    await phone.locator('#destinationList .destination', { hasText: 'Desk PC' }).click();
    await phone.setInputFiles('#fileInput', film.file);
    await phone.click('#sendButton'); // that PC can't connect directly
    await phone.locator('#composerError', { hasText: /Up to 3\d MB can be sent at once\./ }).waitFor();
    await phone.locator('#destinationList .destination', { hasText: 'Laptop' }).click();
    await phone
        .locator('#composerHint', {
            hasText:
                /Your server can keep 3\d MB\. This is larger, so it goes straight to “Laptop”, once both devices are connected\. Keep Plop open until it's sent\./,
        })
        .waitFor();
    await h.shot(phone, 'phone-direct-only', false);
    await phone.click('#sendButton');
    await go(phone, 'activity');
    await shows(phone, 'film.bin', /Waits for a direct connection to Laptop/);
    await h.shot(phone, 'phone-direct-waits', false);
    await laptop.goto(`${h.ORIGIN}/app`);
    await shows(phone, 'film.bin', /Delivered/);
    assert.ok(await holds(laptop, film));
    assert.equal(await routeOf(phone, 'film.bin'), 'Directly to Laptop');
    assert.deepEqual(uploads(), []);
});

test('more than the server keeps comes only once there is room for it here', async () => {
    const { phone, laptop } = await littleRoom();
    await phone.evaluate(() => {
        window.estimate = navigator.storage.estimate;
        navigator.storage.estimate = async () => ({ quota: 100e6, usage: 40e6 });
    });
    const film = fileOf('film.bin', 60 * MB);
    await sendTo(laptop, 'iPhone', [film]);
    await go(phone, 'activity');
    await shows(phone, 'film.bin', /No room/);
    await shows(laptop, 'film.bin', /Waits for a direct connection to iPhone/);
    assert.deepEqual(own(await kept(phone)), {});
    await phone.evaluate(() => {
        navigator.storage.estimate = window.estimate;
    });
    await activity(phone, 'film.bin').getByRole('button', { name: 'Try now' }).dispatchEvent('click');
    await shows(phone, 'film.bin', /Received/);
    assert.ok(await holds(phone, film));
    assert.deepEqual(uploads(), []);
});

test('while it waits, turning direct connections off or on is said and heeded', async () => {
    const { phone, laptop } = await littleRoom();
    const film = fileOf('film.bin', 60 * MB);
    const allow = async (page, isAllowed) => {
        await openSettings(page);
        await page.locator('#allowsDirect').setChecked(isAllowed);
        await page.click('#backButton');
    };
    await laptop.evaluate(() => {
        window.storeDelay = 400;
    });
    await sendTo(phone, 'Laptop', [film]);
    await go(phone, 'activity');
    await isDirect(phone);
    await allow(phone, false);
    await shows(phone, 'film.bin', /Turn on direct connections in Settings/);
    await allow(phone, true);
    await isDirect(phone);
    await allow(laptop, false);
    await shows(phone, 'film.bin', /Laptop takes no direct connections any more/);
    await allow(laptop, true);
    await hurry(laptop);
    await press(phone, 'film.bin', 'Send again');
    await shows(phone, 'film.bin', /Delivered/);
    assert.ok(await holds(laptop, film));
    assert.deepEqual(uploads(), []);
});

test('declined while the sender could not hear it, that shows once it is connected again', async () => {
    const { phone, laptop } = await littleRoom();
    await laptop.evaluate(() => {
        navigator.storage.estimate = async () => ({ quota: 100e6, usage: 40e6 });
    });
    await sendTo(phone, 'Laptop', [fileOf('film.bin', 60 * MB)]);
    for (const page of [phone, laptop]) await go(page, 'activity').catch(() => {});
    await shows(laptop, 'film.bin', /No room/);
    await shows(phone, 'film.bin', /Waits for a direct connection/);
    h.line.quiet = true;
    h.hangUp();
    await press(laptop, 'film.bin', 'Decline');
    await shows(laptop, 'film.bin', /Declined/);
    await until('the server to know', () =>
        phone.evaluate(async () => {
            const answer = await fetch('/api/v1/transfers?role=sender', { headers: { 'Plop-Client': 'web/0.9.0' } });
            return (await answer.json()).transfers[0].state !== 'open';
        }),
    );
    h.line.quiet = false;
    await phone.evaluate(() => window.dispatchEvent(new Event('online')));
    await shows(phone, 'film.bin', /Turned down/);
});

test('with a full server, a connection that breaks once ends nothing', async () => {
    const { phone, laptop } = await twoBrowsers();
    h.line.onChunk = full;
    await laptop.evaluate(() => {
        window.storeDelay = 300;
    });
    const film = fileOf('film.bin', 160 * MB);
    await sendTo(phone, 'Laptop', [film]);
    for (const page of [phone, laptop]) await go(page, 'activity').catch(() => {});
    await shows(phone, 'film.bin', /[5-9]\d%/);
    await laptop.evaluate(() => {
        window.breakLinks();
        window.storeDelay = 0;
    });
    await shows(phone, 'film.bin', /Delivered/);
    assert.ok(await holds(laptop, film));
    assert.equal(await routeOf(phone, 'film.bin'), 'Directly to Laptop');
});

test('several large things at once: one goes directly, the others through the server, and all arrive', async () => {
    const { phone, laptop } = await twoBrowsers();
    const films = Array.from({ length: 4 }, (_, i) => fileOf(`film${i}.bin`, 40 * MB));
    for (const film of films) await sendTo(phone, 'Laptop', [film]);
    const back = fileOf('back.bin', 60 * MB);
    await sendTo(laptop, 'iPhone', [back]);
    await go(phone, 'activity');
    for (const { name } of films) await shows(phone, name, /Delivered/);
    await shows(phone, 'back.bin', /Received/);
    const hashes = Object.values(await hashesOf(laptop));
    for (const film of films) assert.ok(hashes.includes(film.sha256));
    assert.ok(await holds(phone, back));
});
