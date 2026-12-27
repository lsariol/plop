// Finding things in the Inbox, and how each kind of thing looks there.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as h from './harness.mjs';
import { go, item, ownId, send, until } from './receive.mjs';

before(() => h.setup());
after(h.teardown);
afterEach(async () => {
    h.restore();
    for (const c of h.browser.contexts()) await c.close();
});

const shown = async (page) =>
    await page
        .locator('#inboxList .item')
        .evaluateAll((all) =>
            all.map(
                (row) =>
                    row.querySelector('.item-text, .address, .file-name, .picture')?.ariaLabel ??
                    row.querySelector('.item-text, .address, .file-name').textContent,
            ),
        );
/** In any order: small things overtake bigger ones on their way. */
const shows = (page, ...what) => until(`only ${what}`, async () => (await shown(page)).sort().join('|') === what.toSorted().join('|'), 8_000);
/** A small picture, made by the page. */
const picture = async (page, type = 'image/jpeg', color = 'teal') =>
    Buffer.from(
        await page.evaluate(
            ([kind, fill]) => {
                const canvas = document.createElement('canvas');
                [canvas.width, canvas.height] = [900, 600];
                const context = canvas.getContext('2d');
                const gradient = context.createLinearGradient(0, 0, 900, 600);
                gradient.addColorStop(0, fill);
                gradient.addColorStop(1, 'gold');
                context.fillStyle = gradient;
                context.fillRect(0, 0, 900, 600);
                return canvas.toDataURL(kind).split(',')[1];
            },
            [type, color],
        ),
        'base64',
    );

/** An Inbox with one of everything. */
async function filled() {
    const home = await h.household('Desk');
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    const id = await ownId(home);
    const from = (pc, content) => send({ pc }, id, content);
    await from(home.pc, { text: 'Buy milk and Käse', tags: ['errands'] });
    await from(laptop, { text: 'https://www.example.com/recipes/apple-pie?serves=4', tags: ['kitchen'] });
    await from(home.pc, { files: [{ name: 'invoice March.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4') }] });
    await from(laptop, { files: [{ name: 'beach.jpg', type: 'image/jpeg', data: await picture(page) }], tags: ['holiday'] });
    await from(home.pc, { files: [{ name: 'waves.mp4', type: 'video/mp4', data: Buffer.from('no video') }] });
    await go(page, 'inbox');
    await until('all five', async () => (await page.locator('#inboxList .item').count()) === 5);
    return { home, laptop, page, id, from };
}
const MILK = 'Buy milk and Käse';
const PIE = 'https://www.example.com/recipes/apple-pie?serves=4';
const INVOICE = 'invoice March.pdf';
const BEACH = 'Open beach.jpg';
const WAVES = 'Open the video waves.mp4';

test('searching: small until it is used, then by words, names, tags and senders', async () => {
    const { page } = await filled();
    assert.equal(await page.locator('#searchForm').isVisible(), false);
    await h.shot(page, 'phone-inbox-kinds');
    await page.click('#inboxSearch');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'searchWords');
    assert.equal(await page.locator('#searchFound').isVisible(), false);
    await shows(page, WAVES, BEACH, INVOICE, PIE, MILK);
    for (const [words, ...found] of [
        ['MILK', MILK],
        ['kase', MILK],
        ['apple pie', PIE],
        ['example.com', PIE],
        ['march', INVOICE],
        ['holi', BEACH],
        ['laptop', BEACH, PIE],
        ['desk milk', MILK],
    ]) {
        await page.fill('#searchWords', words);
        await shows(page, ...found);
    }
    assert.equal(await page.locator('#searchCount').innerText(), '1 of 5 things');
    await h.shot(page, 'phone-search');

    await page.fill('#searchWords', 'nothing like it');
    await page.locator('#nothingText', { hasText: 'Nothing here matches. Clear the search to see everything in your Inbox.' }).waitFor();
    await h.shot(page, 'phone-search-nothing');
    await page.click('#nothingClear');
    await shows(page, WAVES, BEACH, INVOICE, PIE, MILK);
    assert.equal(await page.inputValue('#searchWords'), '');

    // Closing it leaves nothing hidden.
    await page.fill('#searchWords', 'nothing like it');
    await page.locator('#inboxNothing').waitFor();
    await page.click('#inboxSearch');
    assert.equal(await page.locator('#searchForm').isVisible(), false);
    assert.equal(await page.locator('#inboxNothing').isVisible(), false);
    await shows(page, WAVES, BEACH, INVOICE, PIE, MILK);
    await page.click('#inboxSearch');
    await page.fill('#searchWords', 'milk');
    await page.keyboard.press('Escape');
    await shows(page, WAVES, BEACH, INVOICE, PIE, MILK);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'inboxSearch');
});

