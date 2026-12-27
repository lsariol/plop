// Offering notifications while setting up a device, and once to those set up before. The page plays the push service.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';
import { as, playPush, point, subscribed } from './push.mjs';
import { ownId, send, until } from './receive.mjs';

const SECRET = 'a secret only for these tests, long enough';
const only = { skip: h.kind !== 'chromium' };
before(() => h.setup({ serve: { push: SECRET }, whole: h.kind === 'chromium' }));
after(h.teardown);
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { onAny: null, quiet: false });
    for (const c of h.browser.contexts()) await c.close();
});

/** What the browser answers when it's asked, and how often that was. */
const playPermission = (answer) => {
    window.asked = 0;
    let permission = sessionStorage.getItem('test-permission') ?? 'default';
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => permission });
    Notification.requestPermission = async () => {
        window.asked++;
        permission = answer;
        sessionStorage.setItem('test-permission', answer);
        return answer;
    };
};
async function phone(answer = 'granted', options = {}) {
    const page = await h.phone(options);
    await page.addInitScript(playPush, [...point()]);
    await page.addInitScript(playPermission, answer);
    return page;
}
const asked = (page) => page.evaluate(() => window.asked);
const offer = (page) => page.locator('#notifyAsk');
const card = (page) => page.locator('#notices .card', { hasText: 'Hear about it' });
const inside = (page) => page.locator('.destination:visible').first().waitFor();
const settled = async (page) => {
    await inside(page);
    await page.click('#settingsButton');
    await page.locator('#notificationsText', { hasNotText: "couldn't ask" }).waitFor();
    await page.click('#backButton');
    await inside(page);
};

async function scan(home, page) {
    const { link } = await home.pc.do('invite');
    await page.goto(h.ORIGIN + link);
    await page.locator('#iphoneHere').click();
}
async function typeCode(home, page) {
    const { code } = await home.pc.do('invite');
    await page.goto(`${h.ORIGIN}/app`);
    await page.fill('#shortCode', code);
    await page.click('#codeButton');
    await approve(home, page);
}
async function approve(home, page) {
    await page.locator('#waitingView').waitFor();
    const { id } = await until('it waits', async () => (await home.pc.do('devices')).find((d) => d.state === 'pending'));
    await home.pc.do('compare', { device: id });
    await page.click('#waitingMatch');
    await home.pc.do('approve', { device: id });
}
async function usePassword(home, page) {
    await page.goto(`${h.ORIGIN}/app`);
    await signIn(home, page);
}
async function signIn(home, page) {
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.click('#passwordButton');
    await approve(home, page);
}

for (const [way, join] of [
    ['a QR code', scan],
    ['a code', typeCode],
    ['a password', usePassword],
]) {
    test(`set up with ${way}: the last step offers them, and the browser asks only after a tap`, only, async () => {
        const home = await h.household('Desk');
        const page = await phone();
        await join(home, page);
        await offer(page).waitFor();
        assert.equal(await page.locator('#notifyTitle').innerText(), 'This phone is set up');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'notifyTitle');
        assert.equal(await page.locator('#panes').isVisible(), false);
        assert.equal(await asked(page), 0);
        if (way === 'a QR code') await h.shot(page, 'phone-notify');
        await page.click('#notifyYes');
        await inside(page);
        assert.equal(await asked(page), 1);
        await until('the subscription', () => subscribed(page));
        await page.reload();
        await settled(page);
        assert.equal(await card(page).count(), 0);
        assert.equal(await offer(page).isVisible(), false);
    });
}

test('“Not now” is never asked about again, not even after signing in again. Settings still turns them on', only, async () => {
    const home = await h.household('Desk');
    const page = await phone();
    await scan(home, page);
    await page.click('#notifyNo');
    await inside(page);
    assert.equal(await asked(page), 0);
    await send(home, await ownId(home), { text: 'something new' });
    await page.locator('#inboxTab .count').waitFor();
    for (let i = 0; i < 2; i++) {
        assert.equal(await card(page).count(), 0);
        await page.reload();
        await settled(page);
    }
    await page.click('#settingsButton');
    await page.click('#signOut');
    await page.click('#moveWithout');
    await page.click('#askYes');
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.click('#passwordButton');
    await settled(page);
    assert.equal(await card(page).count(), 0);
    await page.click('#settingsButton');
    await page.locator('#notificationsButton', { hasText: 'Turn on' }).click();
    await page.locator('#notificationsButton', { hasText: 'Turn off' }).waitFor();
    assert.equal(await subscribed(page), true);
});

test('whoever had them on is offered them when the device is added again', only, async () => {
    const home = await h.household('Desk');
    const page = await phone();
    await scan(home, page);
    await page.click('#notifyYes');
    await inside(page);
    await page.evaluate(() => localStorage.setItem('plop-offer-notifications', 'no')); // as v0.6.0 left it after turning them on
    await page.reload();
    await settled(page);
    await home.pc.do('revoke', { device: await ownId(home) });
    await page.locator('#signInView').waitFor();
    await signIn(home, page);
    await offer(page).waitFor();
});

