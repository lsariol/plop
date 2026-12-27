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
const digits = (page, id) =>
    page
        .locator(id)
        .filter({ hasText: /\d{3} \d{3}/ })
        .textContent();

test('create an account with an invite: the first device', async () => {
    const page = await h.phone({ desktop: true, agent: undefined });
    await page.goto(h.ORIGIN + '/app');
    await page.click('#useInvite');
    await h.shot(page, 'desktop-create-account');
    await page.click('#passwordButton');
    await page.getByText('Enter your invite code.').waitFor();
    await page.fill('#invite', h.inviteCode().toLowerCase());
    await page.fill('#username', 'Anna.' + Date.now().toString(36));
    await page.fill('#password', 'short');
    await page.click('#passwordButton');
    await page.locator('#passwordError', { hasText: 'at least 8 characters' }).waitFor();
    await page.fill('#password', 'long enough now');
    await page.fill('#deviceName', "Anna's laptop 💻");
    await page.press('#password', 'Enter');
    await page.locator('#sendView').waitFor();
    await page.getByText("There's no other device here yet").waitFor();
    await h.shot(page, 'desktop-first-device');
    await page.click('#settingsButton');
    await page.locator('#deviceList').getByText("Anna's laptop 💻").waitFor();
    await h.shot(page, 'desktop-settings-first');
    // and stays signed in
    await page.reload();
    await page.locator('#settingsView').waitFor();
    await page.goBack();
    await page.locator('#sendView').waitFor();
});

test('a wrong invite, a taken name and a wrong password are said plainly', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.goto(h.ORIGIN + '/app');
    await page.click('#useInvite');
    await page.fill('#invite', 'ABCD-EFGH-JKMN');
    await page.fill('#username', 'someone');
    await page.fill('#password', 'long enough now');
    await page.click('#passwordButton');
    await page.getByText("That invite code isn't right").waitFor();
    await page.fill('#invite', h.inviteCode());
    await page.fill('#username', home.username);
    await page.click('#passwordButton');
    await page.getByText('That username is taken.').waitFor();
    await page.click('#usePassword');
    await page.fill('#username', home.username);
    await page.fill('#password', 'not this one');
    await page.click('#passwordButton');
    await page.getByText('Wrong username or password.').waitFor();
    await h.shot(page, 'phone-signin-error');
    await page.fill('#shortCode', 'ABCD-2345');
    await page.click('#codeButton');
    await page.getByText("That code isn't right or has expired.").waitFor();
});

test('password: waiting, then comparing the number', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.goto(h.ORIGIN + '/app');
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.fill('#deviceName', 'My phone');
    await page.click('#passwordButton');
    await page.locator('#waitingView').waitFor();
    await page.locator('#waitingId', { hasText: 'code' }).waitFor();
    await h.shot(page, 'phone-waiting');
    const pending = (await home.pc.do('devices')).find((d) => d.state === 'pending');
    assert.equal(pending.name, 'My phone');
    const there = await home.pc.do('compare', { device: pending.id });
    const here = await digits(page, '#waitingNumber');
    assert.equal(here.replace(' ', ''), there);
    await h.shot(page, 'phone-waiting-number');
    await page.click('#waitingMatch');
    await page.locator('#waitingAgreed').waitFor();
    await home.pc.do('approve', { device: pending.id });
    await page.locator('#sendView').waitFor();
    await page.locator('.destination').waitFor();
    assert.equal(await home.pc.do('trusts', { device: pending.id }), true);
    await page.fill('#message', 'after comparing');
    await page.click('#sendButton');
    assert.equal((await h.received(home.pc))[0].text, 'after comparing');
});

test('password: the other device agrees first', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.goto(h.ORIGIN + '/app');
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.click('#passwordButton');
    await page.locator('#waitingView').waitFor();
    const pending = (await home.pc.do('devices')).find((d) => d.state === 'pending');
    await home.pc.do('compare', { device: pending.id });
    await digits(page, '#waitingNumber');
    await home.pc.do('approve', { device: pending.id });
    await page.click('#waitingMatch');
    await page.locator('.destination').waitFor();
});

