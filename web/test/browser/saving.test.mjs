// What can be done with what a phone received: saving it, picking parts of it, and deleting or moving those.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';
import { go, item, kept, own, photos, records, send, sheet, until } from './receive.mjs';

before(() => h.setup());
after(h.teardown);
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { onAny: null, onChunk: null, rate: 0 });
    for (const c of h.browser.contexts()) await c.close();
});

const FILE = (name, seed = 3, size = 5000) => ({ name, size, seed, type: 'application/x-thing' });
const deviceOf = async (home) => (await home.pc.do('devices')).find((d) => d.state === 'trusted' && d.name !== 'Desk PC').id;
const saved = async (page) => (await records(page, 'received')).filter((r) => r.state === 'saved' && !r.gone);

/** A device with these in its Inbox, and what stands in for its share sheet. */
async function phoneWith(contents, { options, navigator = { standalone: true } } = {}) {
    const home = await h.household();
    const page = await h.joined(home, options);
    await sheet(page, navigator);
    const id = await deviceOf(home);
    const files = await photos(page, 3);
    for (const content of typeof contents === 'function' ? contents(files) : contents) await send(home, id, content);
    await go(page, 'inbox');
    await until('all are here', async () => (await saved(page)).length === (typeof contents === 'function' ? contents(files) : contents).length);
    return { home, page, id };
}

const buttons = (place) => place.locator('.buttons button:visible').allInnerTexts();
const button = (page, words, name) => item(page, words).locator('.buttons').getByText(name, { exact: true });
const said = (page, words) => page.locator('.toast', { hasText: words }).waitFor();
const shared = (page) => page.evaluate(() => window.shared);
const closeSheet = (page, isClosed) =>
    page.evaluate((value) => {
        window.closeSheet = value;
    }, isClosed);
const file = (page, name) =>
    page
        .locator('#inboxList')
        .getByRole('button', { name: new RegExp(`${name.replace('.', '\\.')}`) })
        .first();
const isSelected = (page, words) => page.locator('#selectionText').getByText(words, { exact: true }).waitFor();
const selectionButton = (page, name) => page.locator('#selection .buttons').getByText(name, { exact: true });
const besideIt = (page) => page.mouse.click(5, 5);

test('an iPhone saves photos to Photos and other files to Files, says how once, and what came of it', async () => {
    const { page } = await phoneWith((pictures) => [
        { text: 'three photos', files: pictures },
        { text: 'one paper', files: [FILE('letter.pdf')] },
        { files: [...pictures.slice(0, 2), FILE('mixed.pdf')] },
        { text: 'the odd one', files: [FILE('odd.bin')] },
        { text: 'only words' },
    ]);
    const mixed = item(page, 'mixed.pdf');
    await button(page, 'three photos', 'Save to Photos').click();
    await page.locator('#askTitle', { hasText: 'Next, tap “Save 3 Images”' }).waitFor();
    await h.shot(page, 'phone-save-hint', false);
    await closeSheet(page, true);
    await page.click('#askYes');
    await said(page, 'Nothing was saved.');
    assert.equal(await page.locator('.toast .icon').isVisible(), false, 'no check mark');
    await closeSheet(page, false);
    await button(page, 'three photos', 'Save to Photos').click();
    await said(page, 'Done. 3 photos went where you chose.');
    await h.shot(page, 'phone-saved', false);
    assert.equal(await page.locator('#askDialog').isVisible(), false, 'explained once');
    assert.deepEqual(await shared(page), [['IMG_0.jpg', 'IMG_1.jpg', 'IMG_2.jpg']]);

    assert.deepEqual(await buttons(item(page, 'one paper')), ['Save to Files', 'Copy text', 'Tags', 'Delete']);
    await button(page, 'one paper', 'Save to Files').click();
    await page.locator('#askTitle', { hasText: 'Next, tap “Save to Files”' }).waitFor();
    await page.locator('#askDialog button[value=no]').click();
    await said(page, 'Nothing was saved.');
    await button(page, 'one paper', 'Save to Files').click();
    await page.click('#askYes');
    await said(page, 'Done. 1 file went where you chose.');

    // Photos goes with Photos, and the rest with Files.
    assert.deepEqual(await buttons(mixed), ['Save to Photos', 'Save to Files', 'Tags', 'Delete']);
    await mixed.getByText('Save to Photos', { exact: true }).click();
    await until('its photos', async () => (await shared(page)).length === 3);
    await mixed.getByText('Save to Files', { exact: true }).click();
    await until('its paper', async () => (await shared(page)).length === 4);
    assert.deepEqual((await shared(page)).slice(1), [['letter.pdf'], ['IMG_0.jpg', 'IMG_1.jpg'], ['mixed.pdf']]);

    // What the sheet doesn't take is a download, which may show a page without a way back.
    let downloads = 0;
    page.on('download', () => {
        downloads++;
    });
    await button(page, 'the odd one', 'Save to Files').click();
    await page.locator('#askText', { hasText: 'close Plop and open it again' }).waitFor();
    await page.locator('#askDialog button[value=no]').click();
    await button(page, 'the odd one', 'Save to Files').click();
    await page.locator('#askText', { hasText: 'close Plop and open it again' }).waitFor();
    assert.equal(downloads, 0);
    await Promise.all([page.waitForEvent('download'), page.click('#askYes')]);
    await said(page, 'Downloading 1 file.');
    await h.shot(page, 'phone-inbox-saving');
});

