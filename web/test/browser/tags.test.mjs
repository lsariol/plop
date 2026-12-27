// The account's tags: on a send, on what arrived, on their own page, and in step with the server.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as h from './harness.mjs';
import { go, item, ownId, records, send, until } from './receive.mjs';

before(() => h.setup());
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    assert.deepEqual(h.complaints, []);
    h.restore();
    Object.assign(h.line, { onAny: null, quiet: false });
    for (const c of h.browser.contexts()) await c.close();
});

const newId = () => crypto.randomBytes(16).toString('base64url');
/** What another device does to the list. */
const change = (home, ...changes) => home.pc.do('change-tags', { body: JSON.stringify({ changes }) });
async function make(home, ...tags) {
    const ids = tags.map(newId);
    await change(home, ...tags.map((tag, i) => ({ op: 'create', id: ids[i], ...tag })));
    return ids;
}
/** The names on the server, and what else is said about them. */
const listed = async (home) =>
    (await home.pc.do('tags')).tags
        .filter((t) => t.state === 'live')
        .map((t) => [t.name, t.color, t.pinned])
        .sort();
const chips = (page) => page.locator('#tagList button').allInnerTexts();
const showsChips = (page, ...names) => until(`the tags ${names}`, async () => (await chips(page)).join() === names.join());
const pressed = (page) => page.locator('#tagList [aria-pressed="true"]').allInnerTexts();
const tagsOf = (page, words) => item(page, words).locator('.item-tags li').allInnerTexts();
const hasTags = (page, words, ...names) => until(`${words} with ${names}`, async () => (await tagsOf(page, words)).join() === names.join());
async function tagsPage(page) {
    await page.click('#settingsButton');
    await page.click('#showTags');
    await page.locator('#tagsView').waitFor();
}
const rowOf = (page, name) => page.locator('#allTags button', { has: page.locator('.row-title', { hasText: new RegExp(`^${name}$`) }) });
const rows = (page) => page.locator('#allTags .row-title').allInnerTexts();
const hasRows = (page, ...names) => until(`the list ${names}`, async () => (await rows(page)).join() === names.join());
async function edit(page, name, { to, color, pin }) {
    await rowOf(page, name).click();
    if (to) await page.fill('#tagName', to);
    if (color) await page.locator(`#tagColors [value=${color}]`).check({ force: true });
    if (pin !== undefined) await page.locator('#tagPinned').setChecked(pin);
    await page.click('#tagSave');
    await page.locator('#tagDialog').waitFor({ state: 'hidden' });
}
async function makeHere(page, name) {
    await page.click('#newTag');
    await page.fill('#tagName', name);
    await page.click('#tagSave');
    await page.locator('#tagDialog').waitFor({ state: 'hidden' });
}
const wake = (page) => page.evaluate(() => window.dispatchEvent(new Event('online')));
const waiting = async (page) => (await records(page, 'values')).find((v) => v?.changes)?.changes.length;

// ─── Sending ──────────────────────────────────────────────────────────────

test('sending: tags ready to tap, suggestions while typing, and a new one by typing it', async () => {
    const home = await h.household('Desk');
    await make(
        home,
        { name: 'work', color: 'blue', pinned: true },
        { name: 'recipes', color: 'orange' },
        { name: 'reading' },
        { name: 'zebra', color: 'pink' },
    );
    const page = await h.joined(home);
    await showsChips(page, 'work', 'reading', 'recipes');
    assert.equal(await page.locator('#tagList .dot.blue').count(), 1);
    await page.fill('#message', 'a cake');
    await page.locator('#tagList button', { hasText: 'work' }).click();
    assert.deepEqual(await pressed(page), ['work']);
    await page.locator('#tag').pressSequentially('RE');
    const options = page.locator('#tagSuggestions li');
    assert.deepEqual(await options.allInnerTexts(), ['reading', 'recipes', 'New tag “RE”']);
    await h.shot(page, 'phone-compose-tags');
    await options.nth(1).click();
    assert.deepEqual(await pressed(page), ['work', 'recipes']);
    assert.equal(await page.inputValue('#tag'), '');
    await page.locator('#tag').pressSequentially('zeb');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator('#tag').getAttribute('aria-activedescendant'), await options.first().getAttribute('id'));
    await page.keyboard.press('Enter');
    await page.locator('#tag').pressSequentially('Sunday');
    await page.keyboard.press('Enter');
    await page.locator('#tag').pressSequentially('typed and left');
    await page.click('#sendButton');
    const [got] = await h.received(home.pc);
    assert.deepEqual(got.tags, ['work', 'recipes', 'zebra', 'Sunday', 'typed and left']);
    assert.deepEqual(await pressed(page), [], 'the next one starts without');
    await until('the new ones are in the list', async () => (await listed(home)).length === 6);
    await page.fill('#message', 'no tags at all');
    await page.click('#sendButton');
    assert.deepEqual((await h.received(home.pc, 2))[1].tags ?? [], []);
});