test('a waiting device reloaded in the middle ignores the old attempt and takes a new one', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.goto(h.ORIGIN + '/app');
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.click('#passwordButton');
    await page.locator('#waitingView').waitFor();
    const pending = (await home.pc.do('devices')).find((d) => d.state === 'pending');
    await home.pc.do('compare', { device: pending.id });
    await digits(page, '#waitingNumber');
    await page.reload();
    await page.locator('#waitingView').waitFor();
    await h.sleep(800);
    assert.equal(await page.locator('#waitingDigits').isVisible(), false);
    const there = await home.pc.do('compare', { device: pending.id });
    assert.equal((await digits(page, '#waitingNumber')).replace(' ', ''), there);
});

test('the numbers differ: not added, and signing in again works', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.goto(h.ORIGIN + '/app');
    const signIn = async () => {
        await page.fill('#username', home.username);
        await page.fill('#password', home.password);
        await page.click('#passwordButton');
        await page.locator('#waitingView').waitFor();
        return (await home.pc.do('devices')).find((d) => d.state === 'pending').id;
    };
    let id = await signIn();
    await home.pc.do('compare', { device: id });
    await digits(page, '#waitingNumber');
    await page.click('#waitingDiffer');
    await page.locator('#signInWhy', { hasText: "This device wasn't added." }).waitFor();
    await h.shot(page, 'phone-not-added');
    assert.equal(
        (await home.pc.do('devices')).some((d) => d.state === 'pending'),
        false,
    );
    id = await signIn();
    // turned away by the PC without comparing
    await home.pc.do('reject', { device: id });
    await page.locator('#signInWhy', { hasText: "This device wasn't added." }).waitFor();
    // after three attempts it has to sign in again
    id = await signIn();
    for (let i = 0; i < 3; i++) {
        await home.pc.do('compare', { device: id });
        await digits(page, '#waitingNumber');
    }
    await home.pc.do('compare', { device: id }).catch(() => {});
    await page.getByText('compared three times').waitFor();
    // Leaving revoked nothing: the account lives on.
    await signIn();
});

test('stop waiting', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.goto(h.ORIGIN + '/app');
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.click('#passwordButton');
    await page.click('#waitingStop');
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    await page.reload();
    await page.locator('#signInView').waitFor();
    assert.equal((await home.pc.do('devices')).length, 1);
});

test('with the short code from the PC', async () => {
    const home = await h.household();
    const { code } = await home.pc.do('invite');
    await home.pc.do('forget-secret');
    const page = await h.phone();
    await page.goto(h.ORIGIN + '/app');
    await page.fill('#shortCode', code.toLowerCase().replace('-', ' '));
    await page.click('#codeButton');
    await page.locator('#waitingView').waitFor();
    const pending = (await home.pc.do('devices')).find((d) => d.state === 'pending');
    await home.pc.do('compare', { device: pending.id });
    await digits(page, '#waitingNumber');
    await page.click('#waitingMatch');
    await home.pc.do('approve', { device: pending.id });
    await page.locator('.destination').waitFor();
    // a second phone can't use it
    const other = await h.phone();
    await other.goto(h.ORIGIN + '/app');
    await other.fill('#shortCode', code);
    await other.click('#codeButton');
    await other.getByText('That code was already used.').waitFor();
});

test('reset code: a new password, and nothing of the lost devices is trusted', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const code = h.resetCode(home.username);
    await page.locator('#signInView').waitFor({ timeout: 60_000 });
    await h.shot(page, 'phone-after-reset');
    await page.click('#useReset');
    await page.fill('#username', home.username);
    await page.fill('#resetCode', 'ABCD-EFGH-2345');
    await page.fill('#password', 'a brand new one');
    await page.click('#passwordButton');
    await page.getByText("don't belong together").waitFor();
    await h.shot(page, 'phone-reset');
    await page.fill('#resetCode', code);
    await page.click('#passwordButton');
    await page.locator('#sendView').waitFor();
    await page.getByText("There's no other device here yet").waitFor();
    await page.click('#settingsButton');
    await page.locator('#deviceList li').first().waitFor();
    assert.equal(await page.locator('#deviceList li').count(), 1);
});