test('filters: by tag, device and kind, also together, and clear about it', async () => {
    const { page } = await filled();
    await page.click('#inboxSearch');
    for (const [kind, ...found] of [
        ['text', MILK],
        ['link', PIE],
        ['photo', BEACH],
        ['video', WAVES],
        ['file', INVOICE],
    ]) {
        await page.selectOption('#searchKind', kind);
        await shows(page, ...found);
    }
    await page.selectOption('#searchKind', '');
    assert.deepEqual(await page.locator('#searchTag option').allTextContents(), ['Any tag', 'errands', 'holiday', 'kitchen']);
    assert.deepEqual(await page.locator('#searchSender option').allTextContents(), ['Any device', 'Desk', 'Laptop']);
    await page.selectOption('#searchSender', { label: 'Laptop' });
    await shows(page, BEACH, PIE);
    assert.ok(await page.locator('#searchSender').evaluate((e) => e.classList.contains('chosen')));
    await page.selectOption('#searchTag', { label: 'kitchen' });
    await shows(page, PIE);
    await h.shot(page, 'phone-search-filters');
    await page.click('#searchClear');
    await shows(page, WAVES, BEACH, INVOICE, PIE, MILK);
    assert.deepEqual(await page.locator('.filters select').evaluateAll((all) => all.map((s) => s.value)), ['', '', '']);
});

test('a filter follows a tag that is renamed or deleted elsewhere', async () => {
    const { home, page } = await filled();
    const change = async (name, more) => {
        const { id } = (await home.pc.do('tags')).tags.find((t) => t.name === name);
        await home.pc.do('change-tags', { body: JSON.stringify({ changes: [{ id, ...more }] }) });
    };
    await until('the server has the tags', async () => (await home.pc.do('tags')).tags.length === 3);
    await page.click('#inboxSearch');
    await page.selectOption('#searchTag', { label: 'kitchen' });
    await shows(page, PIE);
    await change('kitchen', { op: 'change', name: 'cooking' });
    await page.locator('#searchTag option', { hasText: 'cooking' }).waitFor({ state: 'attached' });
    await shows(page, PIE);
    await page.locator('#searchTag').blur();
    await change('cooking', { op: 'delete' });
    await shows(page, WAVES, BEACH, INVOICE, PIE, MILK);
});

test('what the search hides is neither picked, deleted nor counted as seen', async () => {
    const { page, from, laptop } = await filled();
    await until('all seen', async () => !(await page.locator('#inboxTab .count').isVisible()));
    await page.click('#inboxSelect');
    await page.click('#selectionAll');
    await page.locator('#selectionText', { hasText: '5 things selected' }).waitFor();
    await page.click('#inboxSearch');
    await page.selectOption('#searchKind', 'photo');
    await page.locator('#selectionText', { hasText: '1 thing selected' }).waitFor();
    await page.selectOption('#searchKind', '');
    await page.locator('#selectionText', { hasText: '1 thing selected' }).waitFor(); // what was hidden isn't picked any more
    await page.selectOption('#searchKind', 'photo');
    await from(laptop, { text: 'just now' });
    await page.locator('#searchNews', { hasText: '1 new thing is hidden by the search.' }).waitFor();
    assert.match(await page.locator('#inboxTab .count').innerText(), /^1\s+new$/);
    await h.shot(page, 'phone-search-news');
    await page.click('#selectionDelete');
    await page.locator('#askTitle', { hasText: 'Delete “beach.jpg”?' }).waitFor();
    await page.click('#askYes');
    await page.locator('#nothingText').waitFor();
    await page.click('#nothingClear');
    await shows(page, 'just now', WAVES, INVOICE, PIE, MILK);
    await until('now it is seen', async () => !(await page.locator('#inboxTab .count').isVisible()));
});

