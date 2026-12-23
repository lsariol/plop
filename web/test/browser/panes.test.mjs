import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as h from './harness.mjs';
import { item, ownId, until } from './receive.mjs';

const SECRET = 'a secret only for these tests, long enough';
const as = (page, method, path, body) => page.evaluate(async ([m, p, b]) => {
    const r = await fetch(`/api/v1${p}`, { method: m, headers: { 'Plop-Client': 'web/0.6.0', 'Content-Type': 'application/json' }, body: b && JSON.stringify(b) });
    return r.status === 204 ? null : r.json();
}, [method, path, body]);
const subscribed = async (page, name = 'iPhone') => (await as(page, 'GET', '/devices')).devices.find((d) => d.name === name).push;
const point = () => { const e = crypto.createECDH('prime256v1'); return e.generateKeys(); };

const { kind } = h;
const isChromium = kind === 'chromium';
before(() => h.setup({ serve: { push: SECRET }, whole: isChromium }));
after(h.teardown);
beforeEach(() => { h.complaints.length = 0; });
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { rate: 0, down_rate: 0, onChunk: null, onAny: null });
    assert.deepEqual(h.complaints, []);
    for (const c of h.browser.contexts()) await c.close();
});
const send = async (pc, to, content, extra = {}) => (await pc.do('send', { device: to, content: JSON.stringify(content), ...extra })).transfer;
const inFront = (page, name) => page.locator(`#${name}View:not([inert])`).waitFor();
const setHidden = (page, hidden) => page.evaluate((isHidden) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (isHidden ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
const chosen = (page) => page.evaluate(() => document.querySelector('.destination:has(input:checked) .row-title')?.textContent ?? null);

test('the panes: Send first, swiping, tapping and keys, and the draft stays', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await inFront(page, 'send');
    assert.deepEqual(await page.evaluate(() => { const p = document.querySelector('#panes'); return [Math.round(p.scrollLeft), p.clientWidth]; }), [390, 390]);
    await page.fill('#message', 'a draft');
    // As a swipe ends: the browser snaps to a pane.
    await page.evaluate(() => { document.querySelector('#panes').scrollTo({ left: 700 }); });
    await inFront(page, 'activity');
    assert.equal(await page.getAttribute('#activityTab', 'aria-selected'), 'true');
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.pane')].map((p) => p.inert)), [true, true, false]);
    await page.focus('#activityTab');
    await page.keyboard.press('ArrowLeft');
    await inFront(page, 'send');
    await page.keyboard.press('ArrowLeft');
    await inFront(page, 'inbox');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'inboxTab');
    await h.sleep(700);
    assert.equal(await page.evaluate(() => Math.round(document.querySelector('#panes').scrollLeft)), 0);
    await h.shot(page, 'phone-inbox-empty');
    // Settings and back, turning the phone, and a wide window keep the pane.
    await page.click('#settingsButton');
    await page.click('#backButton');
    await inFront(page, 'inbox');
    await page.setViewportSize({ width: 844, height: 390 });
    await h.sleep(300);
    await inFront(page, 'inbox');
    await page.setViewportSize({ width: 1280, height: 860 });
    await h.sleep(300);
    assert.equal(await page.locator('.pane:not([inert])').count(), 3);
    assert.equal(await page.locator('#tabs').isVisible(), false);
    await page.setViewportSize({ width: 390, height: 844 });
    await inFront(page, 'inbox');
    await h.pane(page, 'send');
    assert.equal(await page.inputValue('#message'), 'a draft');
    await page.reload();
    await inFront(page, 'send');
    assert.equal(await page.inputValue('#message'), 'a draft');
    await h.shot(page, 'phone-send');
});