test('a browser that signed out returns without a new approval', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.click('#settingsButton');
    await page.click('#signOut');
    await page.locator('#signInView').waitFor();
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.click('#passwordButton');
    await page.locator('.destination').first().waitFor({ state: 'attached' });
    assert.equal(await page.locator('#waitingView').isVisible(), false);
    // while signed out, another account on the same browser starts clean
    await page.click('#settingsButton');
    await page.click('#signOut');
    const other = await h.household('Other PC');
    await page.fill('#username', other.username);
    await page.fill('#password', other.password);
    await page.click('#passwordButton');
    await page.locator('#waitingView').waitFor();
});

test('a session without keys signs out', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.evaluate(
        () =>
            new Promise((r) => {
                const open = indexedDB.open('plop');
                open.onsuccess = () => {
                    const t = open.result.transaction('values', 'readwrite');
                    t.objectStore('values').delete('keys');
                    t.oncomplete = r;
                };
            }),
    );
    await page.reload();
    await page.locator('#signInView').waitFor();
    await h.sleep(500);
    const cookies = (await page.context().cookies()).filter((c) => c.name === 'plop_session' && c.value);
    assert.equal(cookies.length, 0);
});

const own = (page) =>
    page.evaluate(
        () =>
            new Promise((r) => {
                const o = indexedDB.open('plop');
                o.onsuccess = () => {
                    o.result.transaction('values').objectStore('values').get('keys').onsuccess = (e) =>
                        r(btoa(String.fromCharCode(...e.target.result.signPub)));
                };
            }),
    );
const signInWith = async (page, home, password = home.password) => {
    await page.fill('#username', home.username);
    await page.fill('#password', password);
    await page.click('#passwordButton');
};

test('removed while away: signing in again makes a new device, by itself', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const before = await own(page);
    await page.click('#settingsButton');
    await page.click('#signOut');
    const me = (await home.pc.do('devices')).find((d) => d.name === 'iPhone').id;
    await home.pc.do('revoke', { device: me });
    await signInWith(page, home);
    await page.locator('#waitingView').waitFor();
    assert.notEqual(await own(page), before);
});

test('the account was reset, and another device came first: a new device that waits', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const before = await own(page);
    await page.click('#settingsButton');
    await page.click('#signOut');
    const code = h.resetCode(home.username);
    await h.newPC('reset', { username: home.username, code, password: 'after the reset', name: 'New PC' });
    await signInWith(page, home, 'after the reset');
    await page.locator('#waitingView').waitFor();
    assert.notEqual(await own(page), before);
});

test('the account was reset, and this browser comes back first with old statements', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const before = await own(page);
    await page.click('#settingsButton');
    await page.click('#signOut');
    const code = h.resetCode(home.username);
    // someone sets the password with the code but registers no device
    await fetch(h.ORIGIN + '/api/v1/auth/reset', {
        method: 'POST',
        headers: { 'Plop-Client': 'desktop/0.1.0', 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: home.username, code, password: 'after the reset', transport: 'bearer' }),
    });
    await signInWith(page, home, 'after the reset');
    await page.locator('#settingsView, #sendView').locator('visible=true').first().waitFor();
    await page.locator('#deviceList li').first().waitFor({ state: 'attached' });
    assert.notEqual(await own(page), before);
    assert.equal(await page.locator('#deviceList li').count(), 1);
    await page.reload();
    await page.locator('#settingsView, #sendView').locator('visible=true').first().waitFor();
});

test('trusted before, and now it joins with a code: asks for another code', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.click('#settingsButton');
    await page.click('#signOut');
    const code = h.resetCode(home.username);
    const pc = await h.newPC('reset', { username: home.username, code, password: 'after the reset', name: 'New PC' });
    await page.fill('#shortCode', (await pc.do('invite')).code);
    await page.click('#codeButton');
    await page.getByText('This device has to be added to the account again, so it needs a new code.').waitFor();
    await page.fill('#shortCode', (await pc.do('invite')).code);
    await page.click('#codeButton');
    await page.locator('#waitingView').waitFor();
});