test("the browser's question answered with no, or closed", only, async () => {
    const home = await h.household('Desk');
    const page = await phone('denied');
    await scan(home, page);
    await page.click('#notifyYes');
    await settled(page);
    assert.equal(await card(page).count(), 0);
    await page.click('#settingsButton');
    await page.locator('#notificationsText', { hasText: "They're turned off for Plop" }).waitFor();

    const other = await phone('default');
    await scan(home, other);
    await other.click('#notifyYes');
    await other.locator('#notifyError', { hasText: 'closed without an answer' }).waitFor();
    assert.equal(await offer(other).isVisible(), true);
    await other.click('#notifyNo');
    await inside(other);
});

test('a failure is told in the step, and it can be tried again', only, async () => {
    const home = await h.household('Desk');
    const page = await phone();
    await scan(home, page);
    await offer(page).waitFor();
    h.line.onAny = (req, res) => {
        if (!req.url.endsWith('/self/push')) return false;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"error":{"code":"unavailable","message":"no"}}');
        return true;
    };
    await page.click('#notifyYes');
    await page.locator('#notifyError', { hasText: "isn't available right now" }).waitFor();
    h.line.onAny = null;
    await page.click('#notifyYes');
    await inside(page);
    await until('the subscription', () => subscribed(page));
});

test('no step where they cannot work', async () => {
    const home = await h.household('Desk');
    // An iPhone that has Plop in Safari only, and a browser without them.
    const lacks = () => {
        delete window.PushManager;
    };
    for (const options of [{}, { agent: h.ANDROID }]) {
        const page = await h.phone(options);
        await page.addInitScript(lacks);
        await usePassword(home, page);
        await settled(page);
        assert.equal(await card(page).count(), 0);
        await page.context().close();
    }
    // A server that doesn't send any.
    await h.stopServer();
    await h.startServer();
    const page = await phone();
    await scan(home, page);
    await settled(page);
    assert.equal(await card(page).count(), 0);
    await h.stopServer();
    await h.startServer({ push: SECRET });
});

test('a new device gets on when the server does not say whether it can', only, async () => {
    const home = await h.household('Desk');
    const page = await phone();
    let isSilent = true;
    h.line.onAny = async (req) => {
        if (req.url !== '/api/v1/server' || !isSilent) return false;
        await until('it may answer', () => !isSilent, 60_000);
        return false;
    };
    await usePassword(home, page);
    await page.locator('#notifyWait').waitFor();
    await inside(page);
    isSilent = false;
});

test('a device set up before: a card, once, until it was answered', only, async () => {
    const home = await h.household('Desk');
    const page = await phone();
    await h.stopServer();
    await h.startServer(); // without them for now
    await scan(home, page);
    await settled(page);
    await h.stopServer();
    await h.startServer({ push: SECRET });
    await page.reload();
    await card(page).waitFor();
    await h.shot(page, 'phone-notify-card');
    await page.reload(); // looking away is no answer
    await card(page).waitFor();
    assert.equal(await asked(page), 0);
    await card(page).getByRole('button', { name: 'Not now' }).click();
    await card(page).waitFor({ state: 'detached' });
    await page.reload();
    await settled(page);
    assert.equal(await card(page).count(), 0);
});

test('on, off, and subscribed again when needed', only, async () => {
    const home = await h.household('Desk');
    const page = await phone();
    const sent = [];
    h.line.onAny = (req) => {
        if (req.url.endsWith('/self/push')) sent.push(req.method);
        return false;
    };
    await scan(home, page);
    await page.click('#notifyYes');
    await inside(page);
    const current = () => page.evaluate(() => JSON.parse(localStorage.getItem('test-push')));
    const first = await current();
    assert.deepEqual(sent, ['PUT']);
    await page.reload();
    await page.click('#settingsButton');
    await page.locator('#notificationsText', { hasText: 'tells you when something arrives' }).waitFor();
    await h.shot(page, 'phone-settings-notifications');
    assert.deepEqual(sent, ['PUT']);
    // The browser lost it, then the server forgot it, then the server has another key.
    await page.evaluate(() => localStorage.removeItem('test-push'));
    await page.reload();
    await until('a new one', async () => sent.length === 2 && (await subscribed(page)));
    const second = await current();
    assert.notEqual(second.endpoint, first.endpoint);
    await as(page, 'DELETE', '/devices/self/push');
    await page.reload();
    await until('the same one again', async () => await subscribed(page));
    assert.equal((await current()).endpoint, second.endpoint);
    await h.stopServer();
    await h.startServer({ push: `another ${SECRET}` });
    await page.reload();
    await until('one for the new key', async () => (await subscribed(page)) && (await current()).key !== second.key);
    await page.locator('#notificationsButton', { hasText: 'Turn off' }).click();
    await page.locator('#notificationsButton', { hasText: 'Turn on' }).waitFor();
    assert.equal(await subscribed(page), false);
    assert.equal(await card(page).count(), 0, 'whoever turned them off is not asked');
    await page.reload();
    await page.locator('#notificationsButton', { hasText: 'Turn on' }).waitFor();
    assert.equal(await subscribed(page), false);
    assert.equal(await card(page).count(), 0);
    // A server that can't.
    await h.stopServer();
    await h.startServer();
    await page.reload();
    await page.locator('#notificationsText', { hasText: "Your server can't send notifications" }).waitFor();
    await h.stopServer();
    await h.startServer({ push: SECRET });
});