test('a small phone with large text: nothing is wider than the screen', async () => {
    const home = await h.household('A computer with quite a long name in the office');
    const page = await h.joined(home, { viewport: { width: 320, height: 568 } });
    const me = await ownId(home);
    await send(home.pc, me, { text: `https://example.com/${'long'.repeat(60)}`, tags: ['averyveryverylongtagthatneverendsandhasnospaces12'], files: [{ name: `${'x'.repeat(120)}.txt`, size: 5 }], contents: [{ seed: 1 }] });
    await page.locator('#inboxTab .count').waitFor();
    const wide = () => page.evaluate(() => {
        const out = [];
        for (const pane of document.querySelectorAll('.pane')) {
            if (pane.scrollWidth > pane.clientWidth) out.push(`${pane.id} ${pane.scrollWidth}`);
            for (const e of pane.querySelectorAll('*')) {
                const [r, p] = [e.getBoundingClientRect(), pane.getBoundingClientRect()];
                if (r.width > 1 && (r.right > p.right + 1 || r.left < p.left - 1)) out.push(`${e.tagName} ${e.className} ${r.right - p.right}`);
            }
        }
        if (document.documentElement.scrollWidth > 320) out.push('page');
        return out;
    });
    assert.deepEqual(await wide(), []);
    for (const name of ['inbox', 'activity']) {
        await h.pane(page, name);
        await h.shot(page, `narrow-${name}-item`);
    }
    await page.evaluate(() => { document.styleSheets[0].insertRule('html { font-size: 200% !important }', document.styleSheets[0].cssRules.length); });
    await h.sleep(300);
    assert.deepEqual(await wide(), []);
    await h.pane(page, 'inbox');
    await h.shot(page, 'narrow-large-inbox', false);
    await h.pane(page, 'send');
    await h.shot(page, 'narrow-large-send', false);
});

test('unread is marked, counted on the icon, and seen once the Inbox was in front', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.addInitScript(() => {
        window.badge = [];
        navigator.setAppBadge = async (n) => { window.badge.push(n); };
        navigator.clearAppBadge = async () => { window.badge.push(0); };
    });
    await page.reload();
    const me = await ownId(home);
    await send(home.pc, me, { text: 'one' });
    await send(home.pc, me, { text: 'two' });
    await page.locator('#inboxTab .count', { hasText: '2' }).waitFor();
    assert.equal(await page.evaluate(() => window.badge.at(-1)), 2);
    await h.pane(page, 'inbox');
    await item(page, 'one').locator('.new').waitFor();
    await page.locator('#inboxTab .count').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.badge.at(-1)), 0);
    await h.pane(page, 'send');
    await h.pane(page, 'inbox');
    assert.equal(await item(page, 'one').locator('.new').isVisible(), false);
    // Not seen while the app is in the background.
    await setHidden(page, true);
    await page.evaluate(() => dispatchEvent(new Event('online')));
    await setHidden(page, false);
    await send(home.pc, me, { text: 'three' });
    await item(page, 'three').locator('.new').waitFor();
});

test('in the background it closes its connection, unless something is going on', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const me = await ownId(home);
    const online = () => page.evaluate(async () => (await (await fetch('/api/v1/devices', { headers: { 'Plop-Client': 'web/0.6.0' } })).json()).devices.find((d) => d.name === 'iPhone').online);
    await until('being online', online);
    await setHidden(page, true);
    await until('being offline', async () => !await online());
    await page.evaluate(() => dispatchEvent(new Event('online')));
    await h.sleep(500);
    assert.equal(await online(), false);
    await setHidden(page, false);
    await until('being online again', online);
    // While something is on its way it stays connected, and leaves when that's done.
    h.line.down_rate = 8e6;
    await send(home.pc, me, { files: [{ name: 'big.bin', size: 30e6 }], contents: [{ seed: 2 }] });
    await page.locator('#activityTab .count').waitFor();
    await setHidden(page, true);
    await h.sleep(500);
    assert.equal(await online(), true);
    h.line.down_rate = 0;
    await until('being offline', async () => !await online(), 30_000);
    await setHidden(page, false);
    await item(page, 'big.bin').waitFor({ state: 'attached' });
});

