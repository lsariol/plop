// Between v0.6.0, whose phones know tags only by name and have an Inbox full of things, and this version.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';
import { activity, go, item, kept, own, ownId, records, send, until } from './receive.mjs';

const V060 = { exe: 'plop-v0.6.0', version: 'v0.6.0' };
const NOW = { version: 'v0.7.0' };
before(() => h.setup({ serve: V060 }));
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    assert.deepEqual(h.complaints, []);
    for (const c of h.browser.contexts()) await c.close();
});
const serve = async (version) => {
    await h.stopServer();
    await h.startServer(version);
};
const release = (page) => page.locator('meta[name="plop-version"]').getAttribute('content');
/** Waits for a version. When the server is slow, the one before shows first and then loads the page again. */
const isAt = (page, version) => page.locator(`meta[name="plop-version"][content="${version}"]`).waitFor({ state: 'attached' });
async function reopen(page, version) {
    await page.goto('about:blank');
    await page.goto(`${h.ORIGIN}/app`);
    await isAt(page, version);
    await page.locator('.destination').first().waitFor();
}
const listed = async (home) => (await home.pc.do('tags')).tags.filter((t) => t.state === 'live');
const change = (home, ...changes) => home.pc.do('change-tags', { body: JSON.stringify({ changes }) });
const tagsOf = (page, words) => item(page, words).locator('.item-tags li').allInnerTexts();
const hasTags = (page, words, ...names) => until(`${words} with ${names}`, async () => (await tagsOf(page, words)).join() === names.join());
const files = async (page) => Object.keys(own(await kept(page))).length;

/** A phone of v0.6.0 with things in its Inbox, something it sent and a draft. */
async function phoneOfV060() {
    await serve(V060);
    const home = await h.household('Desk');
    const page = await h.joined(home);
    assert.equal(await release(page), '0.6.0');
    const id = await ownId(home);
    await send(home, id, { text: 'a plan', tags: ['work', 'Later'] });
    await send(home, id, {
        text: 'a photo',
        tags: ['Work'],
        files: [
            { name: 'beach.jpg', type: 'image/jpeg', size: 5000 },
            { name: 'waves.mp4', type: 'video/mp4', size: 5000 },
        ],
    });
    await go(page, 'inbox');
    await until('both', async () => (await page.locator('#inboxList .item').count()) === 2);
    await go(page, 'send');
    await page.fill('#message', 'sent before');
    await page.fill('#tag', 'errands');
    await page.press('#tag', 'Enter');
    await page.click('#sendButton');
    await h.received(home.pc);
    await activity(page, 'sent before').getByText('Delivered').waitFor({ state: 'attached' });
    await page.fill('#message', 'a draft');
    await page.fill('#tag', 'ideas');
    await page.press('#tag', 'Enter');
    await page.locator('#tag').blur();
    return { home, page, id };
}

test('updated in place: everything stays, and the names become the tags of the account', async () => {
    const { home, page, id } = await phoneOfV060();
    await h.stopServer();
    await h.startServer(NOW);
    await Promise.all([page.waitForEvent('load'), page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))]);
    await page.locator('.destination').first().waitFor();
    assert.equal(await release(page), '0.7.0');
    assert.equal(await page.inputValue('#message'), 'a draft');
    assert.deepEqual(await page.locator('#tagList [aria-pressed="true"]').allInnerTexts(), ['ideas']);
    await go(page, 'inbox');
    await until(
        'one tag for each name',
        async () =>
            (await listed(home))
                .map((t) => t.name.toLowerCase())
                .sort()
                .join() === 'errands,later,work',
    );
    const work = (await listed(home)).find((t) => t.name.toLowerCase() === 'work');
    await hasTags(page, 'a plan', work.name, 'Later');
    await hasTags(page, 'a photo', work.name);
    assert.equal(await files(page), 2);
    assert.equal(await item(page, 'a photo').locator('.picture').count(), 2);
    await activity(page, 'sent before').getByText('Delivered').waitFor({ state: 'attached' });
    await change(home, { op: 'change', id: work.id, name: 'office', color: 'blue' });
    await hasTags(page, 'a plan', 'office', 'Later');
    await go(page, 'send');
    await page.click('#sendButton');
    assert.deepEqual((await h.received(home.pc, 2))[1].tags, ['ideas']);
    await send(home, id, { text: 'after the update' });
    await item(page, 'after the update').waitFor({ state: 'attached' });
});