test('text is copied or saved to Notes, and a computer without Notes only copies', async () => {
    const { page } = await phoneWith([{ text: 'milk and bread' }, { text: 'https://example.com/recipe' }]);
    assert.deepEqual(await buttons(item(page, 'milk')), ['Copy', 'Save to Notes', 'Tags', 'Delete']);
    assert.deepEqual(await buttons(item(page, 'example.com')), ['Copy', 'Save to Notes', 'Tags', 'Delete']);
    await button(page, 'milk', 'Copy').click();
    await said(page, 'Copied');
    await button(page, 'milk', 'Save to Notes').click();
    await page.locator('#askTitle', { hasText: 'Next, tap “Notes”' }).waitFor();
    await page.click('#askYes');
    await said(page, 'Done. The text went where you chose.');
    assert.deepEqual([await page.evaluate(() => window.copied), await shared(page)], [['milk and bread'], ['milk and bread']]);

    const { page: computer } = await phoneWith([{ text: 'milk' }, { text: 'a paper', files: [FILE('letter.pdf')] }], {
        options: { desktop: true },
        navigator: {},
    });
    assert.deepEqual(await buttons(item(computer, 'milk')), ['Copy', 'Tags', 'Delete']);
    assert.equal((await buttons(item(computer, 'a paper')))[0], 'Download');
});

test('Android saves straight away, and can still share files', async () => {
    const { page } = await phoneWith((pictures) => [{ text: 'two photos', files: pictures.slice(0, 2) }, { text: 'milk' }], {
        options: { agent: h.ANDROID },
        navigator: {},
    });
    assert.deepEqual(await buttons(item(page, 'milk')), ['Copy', 'Save to Notes', 'Tags', 'Delete']);
    assert.deepEqual(await buttons(item(page, 'two photos')), ['Download', 'Copy text', 'Share', 'Tags', 'Delete']);
    const names = [];
    page.on('download', async (download) => {
        names.push(download.suggestedFilename());
    });
    await button(page, 'two photos', 'Download').click();
    await said(page, 'Downloading 2 photos.');
    await until('both', async () => names.length === 2);
    await button(page, 'two photos', 'Share').click();
    await said(page, 'Done. 2 photos went where you chose.');
    await closeSheet(page, true);
    await button(page, 'two photos', 'Share').click();
    await said(page, 'Nothing was shared.');
    await button(page, 'milk', 'Save to Notes').click();
    await page.locator('#askTitle', { hasText: 'Next, tap your notes app' }).waitFor();
});

test('a tap beside an opened picture closes it, and so do Escape and a swipe down', async () => {
    const { page } = await phoneWith((pictures) => [{ files: pictures.slice(0, 1) }]);
    const dialog = page.locator('#fileDialog');
    const open = async () => {
        await file(page, 'IMG_0.jpg').click();
        await page.waitForFunction(() => document.querySelector('#filePreview img')?.naturalWidth > 0);
    };
    const closed = () => dialog.waitFor({ state: 'hidden' });
    await open();
    await page.locator('#filePreview img').click();
    await page.locator('#fileTitle').click();
    await h.sleep(200);
    assert.equal(await dialog.isVisible(), true, 'a tap on the picture or its name leaves it open');
    await besideIt(page);
    await closed();
    await open();
    await page.keyboard.press('Escape');
    await closed();
    await open();
    const swipe = (dx, dy) =>
        page.evaluate(
            ([across, down]) => {
                const target = document.querySelector('#filePreview img');
                const event = (type, x, y) => {
                    const touch = { identifier: 1, target, clientX: x, clientY: y };
                    const made = new Event(type, { bubbles: true });
                    Object.defineProperties(made, { touches: { value: type === 'touchend' ? [] : [touch] }, changedTouches: { value: [touch] } });
                    target.dispatchEvent(made);
                };
                event('touchstart', 100, 200);
                event('touchend', 100 + across, 200 + down);
            },
            [dx, dy],
        );
    for (const [across, down] of [
        [0, 40],
        [200, 100],
        [0, -200],
    ])
        await swipe(across, down);
    await h.sleep(200);
    assert.equal(await dialog.isVisible(), true, 'only a swipe down closes it');
    await swipe(10, 200);
    await closed();
    // Closing it opened nothing else, and what's saved from there says so in front of it.
    await open();
    await dialog.getByRole('button', { name: 'Save to Photos' }).click();
    await page.locator('#askTitle', { hasText: 'Next, tap “Save Image”' }).waitFor();
    await page.click('#askYes');
    await dialog.locator('.toast', { hasText: 'Done. 1 photo went where you chose.' }).waitFor();
    await h.shot(page, 'phone-photo-saved', false);
    await page.click('#fileClose');
    await closed();
});