test('a draft keeps its tags, also those renamed or merged elsewhere meanwhile', async () => {
    const home = await h.household('Desk');
    const [work, old, gone] = await make(home, { name: 'work' }, { name: 'old' }, { name: 'gone' });
    const page = await h.joined(home);
    await showsChips(page, 'gone', 'old', 'work');
    await page.fill('#message', 'later');
    for (const name of ['work', 'old', 'gone']) await page.locator('#tagList button', { hasText: name }).click();
    await page.goto('about:blank');
    await change(home, { op: 'change', id: work, name: 'office' }, { op: 'delete', id: gone });
    await make(home, { name: 'new' }).then(([id]) => change(home, { op: 'merge', id: old, into: id }));
    await page.goto(`${h.ORIGIN}/app`);
    await until('the draft follows', async () => (await pressed(page)).sort().join() === 'new,office');
    assert.equal(await page.inputValue('#message'), 'later');
});

// ─── On what arrived ──────────────────────────────────────────────────────

test('on something in the Inbox: added, taken off, made anew, and the others follow its tag', async () => {
    const home = await h.household('Desk');
    const [work] = await make(home, { name: 'work', color: 'red' });
    const page = await h.joined(home);
    const id = await ownId(home);
    await send(home, id, { text: 'a plan', tags: ['Work', 'Someone else’s'] });
    await go(page, 'inbox');
    await hasTags(page, 'a plan', 'work', 'Someone else’s');
    await until('it became one of the list', async () => (await listed(home)).length === 2);
    const button = item(page, 'a plan').getByRole('button', { name: /^Tags of/ });
    await button.click();
    await page.locator('#itemTagList button', { hasText: 'work' }).click();
    await page.locator('#itemTag').pressSequentially('ideas');
    await h.shot(page, 'phone-item-tags', false);
    await page.click('#itemTagsSave');
    await page.locator('#itemTagsDialog').waitFor({ state: 'hidden' });
    await hasTags(page, 'a plan', 'Someone else’s', 'ideas');
    await until('ideas is known', async () => (await listed(home)).some(([name]) => name === 'ideas'));
    // Without saving, nothing changes.
    await button.click();
    await page.locator('#itemTagList button', { hasText: 'ideas' }).click();
    await page.click('#itemTagsCancel');
    await hasTags(page, 'a plan', 'Someone else’s', 'ideas');
    const ideas = (await home.pc.do('tags')).tags.find((t) => t.name === 'ideas').id;
    await change(home, { op: 'change', id: ideas, name: 'thoughts' });
    await hasTags(page, 'a plan', 'Someone else’s', 'thoughts');
    await change(home, { op: 'merge', id: ideas, into: work });
    await hasTags(page, 'a plan', 'Someone else’s', 'work');
    assert.equal(await item(page, 'a plan').locator('.dot.red').count(), 1);
    await change(home, { op: 'delete', id: work });
    await hasTags(page, 'a plan', 'Someone else’s');
    const kept = await until('the names follow', async () => (await records(page, 'received')).find((r) => r.tags.length === 1));
    assert.deepEqual(kept.tags, ['Someone else’s']);
});

// ─── Their own page ───────────────────────────────────────────────────────

test('the page of tags: making, renaming, coloring, pinning, merging and deleting', async () => {
    const home = await h.household('Desk');
    const page = await h.joined(home);
    await send(home, await ownId(home), { text: 'a cake', tags: ['Rezepte'] });
    await page.locator('#inboxTab .count').waitFor();
    await tagsPage(page);
    await hasRows(page, 'Rezepte');
    await makeHere(page, '  weekend ');
    await hasRows(page, 'Rezepte', 'weekend');
    await edit(page, 'weekend', { to: 'Weekend', color: 'green', pin: true });
    await until(
        'the server knows',
        async () =>
            JSON.stringify(await listed(home)) ===
            JSON.stringify([
                ['Rezepte', null, false],
                ['Weekend', 'green', true],
            ]),
    );
    assert.match(await rowOf(page, 'Weekend').innerText(), /Pinned/);
    assert.match(await rowOf(page, 'Rezepte').innerText(), /on 1 thing here/);
    await makeHere(page, 'recipes');
    await h.shot(page, 'phone-tags');

    // A name that's taken.
    await page.click('#newTag');
    await page.fill('#tagName', 'WEEKEND');
    await page.click('#tagSave');
    await page.locator('#tagError', { hasText: "There's already a tag called “Weekend”." }).waitFor();
    await page.fill('#tagName', '');
    await page.click('#tagSave');
    await page.locator('#tagError', { hasText: 'Enter a name.' }).waitFor();
    await page.click('#tagCancel');

    await rowOf(page, 'Rezepte').click();
    await h.shot(page, 'phone-tag', false);
    await page.click('#tagMerge');
    await page.locator('#mergeInto').selectOption({ label: 'recipes' });
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.locator('#askText', { hasText: 'What has it gets “recipes” instead: 1 thing here, and whatever has it on your other devices.' }).waitFor();
    await h.shot(page, 'phone-tag-merge', false);
    await page.locator('#askDialog').getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await listed(home)).length, 3);
    await page.click('#tagMerge');
    await page.locator('#mergeInto').selectOption({ label: 'recipes' });
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.click('#askYes');
    await hasRows(page, 'recipes', 'Weekend');
    await page.locator('#tagDialog').waitFor({ state: 'hidden' });

    await rowOf(page, 'Weekend').click();
    await page.click('#tagDelete');
    await page.locator('#askText', { hasText: 'The things themselves stay.' }).waitFor();
    await page.click('#askYes');
    await hasRows(page, 'recipes');
    await until('the server knows', async () => JSON.stringify(await listed(home)) === JSON.stringify([['recipes', null, false]]));
    await page.click('#backButton');
    await page.locator('#settingsView').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'showTags');
    await page.click('#backButton');
    await go(page, 'inbox');
    await hasTags(page, 'a cake', 'recipes');
});

