import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';

before(() => h.setup());
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    assert.deepEqual(h.complaints, []);
    for (const c of h.browser.contexts()) await c.close();
});
/** What the home-screen app is: a browser with storage of its own that says it's installed. */
const icon = async () => {
    const page = await h.phone();
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
    return page;
};
const used = 'The QR code ran out or was already used.';

test('iPhone: the icon takes the code along and joins by itself', async () => {
    const home = await h.household();
    const { link } = await home.pc.do('invite');
    const code = link.split('#')[1];
    const page = await h.phone();
    h.line.requests.length = 0;
    await page.goto(h.ORIGIN + link);
    await page.getByText('It signs in by itself.').waitFor();
    assert.equal(page.url(), `${h.ORIGIN}/app#${code}`);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('link[rel=manifest]')].map((l) => l.getAttribute('href'))), [
        '/static/manifest-setup.json',
    ]);
    await h.shot(page, 'phone-steps');
    await page.reload();
    await page.getByText('It signs in by itself.').waitFor();
    assert.equal(page.url(), `${h.ORIGIN}/app#${code}`);
    await h.sleep(500);
    // nothing was used up, and the secret never left
    assert.equal(
        h.line.requests.some((r) => r.includes('/api/') || r.includes(code) || r.includes(code.split('.')[2])),
        false,
        h.line.requests.join('\n'),
    );
    assert.equal((await home.pc.do('devices')).length, 1);

    const app = await icon();
    await app.goto(page.url());
    await app.locator('.destination').waitFor();
    assert.equal(app.url(), h.ORIGIN + '/app');
    // the icon opens with the used code from now on
    for (let i = 0; i < 2; i++) {
        await app.goto('about:blank');
        await app.goto(`${h.ORIGIN}/app#${code}`);
        await app.locator('.destination').waitFor();
        await h.sleep(300);
        assert.equal(await app.getByText('already in your account').count(), 0);
    }
    // someone else's icon with the same code
    const again = await icon();
    await again.goto(`${h.ORIGIN}/app#${code}`);
    await again.getByText(used).waitFor();
    await h.shot(again, 'phone-ran-out');
    await again.fill('#shortCode', (await home.pc.do('invite')).code);
    await again.click('#codeButton');
    await again.locator('#waitingView').waitFor();
});

test('iPhone: an icon with the address that was scanned joins too', async () => {
    const home = await h.household();
    const app = await icon();
    await app.goto(h.ORIGIN + (await home.pc.do('invite')).link);
    await app.locator('.destination').waitFor();
});

test('the icon opened without a connection: another try', async () => {
    const home = await h.household();
    const { link } = await home.pc.do('invite');
    const app = await icon();
    let away = true;
    let letGo;
    const isSeen = new Promise((ok) => {
        letGo = ok;
    });
    // not with app.route: WebKit's service worker passes it by
    h.line.onAny = async (req) => {
        if (!req.url.endsWith('/auth/join')) return false;
        if (away) req.socket.destroy();
        else await isSeen;
        return away;
    };
    await app.goto(`${h.ORIGIN}/app#${link.split('#')[1]}`);
    await app.getByRole('button', { name: 'Try again' }).waitFor();
    await h.shot(app, 'phone-try-again');
    away = false;
    await app.getByRole('button', { name: 'Try again' }).click();
    await app.getByText('Setting up Plop').waitFor();
    assert.equal(await app.locator('#signInView input:visible').count(), 0);
    await h.shot(app, 'phone-joining');
    letGo();
    await app.locator('.destination').waitFor();
});

test('iPhone: use it in this browser instead', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.goto(h.ORIGIN + (await home.pc.do('invite')).link);
    await page.click('#iphoneHere');
    await page.locator('.destination').waitFor();
    assert.equal(page.url(), h.ORIGIN + '/app');
    // scanning another code later changes nothing
    const { link } = await home.pc.do('invite');
    await page.goto(h.ORIGIN + link);
    await page.click('#iphoneHere');
    await page.getByText('This device is already in your account').waitFor();
});

test('no code in the address', async () => {
    const page = await h.phone();
    await page.goto(h.ORIGIN + '/phone');
    await page.getByText('Add Plop to your home screen').waitFor();
    assert.equal(await page.locator('#iphoneTime').isVisible(), false);
    assert.match(await page.locator('#lastStep').textContent(), /^There, type the code from your PC/);
    assert.equal(await page.evaluate(() => document.querySelector('link[rel=manifest]').getAttribute('href')), '/static/manifest.json');
    await h.shot(page, 'phone-steps-no-code');
    const android = await h.phone({ agent: h.ANDROID });
    await android.goto(h.ORIGIN + '/phone#garbage');
    await android.locator('#androidSteps').waitFor();
    await h.shot(android, 'android-no-code');
});

test('a computer', async () => {
    const page = await h.phone({ desktop: true });
    const home = await h.household();
    await page.goto(h.ORIGIN + (await home.pc.do('invite')).link);
    await page.getByText('This page is for your phone').waitFor();
    await h.shot(page, 'desktop-phone-page');
    await page.getByText('Use Plop on this computer').click();
    await page.locator('#signInView').waitFor();
});

test('Android: joins at once, then offers installing', async () => {
    const home = await h.household();
    const page = await h.phone({ agent: h.ANDROID });
    await page.goto(h.ORIGIN + (await home.pc.do('invite')).link);
    await page.locator('.destination').waitFor();
    await page.getByText("Open your browser's menu").waitFor();
    await h.shot(page, 'android-install');
    await page.evaluate(() => {
        const event = new Event('beforeinstallprompt');
        event.prompt = () => {
            window.prompted = true;
            return Promise.resolve();
        };
        window.dispatchEvent(event);
    });
    await page.getByRole('button', { name: 'Install' }).click();
    assert.equal(await page.evaluate(() => window.prompted), true);
    await page.getByText('Put Plop on your home screen').waitFor({ state: 'detached' });
    await page.reload();
    await page.locator('.destination').waitFor();
    assert.equal(await page.getByText('Put Plop on your home screen').count(), 0);
});

test('a code that belongs to another device than it says is not used', async () => {
    const home = await h.household();
    const { link } = await home.pc.do('invite');
    await home.pc.do('forget-secret');
    const parts = link.split('.');
    parts[3] = 'AAAAAAAAAAAAAAAAAAAAAA';
    const page = await h.phone({ agent: h.ANDROID });
    await page.goto(h.ORIGIN + parts.join('.'));
    await page.getByText("The QR code doesn't match the device that made it").waitFor();
    assert.equal((await home.pc.do('devices')).find((d) => d.name === 'Android phone').state, 'pending');
});

test('the PC closed its code: waiting, then comparing still works', async () => {
    const home = await h.household();
    const { link } = await home.pc.do('invite');
    await home.pc.do('forget-secret');
    const page = await h.phone({ agent: h.ANDROID });
    await page.goto(h.ORIGIN + link);
    await page.getByText('Finishing up.').waitFor();
    await h.shot(page, 'phone-finishing');
    await page.reload();
    await page.getByText('Finishing up.').waitFor();
    const { id } = (await home.pc.do('devices')).find((d) => d.state === 'pending');
    await home.pc.do('compare', { device: id });
    await page.click('#waitingMatch');
    await home.pc.do('approve', { device: id });
    await page.locator('.destination').waitFor();
});