test('whole things and single files are picked together, and saved together', async () => {
    const { page } = await phoneWith((pictures) => [
        { text: 'From Sunday', files: [...pictures, FILE('menu.pdf')] },
        { text: 'Two papers', files: [FILE('a.pdf'), FILE('b.pdf')] },
        { text: 'only words' },
        { text: 'stays' },
    ]);
    await page.click('#inboxSelect');
    await page.locator('#selectionText', { hasText: 'Tap things, or single photos and files in them.' }).waitFor();
    assert.equal(await selectionButton(page, 'Delete').isDisabled(), true);
    await file(page, 'IMG_0.jpg').click();
    await file(page, 'IMG_2.jpg').click();
    assert.equal(await page.locator('#fileDialog').isVisible(), false, 'a tap picks and opens nothing');
    await isSelected(page, '2 files selected');
    await file(page, 'b.pdf').click();
    await item(page, 'only words').locator('.item-text').click();
    await isSelected(page, '1 thing and 3 files selected');
    await item(page, 'From Sunday').locator('.some', { hasText: '2 of 5' }).waitFor();
    assert.equal(
        await item(page, 'From Sunday')
            .locator('.pick input')
            .evaluate((box) => box.indeterminate),
        true,
    );
    assert.equal(await file(page, 'IMG_0.jpg').getAttribute('aria-pressed'), 'true');
    assert.equal(await file(page, 'IMG_1.jpg').getAttribute('aria-pressed'), 'false');
    await h.shot(page, 'phone-select-parts');
    await selectionButton(page, 'Save to Photos').click();
    await page.click('#askYes');
    await said(page, 'Done. 2 photos went where you chose.');
    await selectionButton(page, 'Save to Files').click();
    await page.click('#askYes');
    await said(page, 'Done. 1 file went where you chose.');
    assert.deepEqual(await shared(page), [['IMG_0.jpg', 'IMG_2.jpg'], ['b.pdf']]);
    await selectionButton(page, 'Copy text').click();
    await said(page, 'Copied');
    assert.deepEqual(await page.evaluate(() => window.copied), ['only words']);

    // The message alone, all of a thing by its box, and letting go again.
    await item(page, 'Two papers').getByRole('button', { name: 'Select the message' }).click();
    await isSelected(page, '1 thing, 1 message and 3 files selected');
    await file(page, 'a.pdf').click();
    await isSelected(page, '2 things and 2 files selected');
    assert.equal(await item(page, 'Two papers').locator('.pick input').isChecked(), true);
    await item(page, 'From Sunday').locator('.pick').click();
    await isSelected(page, '3 things selected');
    await item(page, 'From Sunday').locator('.pick').click();
    await isSelected(page, '2 things selected');
    await page.click('#inboxSelect');
    await file(page, 'IMG_0.jpg').click();
    await page.locator('#fileDialog').waitFor();
});

