// A removed phone that was asked to keep what it had received.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';
import { go, item, kept, own, ownId, records, send, until } from './receive.mjs';

before(() => h.setup());
after(h.teardown);
afterEach(async () => {
    h.restore();
    h.line.onAny = null;
    h.line.down_rate = 0;
    for (const c of h.browser.contexts()) await c.close();
});

const FILE = { name: 'a.bin', size: 1000 };
const received = (page) => records(page, 'received');
const files = async (page) => Object.keys(own(await kept(page))).length;
const removed = (page) => page.getByText('This device was removed from the account.').waitFor();
const here = (page, words) => page.locator('#keptText', { hasText: words }).waitFor();

/** A phone with one thing in its Inbox, and its ID. */
async function phoneWithOne() {
    const home = await h.household();
    const page = await h.joined(home);
    const id = await ownId(home);
    await send(home, id, { text: 'just here', tags: ['work'], files: [FILE] });
    await go(page, 'inbox');
    await item(page, 'just here').waitFor();
    return { home, page, id };
}

async function signInAsNew(page) {
    await page.click('#useInvite');
    await page.fill('#invite', h.inviteCode());
    await page.fill('#username', `next${Date.now().toString(36)}`);
    await page.fill('#password', 'correct horse battery');
    await page.click('#passwordButton');
}

test('whoever removes a phone chooses, and what it kept can be looked at and erased without an account', async () => {
    const { home, page, id } = await phoneWithOne();
    await send(home, id, { text: 'a second' });
    await item(page, 'a second').waitFor();
    const desktop = await h.joined(home, { desktop: true });
    await desktop.click('#settingsButton');
    const remove = desktop.getByRole('button', { name: 'Remove iPhone' });
    await remove.click();
    assert.equal(await desktop.locator('[name=inbox][value=erase]').isChecked(), true, 'erasing is what happens unless something else is chosen');
    await h.shot(desktop, 'remove-choice', false);
    await desktop.getByText('Keep it there').click();
    await desktop.click('#removeButton');

    await removed(page);
    await here(page, '2 things this device received are still here');
    assert.doesNotMatch(await page.locator('#signInView').innerText(), /erased/);
    for (const store of ['values', 'sends']) {
        await until('its keys to be gone', async () => !JSON.stringify(await records(page, store)).includes('signPub'));
    }
    await h.shot(page, 'phone-kept');
    await page.reload();
    await here(page, '2 things');
    await page.click('#keptShow');
    await item(page, 'just here').waitFor();
    assert.equal(await page.locator('#tabs').isVisible(), false);
    assert.equal(await page.locator('#sendView').isVisible(), false);
    assert.match(await item(page, 'just here').innerText(), /a\.bin/);
    await item(page, 'just here').getByRole('button', { name: /^Save/ }).waitFor();
    await h.shot(page, 'phone-kept-inbox');
    await item(page, 'a second')
        .getByRole('button', { name: /^Delete/ })
        .click();
    await page.click('#askYes');
    await item(page, 'a second').waitFor({ state: 'detached' });
    await page.click('#backButton');
    await here(page, '1 thing this device received is still here');
    await page.click('#keptShow');
    await page.click('#keptErase');
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    assert.equal(await page.locator('#keptHere').isVisible(), false);
    assert.equal(await files(page), 0);
});

test('added to the same account again, everything is back, and the next removal decides anew', async () => {
    const { home, page, id } = await phoneWithOne();
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await here(page, '1 thing');
    await h.joinByPassword(home, page);
    await go(page, 'inbox');
    await item(page, 'just here').waitFor();
    assert.equal(await page.locator('#keptIntro').isVisible(), false);
    const again = await ownId(home);
    assert.notEqual(again, id);
    await send(home, again, { text: 'later', files: [FILE] });
    await item(page, 'later').waitFor();
    await page.reload();
    await page.locator('#sendView').waitFor();
    await go(page, 'inbox');
    await item(page, 'later').waitFor();
    assert.equal(await page.locator('#inboxList .item').count(), 2);
    assert.equal(await files(page), 2);
    await home.pc.do('revoke', { device: again });
    await page.getByText("What was in Plop's Inbox here was erased.").waitFor();
    await until('nothing left', async () => (await received(page)).length === 0 && (await files(page)) === 0);
});

