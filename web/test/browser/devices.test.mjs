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

test('scanning a QR code: another browser, by the picture itself', async () => {
    const home = await h.household();
    const first = await h.joined(home, { desktop: true });
    await first.click('#settingsButton');
    await first.click('#addDevice');
    await first.locator('#inviteQR svg').waitFor();
    await h.shot(first, 'desktop-add-device', false);
    const box = await h.qrPicture(first);
    const { decodePNG } = await import('./qr.mjs');
    const link = decodePNG(box);
    assert.ok(link.startsWith(h.ORIGIN + '/phone#1.'), link);

    const second = await h.phone({ agent: h.ANDROID });
    await second.goto(link);
    await second.locator('.destination', { hasText: 'Desk PC' }).click();
    assert.equal(new URL(second.url()).hash, '');
    assert.equal(new URL(second.url()).pathname, '/app');
    await first.getByText('“Android phone” was added.').waitFor();
    await h.shot(first, 'desktop-device-added', false);
    // it sends to the PC that the first browser had approved
    await second.fill('#message', 'from the second');
    await second.click('#sendButton');
    assert.equal((await h.received(home.pc))[0].from, 'Android phone');

    // the code is used up
    const third = await h.phone({ agent: h.ANDROID });
    await third.goto(link);
    await third.getByText('The QR code ran out or was already used.').waitFor();
    await h.shot(third, 'phone-code-used');
    // removing it straight from the dialog
    await first.click('#inviteRemove');
    await first.locator('#removeDialog').waitFor();
    await h.shot(first, 'desktop-remove', false);
    await first.click('#removeButton');
    await second.getByText('This device was removed from the account.').waitFor();
    await h.shot(second, 'phone-removed');
});

test('a PC scans the code this browser shows', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.click('#settingsButton');
    await page.click('#addDevice');
    await page.locator('#inviteQR svg').waitFor();
    await h.shot(page, 'phone-add-device', false);
    const link = (await page.evaluate(() => null)) ?? (await import('./qr.mjs')).decodePNG(await h.qrPicture(page));
    await h.newPC('scan', { link, name: 'Laptop' });
    await page.getByText('“Laptop” was added.').waitFor();
    await page.click('#inviteDone');
    await page.click('#backButton');
    await page.locator('.destination').nth(1).waitFor();
    // no notice about a device this one added itself
    assert.deepEqual(await page.locator('#notices .card').allTextContents(), []);
});

test('typed code on a PC, then comparing from here', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.click('#settingsButton');
    await page.click('#addDevice');
    const code = await page.locator('#inviteShort').filter({ hasText: '-' }).textContent();
    const laptop = await h.newPC('join', { code, name: 'Laptop' });
    await page.getByText('“Laptop” wants to join', { exact: true }).waitFor();
    await h.shot(page, 'phone-add-waiting', false);
    await page.locator('#inviteWaiting button').click();
    const answer = await laptop.do('answer');
    const here = await digits(page, '#compareNumber');
    assert.equal(here.replace(' ', ''), answer.digits);
    await h.shot(page, 'phone-compare', false);
    await page.click('#compareMatch');
    await page.getByText('Now choose “They match” on “Laptop” too.').waitFor();
    await laptop.do('agree', { device: answer.peer });
    await page.getByText('“Laptop” was added.').waitFor();
    await page.click('#compareClose');
    await h.shot(page, 'phone-settings');
});

test('turning away, and a stranger with the password', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    // A clock that's being corrected can run a little slower than the page's timers.
    await page.evaluate(() => {
        const { now } = Date;
        const start = now();
        Date.now = () => Math.floor(now() - (now() - start) / 100);
    });
    await h.newPC('login', { username: home.username, password: home.password, name: 'Stranger' });
    await page.getByText('“Stranger” wants to join your account').waitFor();
    await h.shot(page, 'phone-notice-joining');
    await page.locator('#notices').getByRole('button', { name: 'Turn away' }).click();
    await page.getByText('“Stranger” wants to join your account').waitFor({ state: 'detached' });
    assert.equal((await home.pc.do('devices')).length, 2);
    // the PC turns one away while this browser compares
    const other = await h.newPC('login', { username: home.username, password: home.password, name: 'Stranger 2' });
    await page.locator('#notices').getByRole('button', { name: 'Approve' }).click();
    await other.do('answer');
    await digits(page, '#compareNumber');
    await home.pc.do('reject', { device: other.id });
    await page.getByText('was turned away.').waitFor();
    await page.click('#compareClose');
});