test('renaming to a name another tag has offers to merge the two', async () => {
    const home = await h.household('Desk');
    await make(home, { name: 'work' }, { name: 'office' });
    const page = await h.joined(home);
    await tagsPage(page);
    await hasRows(page, 'office', 'work');
    await rowOf(page, 'work').click();
    await page.fill('#tagName', 'Office');
    await page.click('#tagSave');
    await page.locator('#askText', { hasText: "There's already a tag called “office”." }).waitFor();
    await page.click('#askYes');
    await hasRows(page, 'office');
});

test('with the keyboard alone', async () => {
    const home = await h.household('Desk');
    await make(home, { name: 'work' });
    const page = await h.joined(home, { desktop: true });
    await tagsPage(page);
    await hasRows(page, 'work');
    await rowOf(page, 'work').press('Enter');
    await page.locator('#tagName').press('Tab');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#tagColorName').innerText(), 'Red');
    await page.locator('#tagSave').press('Enter');
    await page.locator('#tagDialog').waitFor({ state: 'hidden' });
    await until('the row has the focus again', () => page.evaluate(() => document.activeElement.textContent.includes('work')));
    await until('the server knows', async () => (await listed(home))[0][1] === 'red');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#tagDialog').isVisible(), false);
});

// ─── In step with the server ──────────────────────────────────────────────

test('without a connection everything can be changed, survives closing Plop, and is handed in later in order', async () => {
    const home = await h.household('Desk');
    await make(home, { name: 'work' }, { name: 'old' }, { name: 'older' });
    const page = await h.joined(home);
    await tagsPage(page);
    await hasRows(page, 'old', 'older', 'work');
    h.cut();
    await makeHere(page, 'trip');
    await edit(page, 'trip', { to: 'Trip', color: 'teal', pin: true });
    await edit(page, 'work', { to: 'office' });
    await makeHere(page, 'work'); // its name is free again
    await rowOf(page, 'old').click();
    await page.click('#tagDelete');
    await page.click('#askYes');
    await hasRows(page, 'office', 'older', 'Trip', 'work');
    await page.reload();
    await page.locator('#tagsView').waitFor();
    await hasRows(page, 'office', 'older', 'Trip', 'work');
    h.restore();
    await wake(page);
    const expected = JSON.stringify([
        ['Trip', 'teal', true],
        ['office', null, false],
        ['older', null, false],
        ['work', null, false],
    ]);
    await until('the server has it all', async () => JSON.stringify(await listed(home)) === expected);
    await until('nothing is left to send', async () => (await waiting(page)) === 0);
    await hasRows(page, 'office', 'older', 'Trip', 'work');
});

test('a tag made here and elsewhere without a connection is one, and what has it keeps it', async () => {
    const home = await h.household('Desk');
    const page = await h.joined(home);
    await send(home, await ownId(home), { text: 'a plan' });
    await go(page, 'inbox');
    await item(page, 'a plan')
        .getByRole('button', { name: /^Tags of/ })
        .waitFor();
    h.cut();
    await item(page, 'a plan')
        .getByRole('button', { name: /^Tags of/ })
        .click();
    await page.fill('#itemTag', 'Ideas');
    await page.click('#itemTagsSave');
    await hasTags(page, 'a plan', 'Ideas');
    h.restore();
    h.line.quiet = true; // the page isn't back yet
    const [id] = await make(home, { name: 'ideas', color: 'purple' });
    h.line.quiet = false;
    await wake(page);
    await hasTags(page, 'a plan', 'ideas');
    assert.deepEqual(await listed(home), [['ideas', 'purple', false]]);
    await change(home, { op: 'change', id, name: 'thoughts' });
    await hasTags(page, 'a plan', 'thoughts');
});