test('deleting one file leaves the rest of what it came with', async () => {
    const { page } = await phoneWith([{ text: 'three papers', files: [FILE('a.pdf', 1), FILE('b.pdf', 2), FILE('c.pdf', 3, 7000)] }, { text: 'stays' }]);
    const bytes = async () => Object.values(own(await kept(page))).reduce((sum, size) => sum + size, 0);
    const before = await bytes();
    const pickAndDelete = async (...names) => {
        await page.click('#inboxSelect');
        for (const name of names) await file(page, name).click();
        await selectionButton(page, 'Delete').click();
    };
    await pickAndDelete('b.pdf');
    await page.locator('#askTitle', { hasText: 'Delete “b.pdf”?' }).waitFor();
    assert.match(await page.locator('#askText').innerText(), /^This file is deleted from this device for good\. The rest of what came with it stays here\./);
    await h.shot(page, 'phone-delete-part', false);
    await page.locator('#askDialog button[value=no]').click();
    await isSelected(page, '1 file selected');
    assert.equal(await bytes(), before, 'nothing is gone before a yes');
    await selectionButton(page, 'Delete').click();
    await page.click('#askYes');
    await file(page, 'b.pdf').waitFor({ state: 'detached' });
    await until('its place is free again', async () => (await bytes()) === before - 5000);
    await page.reload();
    await page.locator('#sendView').waitFor();
    await go(page, 'inbox');
    assert.deepEqual(await item(page, 'three papers').locator('.file-name').allInnerTexts(), ['a.pdf', 'c.pdf']);
    // The one behind it is still found, and is itself.
    await file(page, 'c.pdf').click();
    await page.locator('#fileDialog').getByRole('button', { name: 'Save to Files' }).click();
    await page.click('#askYes');
    await until('it was shared', async () => (await shared(page)).length === 1);
    assert.deepEqual([await shared(page), await page.evaluate(() => window.sizes)], [[['c.pdf']], [7000]]);
    await page.click('#fileClose');

    await page.click('#inboxSelect');
    await item(page, 'three papers').getByRole('button', { name: 'Select the message' }).click();
    await file(page, 'a.pdf').click();
    await isSelected(page, '1 message and 1 file selected');
    await selectionButton(page, 'Delete').click();
    await page.locator('#askTitle', { hasText: 'Delete 1 message and 1 file?' }).waitFor();
    await page.click('#askYes');
    await until('only one is left', async () => (await page.locator('#inboxList .file-name').allInnerTexts()).join() === 'c.pdf');
    await pickAndDelete('c.pdf');
    await page.click('#askYes');
    await until('all of it is gone', async () => (await saved(page)).length === 1);
    assert.deepEqual(Object.keys(own(await kept(page))), []);
    await item(page, 'stays').waitFor();
});

test('a single file is moved to the PC, and only that is deleted here, once the PC has it', async () => {
    const { home, page } = await phoneWith([{ text: 'three papers', tags: ['work'], files: [FILE('a.pdf', 1), FILE('b.pdf', 2), FILE('c.pdf', 3)] }]);
    h.line.onChunk = (_req, res) => {
        res.writeHead(503, { 'Retry-After': '1' }).end();
        return true;
    };
    await page.click('#inboxSelect');
    await file(page, 'b.pdf').click();
    await selectionButton(page, 'Move to a PC').click();
    await page.locator('#moveTitle', { hasText: 'Move 1 file to a PC?' }).waitFor();
    await page.click('#moveYes');
    await item(page, 'three papers').locator('.moves', { hasText: '1 file of this:' }).waitFor();
    await h.shot(page, 'phone-move-part');
    // Until the PC has it, everything stays, and nothing of it can be deleted alone.
    await page.click('#inboxSelect');
    await file(page, 'a.pdf').click();
    await selectionButton(page, 'Delete').click();
    await page.locator('#selectionError', { hasText: 'being moved to a PC' }).waitFor();
    await page.click('#inboxSelect');
    assert.equal(await item(page, 'three papers').locator('.file').count(), 3);
    h.line.onChunk = null;
    const [got] = await h.received(home.pc, 1);
    assert.deepEqual([got.files.map(({ name }) => name), got.text ?? '', got.tags], [['b.pdf'], '', ['work']]);
    await until('it left', async () => (await item(page, 'three papers').locator('.file').count()) === 2);
    assert.deepEqual(await item(page, 'three papers').locator('.file-name').allInnerTexts(), ['a.pdf', 'c.pdf']);
    assert.equal((await home.pc.do('received')).received.length, 1, 'only once');
});

test('tags are for the whole thing, also when a file of it was picked', async () => {
    const { page } = await phoneWith([{ text: 'two papers', files: [FILE('a.pdf'), FILE('b.pdf')] }, { text: 'words' }]);
    await page.click('#inboxSelect');
    await file(page, 'a.pdf').click();
    await item(page, 'words').locator('.pick').click();
    await selectionButton(page, 'Add tags').click();
    await page.locator('#itemTagsTitle', { hasText: 'Add tags to 2 things' }).waitFor();
    await page.locator('#itemTagsNote', { hasText: 'not for a single file' }).waitFor();
    await page.fill('#itemTag', 'home');
    await h.shot(page, 'phone-tag-several', false);
    await page.click('#itemTagsSave');
    await said(page, 'Tagged 2 things.');
    for (const words of ['two papers', 'words']) await item(page, words).locator('.item-tags', { hasText: 'home' }).waitFor();
});