test('the sign-in form of a removed device that keeps its Inbox is there at once, and does not move under a finger', async () => {
    const { home, page, id } = await phoneWithOne();
    await page.evaluate(() => {
        const shown = (window.shown = []);
        const text = (id) => {
            const e = document.getElementById(id);
            return e.hidden ? '' : e.textContent.trim();
        };
        new MutationObserver(() => {
            if (document.getElementById('signInView').hidden) return;
            const now = `${text('signInWhy')} ${text('keptText') && !document.getElementById('keptHere').hidden ? text('keptText') : ''}`;
            if (shown.at(-1) !== now) shown.push(now);
        }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await removed(page);
    await until('its keys to be gone', async () => (await records(page, 'values')).length === 1);
    const shown = await page.evaluate(() => window.shown);
    assert.equal(shown.length, 1, shown.join(' | '));
    assert.match(shown[0], /was removed from the account\..* 1 thing this device received is still here/);
});

test('another account erases what was kept, after a warning with a way back', async () => {
    const { home, page, id } = await phoneWithOne();
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await here(page, '1 thing');
    await signInAsNew(page);
    await page.locator('#askText', { hasText: 'still has 1 thing from another account' }).waitFor();
    await page.locator('#askDialog [value=no]').click();
    await page.getByText('nothing was erased').waitFor();
    assert.equal(await files(page), 1);

    // An existing account says whose it is only once it's signed in.
    const other = await h.household();
    const { code } = await other.pc.do('invite');
    await page.fill('#shortCode', code);
    await page.click('#codeButton');
    await page.locator('#askText', { hasText: 'still has 1 thing' }).waitFor();
    await page.locator('#askDialog [value=no]').click();
    await page.locator('#codeError', { hasText: 'nothing was erased' }).waitFor();
    await page.reload();
    await here(page, '1 thing');
    assert.equal((await other.pc.do('devices')).length, 1, 'nothing was registered');

    await signInAsNew(page);
    await page.click('#askYes');
    await page.locator('#sendView').waitFor();
    assert.equal((await received(page)).length, 0);
    assert.equal(await files(page), 0);
});

test('a download that was underway is dropped, not shown', async () => {
    const { home, page, id } = await phoneWithOne();
    h.line.down_rate = 300_000;
    await send(home, id, { text: 'half of it', files: [{ name: 'big.bin', size: 9_000_000 }] });
    await until('underway', async () => (await received(page)).some((r) => r.state === 'receiving'));
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await here(page, '1 thing');
    await until('only what was whole', async () => (await received(page)).length === 1 && (await files(page)) === 1);
    await page.click('#keptShow');
    await item(page, 'just here').waitFor();
    assert.equal(await page.locator('#inboxList .item').count(), 1);
    assert.equal(await page.locator('#inboxComing').isVisible(), false);
});

test('removed while Plop was closed, or signed out: the choice still counts', async () => {
    const { home, page, id } = await phoneWithOne();
    const context = page.context();
    await page.close();
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    const next = await context.newPage();
    await next.goto(`${h.ORIGIN}/app`);
    await here(next, '1 thing');
    assert.equal(await files(next), 1);
});

test("a device that can't ask whether its Inbox stays erases nothing until it can", async () => {
    const { home, page, id } = await phoneWithOne();
    h.line.onAny = async (req, res) => {
        if (!req.url.startsWith('/api/v1/devices')) return false;
        res.writeHead(503).end();
        return true;
    };
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await until('it asked', async () => h.line.requests.some((r) => r === 'GET /api/v1/devices'));
    await h.sleep(1500);
    assert.equal(await files(page), 1);
    h.line.onAny = null;
    await here(page, '1 thing');
    assert.equal(await files(page), 1);
});

test('removing a device takes others with it: the choice is for all of them', async () => {
    const home = await h.household();
    const phone = await h.joined(home);
    const first = await ownId(home);
    await send(home, first, { text: 'on the phone' });
    await go(phone, 'inbox');
    await item(phone, 'on the phone').waitFor();
    // The desktop browser is let in by the phone's PC, and the PC goes.
    const desktop = await h.joined(home, { desktop: true });
    await desktop.click('#settingsButton');
    await desktop.getByRole('button', { name: 'Remove Desk PC' }).click();
    const inbox = desktop.locator('#removeInbox');
    assert.equal(await inbox.isVisible(), false);
    const lost = desktop.locator('#removeChoices fieldset', { hasText: 'iPhone' });
    await lost.getByText('Remove too').click();
    await inbox.getByText('What should happen to the Inbox of “iPhone').waitFor();
    await inbox.getByText('Keep it there').click();
    await desktop.click('#removeButton');
    await here(phone, '1 thing');
});

test('whoever removed it changes their mind: what stayed is erased once Plop is opened or used there again', async () => {
    const { home, page, id } = await phoneWithOne();
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await here(page, '1 thing');
    await page.reload();
    await here(page, '1 thing');
    await h.sleep(500);
    assert.equal(await files(page), 1, 'asked again, it still stays');
    await home.pc.do('revoke', { device: id });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByText("What was in Plop's Inbox here was erased.").waitFor();
    await until('nothing left', async () => (await received(page)).length === 0 && (await files(page)) === 0);
});

test('a phone added again keeps what it had, whatever is said about the device it was before', async () => {
    const { home, page, id } = await phoneWithOne();
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await here(page, '1 thing');
    await h.joinByPassword(home, page);
    await home.pc.do('revoke', { device: id });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await h.sleep(1000);
    assert.equal(await files(page), 1);
    await go(page, 'inbox');
    await item(page, 'just here').waitFor();
});

test('a lost answer, then another choice: all that were removed erase', async () => {
    const home = await h.household();
    const first = await h.joined(home);
    const id = await ownId(home);
    await send(home, id, { text: 'on the phone' });
    await go(first, 'inbox');
    await item(first, 'on the phone').waitFor();
    const desktop = await h.joined(home, { desktop: true });
    await desktop.click('#settingsButton');
    await desktop.getByRole('button', { name: 'Remove Desk PC' }).click();
    await desktop.locator('#removeChoices fieldset', { hasText: 'iPhone' }).getByText('Remove too').click();
    await desktop.getByText('Keep it there').click();
    h.line.onAny = async (req, res) => {
        if (req.method !== 'POST' || !req.url.endsWith('/devices/statements')) return false;
        h.line.onAny = null;
        const parts = [];
        for await (const part of req) parts.push(part);
        const { cookie, 'plop-client': client } = req.headers;
        await fetch(`http://127.0.0.1:${h.PORT + 1}${req.url}`, {
            method: 'POST',
            body: Buffer.concat(parts),
            headers: { cookie, 'plop-client': client, 'content-type': 'application/json' },
        });
        res.writeHead(502).end();
        return true;
    };
    await desktop.click('#removeButton');
    await desktop.locator('#removeError', { hasText: "isn't available right now" }).waitFor();
    await here(first, '1 thing');
    await desktop.getByText('Erase its Inbox').click();
    await desktop.click('#removeButton');
    await desktop.locator('#removeDialog').waitFor({ state: 'hidden' });
    await first.reload();
    await first.getByText("What was in Plop's Inbox here was erased.").waitFor();
});

test("a server that doesn't know the choice: it isn't offered, and the text says what happens", async () => {
    const home = await h.household();
    await h.joined(home);
    h.line.onAny = h.changing(['/api/v1/server'], (body) => {
        body.features = ['direct', 'push'];
    });
    const desktop = await h.joined(home, { desktop: true });
    await desktop.click('#settingsButton');
    await desktop.getByRole('button', { name: 'Remove iPhone' }).click();
    await desktop.getByText("What's still in Plop's Inbox there is erased when Plop next opens there").waitFor();
    assert.equal(await desktop.locator('#removeInbox').isVisible(), false);
});

/** The person whose account was reset with a code on a new PC, for joinByPassword. */
async function resetElsewhere(home) {
    const password = 'after the reset';
    const code = h.resetCode(home.username);
    return { ...home, password, pc: await h.newPC('reset', { username: home.username, code, password, name: 'New PC' }) };
}

test('the account was reset from another device: signing in here again keeps the Inbox, and shows it once approved', async () => {
    const { home, page } = await phoneWithOne();
    const after = await resetElsewhere(home);
    await page.locator('#signInTitle', { hasText: 'Sign in again' }).waitFor({ timeout: 60_000 });
    assert.doesNotMatch(await page.locator('#signInWhy').innerText(), /approved/);
    await page.fill('#username', after.username);
    await page.fill('#password', after.password);
    await page.click('#passwordButton');
    await page.locator('#waitingKept', { hasText: "1 thing this device received comes back to the Inbox once it's approved" }).waitFor();
    await h.shot(page, 'phone-waiting-kept');
    assert.equal(await page.getByText('just here').isVisible(), false);
    assert.equal(await files(page), 1);
    await page.click('#waitingStop');
    await page.click('#askYes');
    await here(page, '1 thing');
    await h.joinByPassword(after, page);
    await go(page, 'inbox');
    await item(page, 'just here').waitFor();
    assert.equal(await files(page), 1);
    await page.reload();
    await page.locator('#sendView').waitFor();
    await go(page, 'inbox');
    await item(page, 'just here').waitFor();
});

test('the account was reset, and a code is used here: what this device had stays while it needs another code', async () => {
    const { home, page } = await phoneWithOne();
    const after = await resetElsewhere(home);
    await page.locator('#signInTitle', { hasText: 'Sign in again' }).waitFor({ timeout: 60_000 });
    await page.fill('#shortCode', (await after.pc.do('invite')).code);
    await page.click('#codeButton');
    await page.locator('#codeError', { hasText: 'so it needs a new code' }).waitFor();
    await here(page, '1 thing');
    assert.equal(await files(page), 1);
    await page.fill('#shortCode', (await after.pc.do('invite')).code);
    await page.click('#codeButton');
    await page.locator('#waitingView').waitFor();
    const { id } = (await after.pc.do('devices')).find((d) => d.state === 'pending');
    await after.pc.do('compare', { device: id });
    await page.click('#waitingMatch');
    await after.pc.do('approve', { device: id });
    await page.locator('.destination').first().waitFor();
    await go(page, 'inbox');
    await item(page, 'just here').waitFor();
});

test('the account was reset, and somebody else signs in here: they are asked, and never see what was kept', async () => {
    const { home, page } = await phoneWithOne();
    const after = await resetElsewhere(home);
    await page.locator('#signInTitle', { hasText: 'Sign in again' }).waitFor({ timeout: 60_000 });
    await page.fill('#shortCode', (await after.pc.do('invite')).code);
    await page.click('#codeButton');
    await page.locator('#codeError', { hasText: 'so it needs a new code' }).waitFor();
    const other = await h.household();
    await page.fill('#username', other.username);
    await page.fill('#password', other.password);
    await page.click('#passwordButton');
    await page.locator('#askText', { hasText: 'still has 1 thing from another account' }).waitFor();
    await page.locator('#askDialog [value=no]').click();
    await page.getByText('nothing was erased').waitFor();
    assert.equal(await files(page), 1);
    await page.click('#passwordButton');
    await page.click('#askYes');
    await page.locator('#waitingView').waitFor();
    assert.equal(await page.locator('#waitingKept').isVisible(), false);
    assert.deepEqual([(await received(page)).length, await files(page)], [0, 0]);
});

/** From the next start, the browser fails this often to use a key. */
const failing = async (page, times) => {
    await page.context().addInitScript(() => {
        const { sign } = SubtleCrypto.prototype;
        SubtleCrypto.prototype.sign = async function failsSometimes(...args) {
            const left = Number(localStorage.getItem('failures'));
            if (left > 0) {
                localStorage.setItem('failures', left - 1);
                throw new DOMException('The operation failed for an operation-specific reason', 'OperationError');
            }
            return sign.apply(this, args);
        };
    });
    await page.evaluate((n) => localStorage.setItem('failures', n), times);
};

test("the browser can't use this device's keys once: nothing happens", async () => {
    const { page } = await phoneWithOne();
    await failing(page, 1);
    await page.reload();
    await page.locator('#sendView').waitFor();
    await go(page, 'inbox');
    await item(page, 'just here').waitFor();
});

test("the browser lost this device's keys: the Inbox stays, and comes back with the same account", async () => {
    const { home, page } = await phoneWithOne();
    await failing(page, 1000);
    await page.reload();
    await page.locator('#signInWhy', { hasText: "The browser lost this device's keys" }).waitFor();
    assert.doesNotMatch(await page.locator('#signInView').innerText(), /erased/);
    await here(page, '1 thing');
    await page.evaluate(() => localStorage.removeItem('failures'));
    await h.joinByPassword(home, page);
    await go(page, 'inbox');
    await item(page, 'just here').waitFor();
});

test('the account no longer knows this device, though it is signed in: the Inbox stays', async () => {
    const { page, id } = await phoneWithOne();
    h.line.onAny = h.changing(['/api/v1/devices'], (body) => {
        for (const d of body.devices) if (d.id === id) d.state = 'pending';
    });
    await page.reload();
    await page.locator('#signInWhy', { hasText: 'This device has to be added to the account again.' }).waitFor();
    await here(page, '1 thing');
    assert.doesNotMatch(await page.locator('#signInView').innerText(), /erased/);
    assert.equal(await files(page), 1);
});