test('a rename another device was faster with is undone, and merging the two is offered', async () => {
    const home = await h.household('Desk');
    await make(home, { name: 'work' });
    const page = await h.joined(home);
    await tagsPage(page);
    await hasRows(page, 'work');
    h.cut();
    await edit(page, 'work', { to: 'office' });
    h.restore();
    await make(home, { name: 'Office' });
    await wake(page);
    const notice = page.locator('#notices .card', { hasText: "“work” wasn't renamed" });
    await notice.waitFor();
    await hasRows(page, 'Office', 'work');
    await h.shot(page, 'phone-tag-refused');
    await page.reload(); // it stays until it's answered
    await notice.getByRole('button', { name: 'Merge' }).click();
    await page.click('#askYes');
    await hasRows(page, 'Office');
    await notice.waitFor({ state: 'detached' });
    await until('the server knows', async () => (await listed(home)).length === 1);
});

/** What pages hand to the server from now on, a line for each change. */
function changesSent() {
    const sent = [];
    h.line.onAny = async (req) => {
        if (req.url !== '/api/v1/tags' || req.method !== 'POST') return false;
        const parts = [];
        req.on('data', (part) => parts.push(part));
        req.on('end', () => sent.push(...JSON.parse(Buffer.concat(parts)).changes.map(({ op, name, color }) => [op, name ?? color].join(' '))));
        req.pause();
        await h.sleep(500); // so that both tabs want to send
        return false;
    };
    return sent;
}

test('two tabs: a change is sent once, both show it, and neither undoes the other', async () => {
    const home = await h.household('Desk');
    await make(home, { name: 'work' });
    const page = await h.joined(home);
    const other = await page.context().newPage();
    await other.goto(`${h.ORIGIN}/app`);
    for (const tab of [page, other]) {
        await tagsPage(tab);
        await hasRows(tab, 'work');
    }
    h.cut();
    await makeHere(page, 'one');
    await makeHere(other, 'two');
    for (const tab of [page, other]) await hasRows(tab, 'one', 'two', 'work');
    await Promise.all([edit(page, 'one', { color: 'red' }), edit(other, 'two', { color: 'blue' })]);
    h.restore();
    const sent = changesSent();
    await Promise.all([wake(page), wake(other)]);
    await until(
        'the server has both',
        async () =>
            JSON.stringify(await listed(home)) ===
            JSON.stringify([
                ['one', 'red', false],
                ['two', 'blue', false],
                ['work', null, false],
            ]),
    );
    await until('nothing is left to send', async () => (await waiting(page)) === 0);
    await h.sleep(1000);
    assert.deepEqual(sent.sort(), ['change blue', 'change red', 'create one', 'create two']);
    for (const tab of [page, other]) await hasRows(tab, 'one', 'two', 'work');
});

test('two tabs that cannot tell each other: each change is still sent once', async () => {
    const home = await h.household('Desk');
    const page = await h.joined(home);
    await page.context().addInitScript(() => {
        delete window.BroadcastChannel;
    });
    await page.reload();
    const other = await page.context().newPage();
    await other.goto(`${h.ORIGIN}/app`);
    for (const tab of [page, other]) await tagsPage(tab);
    h.cut();
    await makeHere(page, 'one');
    await makeHere(page, 'two');
    await other.reload(); // it reads both from what's stored
    await hasRows(other, 'one', 'two');
    const sent = changesSent();
    h.restore();
    await Promise.all([wake(page), wake(other)]);
    await until('the server has both', async () => (await listed(home)).length === 2);
    await until('nothing is left to send', async () => (await waiting(page)) === 0);
    await h.sleep(1000);
    assert.deepEqual(sent.sort(), ['create one', 'create two']);
});

test('a removed phone that keeps its Inbox goes on showing its tags, and another account sees none of them', async () => {
    const home = await h.household('Desk');
    const [work] = await make(home, { name: 'work', color: 'red' });
    const page = await h.joined(home);
    const id = await ownId(home);
    await send(home, id, { text: 'a plan', tags: ['work'] });
    await go(page, 'inbox');
    await hasTags(page, 'a plan', 'work');
    await change(home, { op: 'change', id: work, name: 'office' });
    await hasTags(page, 'a plan', 'office');
    await until('the name is kept too', async () => (await records(page, 'received'))[0].tags.join() === 'office');
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    await page.locator('#signInWhy').waitFor(); // it moves the button down
    await page.click('#keptShow');
    await hasTags(page, 'a plan', 'office');
    assert.equal(
        await item(page, 'a plan')
            .getByRole('button', { name: /^Tags of/ })
            .count(),
        0,
    );
    assert.ok(!JSON.stringify(await records(page, 'values')).includes('office'));

    // It comes back, with its tags.
    await page.click('#backButton');
    await h.joinByPassword(home, page);
    await go(page, 'inbox');
    await until('its color is back', async () => (await item(page, 'a plan').locator('.item-tags .dot.red').count()) === 1);

    // Then somebody else signs in here.
    await page.click('#settingsButton');
    await page.click('#signOut');
    await page.click('#moveWithout');
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    await until('its tags are erased', async () => !JSON.stringify(await records(page, 'values')).includes('office'));
    const next = await h.household('Other');
    await make(next, { name: 'theirs' });
    await h.joinByPassword(next, page);
    await showsChips(page, 'theirs');
    await tagsPage(page);
    await hasRows(page, 'theirs');
    assert.deepEqual(
        (await listed(home)).map(([name]) => name),
        ['office'],
    );
    assert.deepEqual(
        (await listed(next)).map(([name]) => name),
        ['theirs'],
    );
});