test('where a new send goes: the defaults, a choice for once, and an offline one stays', async () => {
    const home = await h.household('Desk');
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    await page.locator('.destination').nth(1).waitFor();
    assert.equal(await chosen(page), null);
    await page.locator('#composerHint', { hasText: 'Choose where to send this' }).waitFor();
    await page.fill('#message', 'where to?');
    await page.click('#sendButton');
    await page.locator('#composerError', { hasText: 'Choose where to send this' }).waitFor();
    await page.fill('#message', '');

    await page.click('#settingsButton');
    await page.locator('#ownDestinationLabel', { hasText: 'This phone sends to' }).waitFor();
    assert.deepEqual(await page.locator('#ownDestination option').allTextContents(), ['The same as all your devices', 'Desk', 'Laptop']);
    assert.deepEqual(await page.locator('#commonDestination option').allTextContents(), ['Ask each time', 'Desk', 'iPhone', 'Laptop']);
    await page.selectOption('#commonDestination', { label: 'Desk' });
    await page.locator('#ownDestination option', { hasText: 'The same as all your devices (Desk)' }).waitFor({ state: 'attached' });
    await page.click('#backButton');
    assert.equal(await until('the default', () => chosen(page)), 'Desk');
    await page.click('#settingsButton');
    await page.selectOption('#ownDestination', { label: 'Laptop' });
    await h.shot(page, 'phone-settings-defaults');
    await page.click('#backButton');
    await until('the own default', async () => await chosen(page) === 'Laptop');

    // Another one for once.
    await page.locator('.destination', { hasText: 'Desk' }).click();
    await page.fill('#message', 'just this once');
    await page.reload();
    await page.locator('.destination').nth(1).waitFor();
    assert.equal(await chosen(page), 'Desk');
    await page.click('#sendButton');
    assert.equal((await h.received(home.pc))[0].text, 'just this once');
    assert.equal(await chosen(page), 'Laptop');
    await page.locator('#lastSent', { hasText: 'just this once: Delivered' }).waitFor();
    await h.shot(page, 'phone-sent');

    await laptop.do('online', { online: 'no' });
    await page.locator('#composerHint', { hasText: '“Laptop” is offline. This waits, and arrives' }).waitFor();
    assert.equal(await chosen(page), 'Laptop');
    await h.shot(page, 'phone-send-offline');
    // A server that doesn't know defaults: no such settings, and the last choice stands.
    h.line.onAny = h.changing(['/api/v1/devices', '/api/v1/account'], (body) => {
        for (const part of [body, ...(body.devices ?? [])]) delete part.default_destination;
    });
    await page.reload();
    await page.locator('.destination').nth(1).waitFor();
    await page.click('#settingsButton');
    await page.locator('#deviceList li').nth(2).waitFor();
    await page.locator('#sendingSettings').waitFor({ state: 'hidden' });
    h.line.onAny = null;
});

test('a default that names a removed device counts as none', async () => {
    const home = await h.household('Desk');
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    await page.locator('.destination').nth(1).waitFor();
    await home.pc.do('revoke', { device: laptop.id });
    h.line.onAny = h.changing(['/api/v1/devices', '/api/v1/account'], (body) => {
        for (const part of [body, ...(body.devices ?? [])]) if ('default_destination' in part) part.default_destination = laptop.id;
    });
    await page.reload();
    await until('the only one left', async () => await page.locator('.destination').count() === 1 && await chosen(page) === 'Desk');
    await page.click('#settingsButton');
    await page.locator('#ownDestinationLabel', { hasText: 'This phone sends to' }).waitFor();
    assert.deepEqual(await page.locator('#ownDestination option').allTextContents(), ['The same as all your devices', 'Desk']);
    assert.deepEqual([await page.inputValue('#ownDestination'), await page.inputValue('#commonDestination')], ['', '']);
    h.line.onAny = null;
});