test('a link is a card, a video plays on a tap, and a file says what it is', async () => {
    const { page, from, home } = await filled();
    const link = item(page, 'apple-pie').locator('.link-card');
    assert.deepEqual([await link.getAttribute('href'), await link.getAttribute('rel')], [PIE, 'noopener noreferrer']);
    assert.equal(await link.locator('strong').innerText(), 'example.com');
    assert.equal(await item(page, INVOICE).locator('.ending').innerText(), 'PDF');
    await item(page, 'waves.mp4').locator('.picture-name').waitFor(); // it can't be shown, so there's its name
    await from(home.pc, { text: 'Look at https://example.com', files: [{ name: 'noending', data: Buffer.from('x') }] });
    const mixed = item(page, 'Look at');
    await mixed.waitFor();
    assert.equal(await mixed.locator('.link-card').count(), 0);
    assert.equal(await mixed.locator('.ending svg').count(), 1);
});

test('a video shows one of its frames, with a play mark', { skip: h.kind !== 'chromium' }, async () => {
    const { page, from, home } = await filled();
    const video = Buffer.from(
        await page.evaluate(async () => {
            const canvas = document.createElement('canvas');
            [canvas.width, canvas.height] = [320, 200];
            const context = canvas.getContext('2d');
            const recorder = new MediaRecorder(canvas.captureStream(20), { mimeType: 'video/webm' });
            const parts = [];
            recorder.ondataavailable = ({ data }) => parts.push(data);
            recorder.start();
            for (let i = 0; i < 20; i++) {
                context.fillStyle = `hsl(${i * 10} 80% 50%)`;
                context.fillRect(0, 0, 320, 200);
                await new Promise((ok) => {
                    setTimeout(ok, 50);
                });
            }
            await new Promise((ok) => {
                recorder.onstop = ok;
                recorder.stop();
            });
            return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
        }),
    );
    await from(home.pc, { files: [{ name: 'party.webm', type: 'video/webm', data: video }] });
    const tile = page.getByRole('button', { name: 'Open the video party.webm' });
    await tile.locator('img').waitFor();
    assert.ok((await tile.locator('img').evaluate((img) => img.naturalWidth)) > 0);
    await tile.locator('.play').waitFor();
    await h.shot(page, 'phone-inbox-video');
    await tile.click();
    await page.waitForFunction(() => document.querySelector('#filePreview video')?.videoWidth === 320);
});