test('a tag made without a connection stays on what has it, though the phone was removed meanwhile', async () => {
    const home = await h.household('Desk');
    const page = await h.joined(home);
    const id = await ownId(home);
    await send(home, id, { text: 'a plan' });
    await go(page, 'inbox');
    await item(page, 'a plan').waitFor();
    h.cut();
    await item(page, 'a plan')
        .getByRole('button', { name: /^Tags of/ })
        .click();
    await page.fill('#itemTag', 'ideas');
    await page.click('#itemTagsSave');
    await hasTags(page, 'a plan', 'ideas');
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    h.restore();
    await wake(page);
    await page.locator('#signInWhy').waitFor(); // it moves the button down
    await page.click('#keptShow');
    await hasTags(page, 'a plan', 'ideas');
    await page.click('#backButton');
    await h.joinByPassword(home, page);
    await until('it is in the list now', async () => (await listed(home)).map(([name]) => name).join() === 'ideas');
    await go(page, 'inbox');
    await hasTags(page, 'a plan', 'ideas');
});

test('a server that has no list yet: tags go on as names, and join the list once there is one', async () => {
    const home = await h.household('Desk');
    h.line.onAny = h.changing(['/api/v1/server'], (body) => {
        body.features = body.features.filter((f) => f !== 'tags');
    });
    const page = await h.joined(home);
    h.line.requests.length = 0;
    await page.fill('#message', 'a cake');
    await page.fill('#tag', 'recipes');
    await page.press('#tag', 'Enter');
    await page.click('#sendButton');
    assert.deepEqual((await h.received(home.pc))[0].tags, ['recipes']);
    await send(home, await ownId(home), { text: 'a plan', tags: ['work'] });
    await go(page, 'inbox');
    await hasTags(page, 'a plan', 'work');
    assert.deepEqual(
        h.line.requests.filter((r) => r.includes('/tags')),
        [],
    );
    h.line.onAny = null;
    await page.reload();
    await until('both are in the list', async () => (await listed(home)).map(([name]) => name).join() === 'recipes,work');
    await hasTags(page, 'a plan', 'work');
});

// ─── When something goes wrong ────────────────────────────────────────────

/** Puts tags on something in the Inbox by typing their names. */
async function tag(page, words, ...names) {
    await item(page, words)
        .getByRole('button', { name: /^Tags of/ })
        .click();
    for (const name of names) {
        await page.fill('#itemTag', name);
        await page.press('#itemTag', 'Enter');
    }
    await page.click('#itemTagsSave');
    await page.locator('#itemTagsDialog').waitFor({ state: 'hidden' });
}
/** Removes the phone, which keeps its Inbox, and shows that. */
async function removed(home, page, id) {
    await home.pc.do('revoke', { device: id, keep: 'yes' });
    h.restore();
    await wake(page);
    await page.locator('#signInWhy').waitFor(); // it moves the button down
    await page.click('#keptShow');
}
async function added(home, page) {
    await page.click('#backButton');
    await h.joinByPassword(home, page);
    await go(page, 'inbox');
}

test('a tag another device was faster with is still there after the phone was removed and added again', async () => {
    const home = await h.household('Desk');
    const page = await h.joined(home);
    const id = await ownId(home);
    await send(home, id, { text: 'a plan' });
    await go(page, 'inbox');
    await item(page, 'a plan').waitFor();
    h.cut();
    await tag(page, 'a plan', 'Ideas');
    await make(home, { name: 'ideas', color: 'purple' });
    h.restore();
    await wake(page);
    await hasTags(page, 'a plan', 'ideas');
    await until('nothing is left to send', async () => (await waiting(page)) === 0);
    await removed(home, page, id);
    await hasTags(page, 'a plan', 'ideas');
    await added(home, page);
    await until('its color is back', async () => (await item(page, 'a plan').locator('.item-tags .dot.purple').count()) === 1);
    await hasTags(page, 'a plan', 'ideas');
    assert.deepEqual(await listed(home), [['ideas', 'purple', false]]);
});