test('phone to phone: reachable though closed, and no file that is too big for it', async () => {
    const home = await h.household('Desk');
    const page = await h.joined(home);
    const other = await h.joined(home, { agent: h.ANDROID });
    await page.locator('.destination', { hasText: 'Android phone' }).click();
    await page.fill('#message', 'from one phone to the other');
    await page.setInputFiles('#fileInput', [{ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') }]);
    await page.click('#sendButton');
    await item(other, 'from one phone').waitFor({ state: 'attached' });
    await page.locator('#lastSent', { hasText: 'Delivered' }).waitFor();
    // Now it's closed, but takes notifications.
    await as(other, 'PUT', '/devices/self/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/other', p256dh: point().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') });
    await other.context().close();
    await page.locator('.destination', { hasText: 'Android phone' }).locator('text=/Offline|Reachable/').waitFor();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.reload();
    await page.locator('.destination', { hasText: 'Android phone' }).locator('text=Reachable').waitFor();
    await page.locator('.destination', { hasText: 'Android phone' }).click();
    await page.locator('#composerHint', { hasText: 'gets a notification' }).waitFor();
    await h.shot(page, 'phone-send-reachable');
    // Pretend a file of 501 MB.
    await page.evaluate(() => {
        const file = new File(['x'], 'film.mp4', { type: 'video/mp4' });
        Object.defineProperty(file, 'size', { value: 501e6 });
        Object.defineProperty(document.querySelector('#fileInput'), 'files', { configurable: true, get: () => [file] });
        document.querySelector('#fileInput').dispatchEvent(new Event('change'));
    });
    await page.click('#sendButton');
    await page.locator('#composerError', { hasText: '“Android phone” takes files up to 500 MB, and “film.mp4” is 501 MB.' }).waitFor();
});

/** Chromium has no push service here, so the browser's part is played by the page. */
const playPush = (publicPoint) => {
    const key = (what) => Uint8Array.from(what === 'p256dh' ? publicPoint : Array(16).fill(7)).buffer;
    let current = JSON.parse(localStorage.getItem('test-push') ?? 'null');
    const make = (s) => s && { ...s, getKey: key, unsubscribe: async () => { current = null; localStorage.removeItem('test-push'); return true; } };
    const manager = {
        getSubscription: async () => make(current),
        subscribe: async ({ applicationServerKey }) => {
            current = { endpoint: `https://fcm.googleapis.com/fcm/send/${Math.random()}`, key: [...applicationServerKey].join() };
            localStorage.setItem('test-push', JSON.stringify(current));
            return make(current);
        },
    };
    Object.defineProperty(ServiceWorkerRegistration.prototype, 'pushManager', { get: () => manager });
};
test('notifications: offered after joining, on, off, and subscribed again when needed', { skip: !isChromium }, async () => {
    const home = await h.household('Desk');
    const page = await h.phone();
    await page.context().grantPermissions(['notifications'], { origin: h.ORIGIN });
    await page.addInitScript(playPush, [...point()]);
    const sent = [];
    h.line.onAny = (req) => { if (req.url.endsWith('/self/push')) sent.push(req.method); return false; };
    const { link } = await home.pc.do('invite');
    await page.goto(h.ORIGIN + link);
    await page.locator('#iphoneHere').click();
    const offer = page.locator('#notices', { hasText: 'Hear about it' });
    await offer.waitFor();
    await h.shot(page, 'phone-offer-notifications');
    assert.equal(await subscribed(page), false);
    await offer.getByRole('button', { name: 'Turn on' }).click();
    await offer.waitFor({ state: 'hidden' });
    await until('the subscription', () => subscribed(page));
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
    await until('a new one', async () => sent.length === 2 && await subscribed(page));
    const second = await current();
    assert.notEqual(second.endpoint, first.endpoint);
    await as(page, 'DELETE', '/devices/self/push');
    await page.reload();
    await until('the same one again', async () => await subscribed(page));
    assert.equal((await current()).endpoint, second.endpoint);
    await h.stopServer();
    await h.startServer({ push: `another ${SECRET}` });
    await page.reload();
    await until('one for the new key', async () => await subscribed(page) && (await current()).key !== second.key);
    await page.locator('#notificationsButton', { hasText: 'Turn off' }).click();
    await page.locator('#notificationsButton', { hasText: 'Turn on' }).waitFor();
    assert.equal(await subscribed(page), false);
    await page.reload();
    await page.locator('#notificationsButton', { hasText: 'Turn on' }).waitFor();
    assert.equal(await subscribed(page), false);
    // A server that can't.
    await h.stopServer();
    await h.startServer();
    await page.reload();
    await page.locator('#notificationsText', { hasText: "Your server can't send notifications" }).waitFor();
    await h.stopServer();
    await h.startServer({ push: SECRET });
});

test('a push is shown with what arrived, and only looks', { skip: !isChromium }, async () => {
    const home = await h.household('Desk');
    const page = await h.joined(home);
    await page.context().grantPermissions(['notifications'], { origin: h.ORIGIN });
    const me = await ownId(home);
    const cdp = await page.context().newCDPSession(page);
    const registrations = [];
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations: r }) => registrations.push(...r));
    await cdp.send('ServiceWorker.enable');
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => 1));
    const { registrationId } = await until('the service worker', () => registrations[0]);
    const push = (data) => cdp.send('ServiceWorker.deliverPushMessage', { origin: h.ORIGIN, registrationId, data });
    const shown = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => [n.title, n.body]));
    const told = (title) => until(title, async () => (await shown()).some(([t]) => t === title) || (console.log(await shown()), false), 8_000);
    // While Plop is in front, a push leaves nothing behind.
    const early = await send(home.pc, me, { text: 'early' });
    await push(JSON.stringify({ v: 1, type: 'transfer', transfer_id: early }));
    await h.sleep(1500);
    assert.deepEqual(await shown(), []);
    // Plop is closed. Another page of the same address looks at the notifications.
    await page.goto(h.ORIGIN + '/');
    await h.sleep(500); // the browser still counts the page it just left
    const requests = h.line.requests.length;
    const photo = await send(home.pc, me, { files: [{ name: 'a.jpg', type: 'image/jpeg', size: 1000 }], contents: [{ seed: 1 }] });
    await push(JSON.stringify({ v: 1, type: 'transfer', transfer_id: photo }));
    await told('Photo from Desk');
    const files = await send(home.pc, me, { files: [{ name: 'a.txt', size: 10 }, { name: 'b.txt', size: 10 }], contents: [{ seed: 1 }, { seed: 2 }] });
    await push(JSON.stringify({ v: 1, type: 'transfer', transfer_id: files }));
    await told('2 new things from Desk');
    assert.equal((await shown()).length, 1);
    const own = h.line.requests.slice(requests).filter((r) => /\/transfers/.test(r));
    assert.deepEqual([...new Set(own.map((r) => r.split(' ')[0]))], ['GET']);
    assert.ok(!own.some((r) => /chunks/.test(r)), own.join());
    // Back in the app: everything arrives, and the notification goes once it's seen.
    await page.goto(`${h.ORIGIN}/app`);
    await page.waitForFunction(() => document.querySelectorAll('#inboxList .item').length === 3);
    assert.equal((await shown()).length, 1);
    await h.pane(page, 'inbox');
    await until('the notification to go', async () => (await shown()).length === 0);
    // Without previews, from someone unknown, or with a strange message: only that something is there.
    await page.evaluate(async () => {
        const open = indexedDB.open('plop');
        await new Promise((ok) => { open.onsuccess = ok; });
        const t = open.result.transaction('values', 'readwrite');
        t.objectStore('values').put(true, 'hidePreviews');
        await new Promise((ok) => { t.oncomplete = ok; });
        open.result.close();
    });
    await page.goto(h.ORIGIN + '/');
    await h.sleep(500); // the browser still counts the page it just left
    await push(JSON.stringify({ v: 1, type: 'transfer', transfer_id: await send(home.pc, me, { text: 'secret' }) }));
    await told('Something new from your devices');
    await push('what?');
    await told('2 new things from your devices');
});