test('back to v0.6.0 and forth again: nothing is lost and nothing is broken', async () => {
    const { home, page, id } = await phoneOfV060();
    await serve(NOW);
    await reopen(page, '0.7.0');
    await until('the tags are known', async () => (await listed(home)).length >= 3);
    const work = (await listed(home)).find((t) => t.name.toLowerCase() === 'work');
    await change(home, { op: 'change', id: work.id, name: 'office' });
    await go(page, 'inbox');
    await hasTags(page, 'a plan', 'office', 'Later');
    await item(page, 'a photo')
        .getByRole('button', { name: /^Tags of/ })
        .click();
    await page.fill('#itemTag', 'holiday');
    await page.click('#itemTagsSave');
    await hasTags(page, 'a photo', 'holiday', 'office').catch(() => hasTags(page, 'a photo', 'office', 'holiday'));
    await until('the names are kept beside them', async () => (await records(page, 'received')).every((r) => r.tags.includes('office')));
    await go(page, 'send');
    await page.fill('#message', 'a newer draft');
    await page.locator('#tagList button', { hasText: 'office' }).click();
    await page.locator('#message').blur();

    await serve(V060);
    await reopen(page, '0.6.0');
    assert.equal(await page.inputValue('#message'), 'a newer draft');
    assert.deepEqual(await page.locator('#tagList .tag').allInnerTexts(), ['ideas', 'office']);
    await go(page, 'inbox');
    assert.deepEqual((await tagsOf(page, 'a plan')).sort(), ['Later', 'office']);
    assert.deepEqual((await tagsOf(page, 'a photo')).sort(), ['holiday', 'office']);
    assert.equal(await files(page), 2);
    await send(home, id, { text: 'meanwhile', tags: ['Later', 'brand new'] });
    await item(page, 'meanwhile').waitFor();
    await go(page, 'send');
    await page.click('#sendButton');
    assert.deepEqual((await h.received(home.pc, 2))[1].tags, ['ideas', 'office']);

    await serve(NOW);
    await reopen(page, '0.7.0');
    await go(page, 'inbox');
    await until('all three', async () => (await page.locator('#inboxList .item').count()) === 3);
    await hasTags(page, 'meanwhile', 'brand new', 'Later').catch(() => hasTags(page, 'meanwhile', 'Later', 'brand new'));
    await until('the new one is known', async () => (await listed(home)).some((t) => t.name === 'brand new'));
    assert.equal((await listed(home)).filter((t) => /later/i.test(t.name)).length, 1);
    assert.deepEqual((await tagsOf(page, 'a plan')).sort(), ['Later', 'office']);
});

test('a tab of v0.6.0 beside one of this version: what either changes, the other keeps', async () => {
    const { home, page: old, id } = await phoneOfV060();
    await serve(NOW);
    const page = await old.context().newPage();
    h.watch(page);
    await page.goto(`${h.ORIGIN}/app`);
    await page.locator('.destination').first().waitFor();
    assert.deepEqual([await release(old), await release(page)], ['0.6.0', '0.7.0']);
    await go(page, 'inbox');
    await until('they have their tags', async () => (await records(page, 'received')).every((r) => r.tagIds));
    await go(old, 'inbox');
    await send(home, id, { text: 'for both', tags: ['work'] });
    for (const tab of [old, page]) await item(tab, 'for both').waitFor();
    await until('all seen', async () => (await records(page, 'received')).every((r) => r.seen));
    const before = await records(page, 'received');
    assert.equal(before.filter((r) => r.tagIds?.length > 0).length, 3);
    await item(old, 'a photo')
        .getByRole('button', { name: /^Delete/ })
        .click();
    await old.click('#askYes');
    await item(page, 'a photo').waitFor({ state: 'detached' });
    await until('one tag for the name', async () => (await listed(home)).filter((t) => /^work$/i.test(t.name)).length === 1);
});

test('signed out in v0.6.0, which leaves the list behind: the next account sees none of it', async () => {
    const { home, page } = await phoneOfV060();
    await serve(NOW);
    await reopen(page, '0.7.0');
    await until('the tags are known', async () => (await records(page, 'values')).some((v) => v?.live && Object.keys(v.live).length >= 3));
    await serve(V060);
    await reopen(page, '0.6.0');
    await page.click('#settingsButton');
    await page.click('#signOut');
    await page.click('#moveWithout');
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    await serve(NOW);
    await page.goto('about:blank');
    await page.goto(`${h.ORIGIN}/app`);
    await isAt(page, '0.7.0');
    const other = await h.household('Other');
    await h.joinByPassword(other, page);
    await page.click('#settingsButton');
    await page.locator('#tagsSummary', { hasText: 'You have no tags yet.' }).waitFor();
    assert.equal((await listed(other)).length, 0);
    assert.ok((await listed(home)).length >= 3);
});