test('2,000 things: finding stays quick', async (t) => {
    const { page } = await filled();
    await page.evaluate(
        () =>
            new Promise((ok, no) => {
                const request = indexedDB.open('plop');
                request.onerror = () => no(request.error);
                request.onsuccess = () => {
                    const transaction = request.result.transaction('received', 'readwrite');
                    const store = transaction.objectStore('received');
                    store.getAll().onsuccess = ({ target: { result } }) => {
                        for (let i = 0; i < 2000; i++) {
                            const like = result[i % result.length];
                            const text = (like.text || i % 2 === 0) && `${like.text} ${'and so on, '.repeat(i % 40)} number ${i}`;
                            store.put({
                                ...like,
                                id: `${String(i).padStart(4, '0')}${like.id.slice(4)}`,
                                text: text || '',
                                at: like.at - i * 60_000,
                                seen: true,
                            });
                        }
                    };
                    transaction.oncomplete = () => {
                        request.result.close();
                        ok();
                    };
                };
            }),
    );
    await page.reload();
    await page.locator('.destination').first().waitFor();
    await go(page, 'inbox');
    await page.click('#inboxSearch');
    // A phone is about four times slower than this.
    const slower = h.kind === 'chromium' ? await page.context().newCDPSession(page) : null;
    await slower?.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const times = await page.evaluate(async () => {
        const input = document.querySelector('#searchWords');
        const all = [];
        for (const words of ['n', 'nu', 'num', 'numb', 'number 1', 'number 19', 'number 199', 'invoice', 'lap', '']) {
            const start = performance.now();
            input.value = words;
            input.dispatchEvent(new Event('input'));
            document.body.getBoundingClientRect();
            all.push(Math.round(performance.now() - start));
            await new Promise((ok) => {
                setTimeout(ok);
            });
        }
        return all;
    });
    t.diagnostic(`ms for each letter: ${times.join(', ')}`);
    const [middle] = times.toSorted((a, b) => a - b).slice(times.length / 2);
    assert.ok(middle < 300, `${times}`); // with nothing else going on it takes about 80
    await page.fill('#searchWords', 'number 1990');
    await until('the one', async () => (await page.locator('#inboxList .item').count()) === 1);
    assert.match(await page.locator('#searchCount').innerText(), /^1 of 20\d\d things$/);
});

test('before something is deleted, it says what, and what becomes of it', async () => {
    const { page, from, home } = await filled();
    const deletes = async (words, title, text) => {
        await item(page, words)
            .getByRole('button', { name: /^Delete/ })
            .click();
        await page.locator('#askTitle').waitFor();
        assert.deepEqual([await page.locator('#askTitle').innerText(), await page.locator('#askText').innerText()], [title, text]);
        await page.locator('#askDialog').getByRole('button', { name: 'Cancel' }).click();
    };
    const stays = 'What was saved outside of Plop stays, and so does what is on your other devices.';
    await deletes(MILK, `Delete “${MILK}”?`, `This message is deleted from this device for good. ${stays}`);
    await deletes(INVOICE, `Delete “${INVOICE}”?`, `This file is deleted from this device for good. ${stays}`);
    await from(home.pc, {
        text: `Both of them ${'and more '.repeat(20)}`,
        files: [
            { name: 'a.bin', data: Buffer.from('x') },
            { name: 'b.bin', data: Buffer.from('y') },
        ],
    });
    await item(page, 'Both of them').waitFor();
    await deletes('Both of them', 'Delete “a.bin and 1 more”?', `This message and its 2 files are deleted from this device for good. ${stays}`);
    await page.click('#inboxSelect');
    for (const words of [MILK, INVOICE, 'Both of them']) await item(page, words).locator('.pick input').check();
    await h.shot(page, 'phone-selected');
    await page.click('#selectionDelete');
    await page.locator('#askTitle', { hasText: 'Delete 3 things?' }).waitFor();
    const text = await page.locator('#askText').innerText();
    for (const title of ['a.bin and 1 more', INVOICE, MILK]) assert.ok(text.includes(`“${title}”`), text);
    assert.ok(text.endsWith(`” are deleted from this device for good. ${stays}`), text);
    await h.shot(page, 'phone-delete-several', false);
    await page.locator('#askDialog').getByRole('button', { name: 'Cancel' }).click();
    await page.click('#selectionAll');
    await page.click('#selectionDelete');
    await page.locator('#askText', { hasText: ' and 3 more are deleted' }).waitFor();
    await page.click('#askYes');
    await until('all gone', async () => (await page.locator('#inboxList .item').count()) === 0);
});

test('no field is so small that an iPhone would zoom in on it', async () => {
    const { page } = await filled();
    await page.click('#inboxSearch');
    const small = await page.evaluate(() =>
        [...document.querySelectorAll('input:not([type=radio], [type=checkbox], [type=file]), select, textarea')]
            .filter((field) => parseFloat(getComputedStyle(field).fontSize) < 16)
            .map((field) => field.id),
    );
    assert.deepEqual(small, []);
});