test('what was changed without a connection counts for what stays when the phone is removed', async () => {
    const home = await h.household('Desk');
    await make(home, { name: 'work' }, { name: 'old' }, { name: 'new' }, { name: 'gone' });
    const page = await h.joined(home);
    const id = await ownId(home);
    await send(home, id, { text: 'a plan', tags: ['work', 'gone'] });
    await send(home, id, { text: 'a cake', tags: ['old'] });
    await go(page, 'inbox');
    await hasTags(page, 'a plan', 'work', 'gone');
    await hasTags(page, 'a cake', 'old');
    await tagsPage(page);
    h.cut();
    await edit(page, 'work', { to: 'office' });
    await rowOf(page, 'gone').click();
    await page.click('#tagDelete');
    await page.click('#askYes');
    await rowOf(page, 'old').click();
    await page.click('#tagMerge');
    await page.locator('#mergeInto').selectOption({ label: 'new' });
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.click('#askYes');
    await hasRows(page, 'new', 'office');
    await removed(home, page, id);
    for (const see of [async () => {}, () => added(home, page)]) {
        await see();
        await hasTags(page, 'a plan', 'office');
        await hasTags(page, 'a cake', 'new');
    }
});

/** Answers for the server's list of tags with one from a backup, and returns what it's asked and told. */
function setBack(...tags) {
    const [asked, list] = [[], tags.map((tag, i) => ({ color: null, pinned: false, merged_into: null, state: 'live', revision: i + 1, ...tag }))];
    let revision = list.length;
    h.line.onAny = async (req, res) => {
        if (!req.url.startsWith('/api/v1/tags')) return false;
        let answer = { revision, complete: Number(req.url.split('=')[1] ?? Infinity) > revision, tags: list };
        if (req.method === 'POST') {
            const parts = [];
            for await (const part of req) parts.push(part);
            const { changes } = JSON.parse(Buffer.concat(parts));
            asked.push(
                changes
                    .map(({ op, name }) => `${op} ${name}`)
                    .sort()
                    .join(', '),
            );
            answer = {
                results: changes.map(({ op, ...change }) => {
                    let tag = list.find((t) => t.id === change.id);
                    if (!tag) list.push((tag = { color: null, pinned: false, merged_into: null, state: 'live' }));
                    if (tag.name === undefined || op === 'change') Object.assign(tag, change, { revision: ++revision });
                    return { tag };
                }),
            };
            answer.revision = revision;
        } else asked.push('?');
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
        return true;
    };
    return asked;
}

test('a server set back to a backup takes no tag away: it gets them again before what is waiting', async () => {
    const home = await h.household('Desk');
    const [work] = await make(home, { name: 'work', color: 'red' }, { name: 'trip' }, { name: 'more' }, { name: 'still more' });
    const page = await h.joined(home);
    await send(home, await ownId(home), { text: 'a plan', tags: ['work', 'trip'] });
    await go(page, 'inbox');
    await hasTags(page, 'a plan', 'work', 'trip');
    await tagsPage(page);
    h.cut();
    await edit(page, 'work', { to: 'office' });
    const asked = setBack({ id: newId(), name: 'from before' });
    h.restore();
    await wake(page);
    await until('nothing is left to send', async () => asked.length >= 4 && (await waiting(page)) === 0);
    assert.deepEqual(asked.slice(0, 4), ['?', 'create more, create still more, create trip, create work', 'change office', '?']);
    await hasRows(page, 'from before', 'more', 'office', 'still more', 'trip');
    const [kept] = await records(page, 'received');
    assert.equal(kept.tagIds[0], work);
    assert.deepEqual(kept.tags, ['office', 'trip']);
});

test('a tap on Send takes what is typed as a tag, and is no lost tap; the same goes for Save', async () => {
    const home = await h.household('Desk');
    await make(home, { name: 'recipes' }, { name: 'records' }, { name: 'receipts' }, { name: 'recital' });
    const page = await h.joined(home, { viewport: { width: 390, height: 1200 } }); // nothing scrolls, so the button moves
    await showsChips(page, 'receipts', 'recipes', 'recital');
    await page.locator('#message').fill('a cake');
    await page.locator('#tag').tap();
    await page.locator('#tag').pressSequentially('rec');
    await page.locator('#tagSuggestions li').nth(4).waitFor();
    await page.locator('#sendButton').tap();
    assert.deepEqual((await h.received(home.pc))[0].tags, ['rec']);
    assert.notEqual(await page.evaluate(() => document.activeElement.id), 'tag', 'a phone’s keyboard goes away');

    await send(home, await ownId(home), { text: 'a plan' });
    await go(page, 'inbox');
    await item(page, 'a plan')
        .getByRole('button', { name: /^Tags of/ })
        .tap();
    await page.locator('#itemTag').tap();
    await page.locator('#itemTag').pressSequentially('reci');
    await page.locator('#itemTagSuggestions li').nth(2).waitFor();
    await page.locator('#itemTagsSave').tap();
    await page.locator('#itemTagsDialog').waitFor({ state: 'hidden', timeout: 5000 });
    await hasTags(page, 'a plan', 'reci');
});