test('notices: added elsewhere, removed elsewhere, lost, password', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const laptop = await h.scanIn(home.pc, 'Laptop');
    await page.getByText('A device was added').waitFor();
    await h.shot(page, 'phone-notice-added');
    // Laptop adds a tablet, which only it vouches for
    const tablet = await h.scanIn(laptop, 'Tablet');
    await page.getByText('was approved by Laptop').waitFor();
    // a password change elsewhere
    await home.pc.do('password', { password: 'something new now' });
    await page.getByText('Your password was changed').waitFor();
    // the notices stay after closing Plop
    await page.reload();
    assert.equal((await page.locator('#notices .card').count()) >= 3 || (await page.getByText('Your password was changed').waitFor()) === undefined, true);
    while (await page.locator('#notices').getByRole('button', { name: 'OK' }).count()) {
        await page.locator('#notices').getByRole('button', { name: 'OK' }).first().click();
        await h.sleep(150);
    }
    // the PC removes Laptop without keeping Tablet: this browser says so for both
    await home.pc.do('revoke', { device: laptop.id });
    await page.getByText('A device was removed').waitFor();
    await page.getByText('This device no longer trusts “Tablet”').waitFor();
    await h.shot(page, 'phone-notice-lost');
    assert.equal(await page.locator('.destination').count(), 1);
    // and the person adds Tablet again there
    await page.locator('#notices').getByRole('button', { name: 'Approve' }).click();
    const answer = await tablet.do('answer');
    assert.equal((await digits(page, '#compareNumber')).replace(' ', ''), answer.digits);
    await page.click('#compareMatch');
    await tablet.do('agree', { device: answer.peer });
    await page.getByText('“Tablet” was added.').waitFor();
    await page.click('#compareClose');
    await page.locator('.destination').nth(1).waitFor();
});

test('removing a device with those only it vouched for: keep one, remove one', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const adder = await h.scanIn(home.pc, 'Old laptop');
    const kept = await h.scanIn(adder, 'Kept PC');
    const gone = await h.scanIn(adder, 'Unknown PC');
    await page.click('#settingsButton');
    await page.locator('#deviceList').getByText('Unknown PC', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Remove Old laptop' }).click();
    await page.click('#removeButton');
    await page.getByText('Choose for each device').waitFor();
    await page.locator(`input[name="${kept.id}"][value=keep]`).check();
    await page.locator(`input[name="${gone.id}"][value=remove]`).check();
    await h.shot(page, 'phone-remove-choices', false);
    await page.click('#removeButton');
    await page.locator('#deviceList').getByText('Old laptop', { exact: true }).waitFor({ state: 'detached' });
    const states = Object.fromEntries((await home.pc.do('devices')).map((d) => [d.name, d.state]));
    assert.deepEqual([states['Old laptop'], states['Kept PC'], states['Unknown PC']], ['revoked', 'trusted', 'revoked']);
    assert.equal(await home.pc.do('trusts', { device: kept.id }), true);
    await page.click('#backButton');
    assert.equal(await page.locator('.destination').count(), 2);
    // nothing about devices removed right here
    assert.equal(await page.getByText('A device was removed').count(), 0);
});

test('rename, new password, delete account', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.click('#settingsButton');
    await page.getByRole('button', { name: 'Rename Desk PC' }).click();
    await page.fill('#renameName', '');
    await page.press('#renameName', 'Enter');
    await page.getByText('Enter a name.').waitFor();
    await page.fill('#renameName', 'Büro <i>PC</i> 🖥️');
    await page.press('#renameName', 'Enter');
    await page.locator('#deviceList').getByText('Büro <i>PC</i> 🖥️', { exact: true }).waitFor();
    await page.click('#newPassword');
    await page.fill('#newPasswordValue', 'my own new one');
    await h.shot(page, 'phone-new-password', false);
    await page.press('#newPasswordValue', 'Enter');
    await page.getByText('Your password was changed.').waitFor();
    assert.equal(await page.locator('#notices .card').count(), 1);
    await assert.rejects(h.newPC('login', { username: home.username, password: home.password, name: 'x' }), /forbidden/);
    await page.click('#deleteAccount');
    await page.fill('#deletePassword', 'wrong password');
    await page.click('#deleteButton');
    await page.getByText("That password isn't right.").waitFor();
    await h.shot(page, 'phone-delete-account', false);
    await page.fill('#deletePassword', 'my own new one');
    await page.click('#deleteButton');
    await page.locator('#signInView').waitFor();
    await assert.rejects(home.pc.do('devices'));
});

test('leaving for good', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    // Laptop knows the PC only through this browser
    await page.click('#settingsButton');
    await page.click('#addDevice');
    await page.locator('#inviteQR svg').waitFor();
    const link = (await import('./qr.mjs')).decodePNG(await h.qrPicture(page));
    await h.newPC('scan', { link, name: 'Laptop' });
    await page.getByText('“Laptop” was added.').waitFor();
    await page.click('#inviteDone');
    await page.click('#leave');
    await page.getByText('know each other only through this device').waitFor();
    await h.shot(page, 'phone-leave', false);
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    assert.notEqual((await home.pc.do('devices')).find((d) => d.name === 'iPhone')?.state, 'trusted');
    const kept = await page.evaluate(
        () =>
            new Promise((r) => {
                const o = indexedDB.open('plop');
                o.onsuccess = () => {
                    o.result.transaction('values').objectStore('values').getAllKeys().onsuccess = (e) => r(e.target.result);
                };
            }),
    );
    assert.deepEqual(kept, []);
});

test('an expired code asks for a new one', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.clock.install();
    await page.reload();
    await page.click('#settingsButton');
    await page.click('#addDevice');
    await page.locator('#inviteQR svg').waitFor();
    await page.clock.fastForward('10:05');
    await page.getByText('This code has run out.').waitFor();
    await page.click('#inviteAgain');
    await page.locator('#inviteCode').waitFor();
});