test('what an iPhone can only download has a button each, however often the Inbox is drawn', async () => {
    const { page } = await phoneWith([{ text: 'both', files: [{ ...FILE('odd.mov', 1), type: 'video/quicktime' }, FILE('odd.pdf', 2)] }]);
    const names = () =>
        item(page, 'both')
            .locator('.buttons button')
            .evaluateAll((all) => all.map((one) => one.getAttribute('aria-label')));
    const expected = [
        'Save to Files: odd.mov',
        'Save to Files: odd.pdf',
        ...['Copy the text of', 'Tags of', 'Delete'].map((what) => `${what} odd.mov and 1 more`),
    ];
    await until('its buttons', async () => (await names()).length === expected.length);
    for (let i = 0; i < 3; i++) {
        // each draws it again
        await page.click('#inboxSelect');
        await page.click('#inboxSelect');
    }
    assert.deepEqual(await names(), expected);
});

test('a selection with a file that the browser removed says so, and saves the rest', async () => {
    const { page } = await phoneWith([
        { text: 'lost', files: [FILE('a.pdf')] },
        { text: 'fine', files: [FILE('b.pdf')] },
    ]);
    const { id } = (await saved(page)).find(({ text }) => text === 'lost');
    await page.evaluate(
        async (name) => (await (await navigator.storage.getDirectory()).getDirectoryHandle('received')).removeEntry(name, { recursive: true }),
        id,
    );
    await page.reload();
    await page.locator('#sendView').waitFor();
    await go(page, 'inbox');
    await page.click('#inboxSelect');
    await item(page, 'lost').locator('.pick').click();
    const gone = page.locator('#selectionGone');
    await gone.getByText('The browser removed 1 file of these, so nothing can be saved.').waitFor();
    await page.click('#selectionAll');
    await gone.getByText('The browser removed 1 file of these, so only the rest can be saved.').waitFor();
    await h.shot(page, 'phone-select-gone');
    await selectionButton(page, 'Save to Files').click();
    await page.click('#askYes');
    await said(page, 'Done. 1 file went where you chose.');
    assert.deepEqual(await shared(page), [['b.pdf']]);
});

test('the move of a single file that was stopped too late: the thing says which one the PC has', async () => {
    const { home, page } = await phoneWith([{ text: 'three papers', files: [FILE('a.pdf', 1), FILE('b.pdf', 2), FILE('c.pdf', 3)] }]);
    await home.pc.do('mode', { mode: 'late' });
    await page.click('#inboxSelect');
    await file(page, 'b.pdf').click();
    await selectionButton(page, 'Move to a PC').click();
    await page.click('#moveYes');
    await until('the PC to have it', async () => ((await home.pc.do('received')).received ?? []).length === 1);
    await page.click('#movingStop');
    await page.locator('#moving').waitFor({ state: 'hidden' });
    await home.pc.do('confirm');
    await item(page, 'three papers').locator('.moves', { hasText: 'Desk PC got “b.pdf” already.' }).waitFor();
    await h.shot(page, 'phone-got-one');
    assert.equal(await file(page, 'b.pdf').count(), 1, 'it stays here too');
});

test('a file that was deleted in another tab is not moved from this one', async () => {
    const { home, page } = await phoneWith([{ text: 'three papers', files: [FILE('a.pdf', 1), FILE('b.pdf', 2), FILE('c.pdf', 3)] }]);
    const other = await page.context().newPage();
    await other.goto(`${h.ORIGIN}/app`);
    await other.locator('.destination .online').first().waitFor();
    await go(other, 'inbox');
    await other.click('#inboxSelect');
    await file(other, 'b.pdf').click();
    await selectionButton(other, 'Move to a PC').click();
    await other.locator('#moveYes:enabled').waitFor();
    await page.click('#inboxSelect');
    await file(page, 'b.pdf').click();
    await selectionButton(page, 'Delete').click();
    await page.click('#askYes');
    await file(page, 'b.pdf').waitFor({ state: 'detached' });
    await other.click('#moveYes');
    await other.locator('#moveError', { hasText: "That isn't here any more." }).waitFor();
    await other.locator('#moveDialog button[value=no]').click();
    assert.equal(await other.locator('#moving').isVisible(), false);
    const [record] = await saved(page);
    assert.deepEqual([record.move, record.partMove], [undefined, undefined]);
    assert.deepEqual(await home.pc.do('received'), { received: null, problems: null });
});