test('a tap on a ready tag takes that one, and not what was typed to find it', async () => {
    const home = await h.household('Desk');
    await make(home, { name: 'recipes' }, { name: 'work' });
    const page = await h.joined(home);
    await showsChips(page, 'recipes', 'work');
    await page.locator('#tag').tap();
    await page.locator('#tag').pressSequentially('rec');
    await page.locator('#tagList button', { hasText: 'recipes' }).tap();
    assert.deepEqual(await pressed(page), ['recipes']);
    assert.equal(await page.inputValue('#tag'), '');
    assert.equal(await page.locator('#tagSuggestions').isVisible(), false);
    await page.locator('#message').tap();
    assert.deepEqual(await pressed(page), ['recipes']);
});

test('when the Inbox can’t be written, its tags wait instead of trying without a pause', async () => {
    const home = await h.household('Desk');
    await make(home, { name: 'work' });
    const page = await h.joined(home);
    await page.addInitScript(() => {
        Object.assign(window, { full: false, lists: 0, tries: 0 });
        const { put } = IDBObjectStore.prototype;
        IDBObjectStore.prototype.put = function (value, ...key) {
            if (window.full && value.text === 'a plan' && value.tagIds) {
                window.tries++;
                throw new DOMException('Quota exceeded.', 'QuotaExceededError');
            }
            if (key[0] === 'tags') window.lists++;
            return put.call(this, value, ...key);
        };
    });
    await page.reload();
    const id = await ownId(home);
    await showsChips(page, 'work');
    await page.evaluate(() => {
        window.lists = 0;
    });
    await send(home, id, { text: 'a cake', tags: ['work'] });
    await until('it has its tag', async () => (await records(page, 'received'))[0]?.tagIds?.length === 1);
    await h.sleep(500);
    assert.equal(await page.evaluate(() => window.lists), 1, 'only that the tag was used is written');
    await page.evaluate(() => Object.assign(window, { full: true, lists: 0 }));
    await send(home, id, { text: 'a plan', tags: ['work', 'ideas'] });
    await go(page, 'inbox');
    await hasTags(page, 'a plan', 'work', 'ideas');
    for (const text of ['more', 'and more', 'still more']) {
        // what arrives meanwhile is no reason to try again
        await send(home, id, { text });
        await item(page, text).waitFor();
        await h.sleep(800);
    }
    const { tries, lists } = await page.evaluate(() => ({ tries: window.tries, lists: window.lists }));
    assert.equal(tries, 2, 'once, and once more on a new connection');
    assert.ok(lists <= 4, `${lists} times`);
    await page.evaluate(() => {
        window.full = false;
    });
    await until('it has its tags', async () => (await records(page, 'received')).find((r) => r.text === 'a plan').tagIds, 45_000);
    h.complaints.length = 0; // about the storage that was full
});

test('a merge that is refused takes no tag away, and is told', async () => {
    const home = await h.household('Desk');
    const [, target] = await make(home, { name: 'old' }, { name: 'new' });
    const page = await h.joined(home);
    await send(home, await ownId(home), { text: 'a plan', tags: ['old'] });
    await go(page, 'inbox');
    await hasTags(page, 'a plan', 'old');
    await tagsPage(page);
    h.cut();
    await rowOf(page, 'old').click();
    await page.click('#tagMerge');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.click('#askYes');
    await hasRows(page, 'new');
    await page.click('#backButton');
    await page.click('#backButton');
    await hasTags(page, 'a plan', 'new');
    await tag(page, 'a plan', 'ideas');
    await hasTags(page, 'a plan', 'new', 'ideas');
    await change(home, { op: 'delete', id: target });
    h.restore();
    await wake(page);
    await hasTags(page, 'a plan', 'old', 'ideas');
    const notice = page.locator('#notices .card', { hasText: "“old” wasn't merged" });
    await notice.waitFor();
    await h.shot(page, 'phone-merge-refused');
    await notice.getByRole('button', { name: 'OK' }).click();
    await notice.waitFor({ state: 'detached' });
});

test('told to wait, no way of asking the server goes before that time', async () => {
    const home = await h.household('Desk');
    await make(home, { name: 'work' });
    const page = await h.joined(home);
    const other = await page.context().newPage();
    await other.goto(`${h.ORIGIN}/app`);
    for (const tab of [page, other]) {
        await tagsPage(tab);
        await hasRows(tab, 'work');
    }
    await h.sleep(1000);
    let asked = 0;
    let refusing = true;
    h.line.onAny = async (req, res) => {
        if (!req.url.startsWith('/api/v1/tags')) return false;
        asked++;
        if (refusing)
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '9' }).end('{"error":{"code":"rate_limited","message":"Too often."}}');
        return refusing;
    };
    await makeHere(page, 'one');
    await until('it asked', () => asked === 1);
    const until9 = Date.now() + 9000;
    await makeHere(page, 'two');
    await makeHere(other, 'three');
    await Promise.all([wake(page), wake(other)]);
    await make(home, { name: 'elsewhere' });
    h.hangUp();
    await h.sleep(Math.max(0, until9 - Date.now() - 1500));
    assert.equal(asked, 1);
    refusing = false;
    await h.sleep(2500);
    await Promise.all([wake(page), makeHere(page, 'four')]);
    await until('the server has them', async () => (await listed(home)).length === 6);
});