test('from a notification to the Inbox', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.goto(`${h.ORIGIN}/app?inbox`);
    await inFront(page, 'inbox');
    assert.equal(new URL(page.url()).search, '');
    await h.pane(page, 'send');
    await page.click('#settingsButton');
    await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: 'inbox' })));
    await inFront(page, 'inbox');
});

test('photos: small pictures, opening, copying and sharing', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.addInitScript(() => {
        window.shared = [];
        navigator.canShare = () => true;
        navigator.share = async (data) => {
            if (!navigator.userActivation?.isActive && navigator.userActivation) throw new DOMException('no tap', 'NotAllowedError');
            window.shared.push({ text: data.text, files: data.files?.map((f) => [f.name, f.type, f.size]) });
        };
        window.copied = [];
        Object.defineProperty(navigator.clipboard ?? {}, 'writeText', { value: async (t) => { window.copied.push(t); } });
        Object.defineProperty(navigator.clipboard ?? {}, 'write', { value: async ([i]) => { window.copied.push((await i.getType('image/png')).size > 100); } });
    });
    await page.reload();
    const me = await ownId(home);
    const pictures = await page.evaluate(async () => {
        const all = [];
        for (let i = 0; i < 12; i++) {
            const c = document.createElement('canvas');
            [c.width, c.height] = i % 2 ? [900, 600] : [600, 1100];
            const x = c.getContext('2d');
            const g = x.createLinearGradient(0, 0, 900, 900);
            g.addColorStop(0, `hsl(${i * 30} 70% 60%)`); g.addColorStop(1, `hsl(${i * 30 + 60} 60% 30%)`);
            x.fillStyle = g; x.fillRect(0, 0, 1100, 1100);
            all.push(c.toDataURL('image/jpeg').split(',')[1]);
        }
        return all;
    });
    const files = pictures.map((data, i) => ({ name: `IMG_${i}.jpg`, type: 'image/jpeg', size: Buffer.from(data, 'base64').length }));
    await send(home.pc, me, { text: 'From Sunday', files, contents: pictures.map((data) => ({ data })) });
    await send(home.pc, me, { files: files.slice(0, 1), contents: [{ data: pictures[0] }] });
    await send(home.pc, me, { text: 'https://example.com/recipe', tags: ['recipes'] });
    await h.pane(page, 'inbox');
    const row = item(page, 'From Sunday');
    await row.waitFor();
    await row.locator('.picture img').nth(8).waitFor();
    assert.equal(await row.locator('.picture').count(), 9);
    await h.shot(page, 'phone-inbox-photos');
    await row.locator('text=Show 3 more').click();
    await row.locator('.picture img').nth(11).waitFor();
    await row.getByRole('button', { name: /^Share/ }).click();
    assert.equal((await page.evaluate(() => window.shared[0].files)).length, 12);
    await row.getByRole('button', { name: /^Copy the text/ }).click();
    await row.locator('text=Copied').waitFor();
    await row.locator('.picture').first().click();
    await page.waitForFunction(() => document.querySelector('#filePreview img')?.naturalWidth === 600);
    await h.sleep(200);
    await h.shot(page, 'phone-photo', false);
    await page.click('#fileCopy');
    await until('the copy', () => page.evaluate(() => window.copied.includes(true)));
    await page.click('#fileShare');
    assert.deepEqual(await page.evaluate(() => window.shared[1].files.map(([name, type]) => [name, type])), [['IMG_0.jpg', 'image/jpeg']]);
    await page.click('#fileClose');
    await page.locator('#filePreview img').waitFor({ state: 'detached' });
    await item(page, 'example.com').getByRole('button', { name: /^Share/ }).click();
    assert.equal(await page.evaluate(() => window.shared[2].text), 'https://example.com/recipe');
    assert.deepEqual(await page.evaluate(() => window.copied[0]), 'From Sunday');
    // Messages and files don't go into one share.
    await page.click('#inboxSelect');
    for (const words of ['From Sunday', 'example.com']) await item(page, words).locator('input').check();
    assert.equal(await page.locator('#selectionShare').isDisabled(), true);
    await item(page, 'example.com').locator('input').uncheck();
    await page.getByLabel('Select IMG_0.jpg', { exact: true }).check();
    await page.click('#selectionShare');
    assert.equal((await page.evaluate(() => window.shared[3].files)).length, 13);
});
