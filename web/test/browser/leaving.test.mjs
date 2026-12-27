// What becomes of received things when a device leaves its account, and what Plop says about it.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';
import { change, go, item, kept, own, ownId, records, send, until } from './receive.mjs';

before(() => h.setup());
after(h.teardown);
afterEach(async () => {
    h.line.onAny = null;
    for (const c of h.browser.contexts()) await c.close();
});

const receivedOne = async (home, page) => {
    await send(home, await ownId(home), { text: 'just here', files: [{ name: 'a.bin', size: 1000 }] });
    await go(page, 'inbox');
    await item(page, 'just here').waitFor();
};
const nothingLeft = (page) => until('nothing left', async () => Object.keys(own(await kept(page))).length === 0);
const recordsOf = async (page) => (await records(page, 'received')).length;

test('a phone removed elsewhere says that its Inbox was erased, and it was', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await receivedOne(home, page);
    await home.pc.do('revoke', { device: await ownId(home) });
    await page.getByText("What was in Plop's Inbox here was erased.").waitFor();
    await nothingLeft(page);
    assert.equal(await recordsOf(page), 0);
});

test('removing this device says what is erased first', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await receivedOne(home, page);
    await page.click('#settingsButton');
    await page.click('#leave');
    await page.click('#moveWithout');
    await page.locator('#askText', { hasText: "What's still in Plop's Inbox on this device is erased." }).waitFor();
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    await nothingLeft(page);
});

test('removing another device says what becomes of what it received', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const desktop = await h.joined(home, { desktop: true });
    await page.click('#settingsButton');
    const remove = (name) =>
        page
            .locator('#deviceList .row', { has: page.locator('.row-title', { hasText: name }) })
            .getByRole('button', { name: /^Remove/ })
            .click();
    await remove('Desk PC');
    assert.match(await page.locator('#removeDialog').innerText(), /What it received stays on it\./);
    assert.equal(await page.locator('#removeInbox').isVisible(), false);
    await page.locator('#removeDialog [data-close]').click();
    const [{ name }] = (await home.pc.do('devices')).filter((d) => d.state === 'trusted' && !['iPhone', 'Desk PC'].includes(d.name));
    await remove(name);
    assert.match(await page.locator('#removeDialog').innerText(), /It's erased when Plop next opens there/);
    assert.ok(desktop);
});

test('deleting the account: the Inbox here is erased, and another one is out of reach', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const other = await h.joined(home, { agent: h.ANDROID });
    await receivedOne(home, page);
    const second = (await home.pc.do('devices')).find((d) => d.state === 'trusted' && !['iPhone', 'Desk PC'].includes(d.name));
    await send(home, second.id, { text: 'over there' });
    await go(other, 'inbox');
    await item(other, 'over there').waitFor();
    await page.click('#settingsButton');
    await page.click('#deleteAccount');
    const text = await page.locator('#deleteDialog').innerText();
    assert.doesNotMatch(text, /already on your devices stay/);
    assert.match(text, /What's still in Plop's Inbox on your phones and browsers is lost/);
    await page.fill('#deletePassword', home.password);
    await page.click('#deleteButton');
    await page.locator('#signInView').waitFor();
    await nothingLeft(page);
    await other.locator('#signInView').waitFor();
    assert.equal(await other.locator('#inboxView').isVisible(), false);
    await other.reload();
    await other.locator('#signInView').waitFor();
    // Whoever signs in there next sees nothing of it.
    await other.click('#useInvite');
    await other.fill('#invite', h.inviteCode());
    await other.fill('#username', `next${Date.now().toString(36)}`);
    await other.fill('#password', 'correct horse battery');
    await other.click('#passwordButton');
    await other.click('#askYes');
    await other.locator('#sendView').waitFor();
    assert.equal(await recordsOf(other), 0);
    assert.equal(await other.locator('#inboxList .item').count(), 0);
});

test('what an earlier account left behind is never shown to the next', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await receivedOne(home, page);
    // As a version from before there was an Inbox leaves it, when this account signs out with it.
    await page.evaluate(
        () =>
            new Promise((ok) => {
                const request = indexedDB.open('plop');
                request.onsuccess = () => {
                    const change = request.result.transaction(['values', 'sends'], 'readwrite');
                    change.objectStore('values').clear();
                    change.objectStore('sends').clear();
                    change.oncomplete = () => {
                        request.result.close();
                        ok();
                    };
                };
            }),
    );
    await page.reload();
    await page.locator('#signInView').waitFor();
    await h.sleep(500);
    assert.equal(await page.getByText('just here').count(), 0);
    assert.equal(await page.locator('#keptHere').isVisible(), false);
    await page.click('#useInvite');
    await page.fill('#invite', h.inviteCode());
    await page.fill('#username', `next${Date.now().toString(36)}`);
    await page.fill('#password', 'correct horse battery');
    await page.click('#passwordButton');
    await page.click('#askYes');
    await page.locator('#sendView').waitFor();
    await nothingLeft(page);
    assert.equal(await recordsOf(page), 0);
    assert.equal(await page.locator('#inboxList .item').count(), 0);
});

test('what an earlier account left behind is erased where another is signed in already', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await receivedOne(home, page);
    const [{ id }] = await records(page, 'received');
    await change(page, 'received', id, { account: 'AAAAAAAAAAAAAAAAAAAAAA' });
    await page.reload();
    await page.locator('#sendView').waitFor();
    await nothingLeft(page);
    assert.equal(await recordsOf(page), 0);
    await go(page, 'inbox');
    assert.equal(await page.locator('#inboxList .item').count(), 0);
});