test('with 500 tags, a new name stays on what came with it, and joins the list once there is room', async () => {
    const home = await h.household('Desk');
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(...(await make(home, ...Array.from({ length: 100 }, (_, n) => ({ name: `tag ${i * 100 + n}` })))));
    const page = await h.joined(home);
    await showsChips(page, 'tag 0', 'tag 1', 'tag 10');
    await send(home, await ownId(home), { text: 'a plan', tags: ['tag 7', 'brand new'] });
    await go(page, 'inbox');
    await until('the list was looked at', async () => (await records(page, 'received'))[0]?.tagIds);
    await h.sleep(500);
    await hasTags(page, 'a plan', 'tag 7', 'brand new');
    assert.deepEqual((await records(page, 'received'))[0].tags, ['tag 7', 'brand new']);
    await item(page, 'a plan')
        .getByRole('button', { name: /^Tags of/ })
        .click();
    await page.fill('#itemTag', 'one too many');
    await page.click('#itemTagsSave');
    await page.locator('#itemTagsError', { hasText: 'You have 500 tags, which is the most.' }).waitFor();
    await page.click('#itemTagsCancel');
    await tag(page, 'a plan', 'tag 8');
    await hasTags(page, 'a plan', 'tag 7', 'brand new', 'tag 8');
    await h.pane(page, 'send');
    await page.fill('#message', 'a cake');
    await page.fill('#tag', 'another');
    await page.click('#sendButton');
    assert.deepEqual((await h.received(home.pc))[0].tags, ['another']);
    await go(page, 'inbox');
    await change(home, { op: 'delete', id: ids[0] }, { op: 'delete', id: ids[1] });
    await until('both joined', async () => (await listed(home)).filter(([name]) => ['another', 'brand new'].includes(name)).length === 2);
    await hasTags(page, 'a plan', 'tag 7', 'brand new', 'tag 8');
    await until('it is one of the list here', async () => (await waiting(page)) === 0);
});

test('sent again, something goes with the names its tags have now', async () => {
    const home = await h.household('Desk');
    const [work] = await make(home, { name: 'work' });
    const page = await h.joined(home);
    await showsChips(page, 'work');
    h.cut();
    await page.locator('#tagList button', { hasText: 'work' }).click();
    await page.fill('#message', 'a cake');
    await page.click('#sendButton');
    await h.pane(page, 'activity');
    await page.locator('#activityList li', { hasText: 'a cake' }).getByRole('button', { name: 'Cancel' }).click();
    h.restore();
    await change(home, { op: 'change', id: work, name: 'office' });
    await wake(page);
    await h.pane(page, 'send');
    await showsChips(page, 'office');
    await h.pane(page, 'activity');
    await page.locator('#activityList li', { hasText: 'a cake' }).getByRole('button', { name: 'Send again' }).click();
    assert.deepEqual((await h.received(home.pc))[0].tags, ['office']);
});

test('a message that names a tag twice shows it once', async () => {
    const home = await h.household('Desk');
    h.line.onAny = h.changing(['/api/v1/server'], (body) => {
        body.features = body.features.filter((f) => f !== 'tags');
    });
    const page = await h.joined(home);
    const id = await ownId(home);
    await send(home, id, { text: 'a plan', tags: ['work', 'Work', 'home', 'work'] });
    await go(page, 'inbox');
    await item(page, 'a plan').waitFor();
    await send(home, id, { text: 'a cake' });
    await item(page, 'a cake').waitFor();
    await hasTags(page, 'a plan', 'work', 'home');
});

test('signing out waits only so long for the tags, and nothing of them comes back', async () => {
    const home = await h.household('Desk');
    const page = await h.joined(home);
    await tagsPage(page);
    let answer;
    const held = new Promise((ok) => {
        answer = ok;
    });
    h.line.onAny = async (req, res) => {
        if (!req.url.startsWith('/api/v1/tags')) return false;
        const body = await (await h.upstream(req)).text(); // it's still signed in here
        await held;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
        return true;
    };
    await make(home, { name: 'secret' });
    await makeHere(page, 'secret too');
    await page.click('#backButton');
    await page.click('#signOut');
    await page.locator('#signInView').waitFor({ timeout: 8000 });
    await until('the tags are erased', async () => !JSON.stringify(await records(page, 'values')).includes('secret'));
    answer();
    await h.sleep(1500);
    assert.ok(!JSON.stringify(await records(page, 'values')).includes('secret'));
});
