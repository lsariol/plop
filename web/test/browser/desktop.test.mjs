import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as h from './harness.mjs';

before(() => h.setup());
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    Object.assign(h.line, { rate: 0 });
    assert.deepEqual(h.complaints, []);
    for (const c of h.browser.contexts()) await c.close();
});
const focused = (page) =>
    page.evaluate(() => document.activeElement.id || document.activeElement.getAttribute('aria-label') || document.activeElement.textContent.trim());
const tabTo = async (page, what) => {
    for (let i = 0; i < 40; i++) {
        if ((await focused(page)).startsWith(what)) return;
        await page.keyboard.press('Tab');
    }
    throw new Error(`Tab never reached ${what}`);
};

test('keyboard only: send, cancel, settings, remove', async () => {
    const home = await h.household();
    await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home, { desktop: true });
    await page.locator('.destination').nth(1).waitFor();
    await page.locator('body').press('Tab');
    await tabTo(page, 'settingsButton');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.name), 'destinationList');
    await page.keyboard.press('ArrowDown');
    await tabTo(page, 'message');
    await page.keyboard.type('typed only');
    await tabTo(page, 'tag');
    await page.keyboard.type('keys');
    await page.keyboard.press('Enter');
    await h.shot(page, 'desktop-keyboard');
    await tabTo(page, 'sendButton');
    await page.keyboard.press('Enter');
    await page.locator('.delivered').waitFor();
    await tabTo(page, 'message');
    await page.keyboard.type('with the shortcut');
    await page.keyboard.press('Control+Enter');
    await page.locator('.delivered').nth(1).waitFor();
    await page.reload();
    await page.locator('.destination').nth(1).waitFor();
    await tabTo(page, 'settingsButton');
    await page.keyboard.press('Enter');
    await page.locator('#settingsView').waitFor();
    assert.equal(await focused(page), 'settingsTitle');
    await tabTo(page, 'Remove Laptop');
    await page.keyboard.press('Enter');
    await page.locator('#removeDialog').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#removeDialog').waitFor({ state: 'hidden' });
    assert.equal(await focused(page), 'Remove Laptop');
    await page.keyboard.press('Enter');
    await tabTo(page, 'removeButton');
    await page.keyboard.press('Enter');
    await page.locator('#removeDialog').waitFor({ state: 'hidden' });
    await h.shot(page, 'desktop-settings');
});

test('paste and drop files, on a wide window', async () => {
    const home = await h.household();
    const page = await h.joined(home, { desktop: true });
    const drop = (kind) =>
        page.evaluate((k) => {
            const data = new DataTransfer();
            data.items.add(new File(['picture'], `${k}.txt`, { type: 'text/plain' }));
            const event =
                k === 'paste'
                    ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
                    : new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true });
            document.querySelector('#message').dispatchEvent(event);
        }, kind);
    await drop('paste');
    await drop('drop');
    await page.locator('#fileList li').nth(1).waitFor();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
    await page.setInputFiles('#fileInput', [
        { name: 'red.png', mimeType: 'image/png', buffer: png },
        { name: 'IMG_0001.HEIC', mimeType: 'image/heic', buffer: crypto.randomBytes(12e6) },
        {
            name: 'a very long file name that goes on and on and does not stop where other names would have stopped long ago.pdf',
            mimeType: 'application/pdf',
            buffer: Buffer.from('x'),
        },
    ]);
    await page.getByRole('button', { name: 'Remove drop.txt' }).click();
    await h.sleep(300);
    await page.fill('#message', 'Pancake recipe from Sunday, and a photo of how they turned out');
    await page.fill('#tag', 'recipes, weekend,');
    await page.press('#tag', 'Enter');
    await h.shot(page, 'desktop-composer');
    h.line.rate = 1.2e6;
    await page.click('#sendButton');
    await page.locator('.sending .state', { hasText: /[2-9]\d%|100%/ }).waitFor(); // on one PC the buffers swallow most of it at once
    await h.shot(page, 'desktop-sending');
    h.line.rate = 0;
    const [got] = await h.received(home.pc);
    assert.deepEqual(got.files.map((f) => f.name).slice(0, 2), ['paste.txt', 'red.png']);
    await page.locator('.delivered').waitFor();
});

test('nothing on any screen is wider than the phone, and touch targets are big enough', async () => {
    const home = await h.household();
    await h.scanIn(home.pc, 'A computer with quite a long name in the office');
    const page = await h.joined(home, { viewport: { width: 320, height: 640 } });
    const check = async (where) => {
        const bad = await page.evaluate(() => {
            const out = [];
            if (document.documentElement.scrollWidth > 320) out.push(`scrolls to ${document.documentElement.scrollWidth}`);
            for (const e of document.querySelectorAll('button, a, input, label.destination, textarea')) {
                const r = (e.closest('.check') ?? e).getBoundingClientRect(); // a tap on its words counts too
                if (r.width === 0 || (e.closest('.destination') && e.tagName === 'INPUT') || e.type === 'radio') continue;
                if (r.height < 43.5 || r.width < 43.5) out.push(`${e.id || e.textContent} ${r.width}x${r.height}`);
            }
            return out;
        });
        assert.deepEqual(bad, [], where);
    };
    await page.locator('.destination', { hasText: 'Desk PC' }).click();
    await page.fill('#tag', 'averyveryverylongtagthatneverendsandhasnospaces12');
    await page.press('#tag', 'Enter');
    await page.setInputFiles('#fileInput', [{ name: 'x'.repeat(120) + '.txt', mimeType: '', buffer: Buffer.from('x') }]);
    await check('main');
    await page.click('#sendButton');
    await page.locator('.delivered').waitFor();
    await h.pane(page, 'activity');
    await check('activity');
    await h.shot(page, 'narrow-activity');
    await h.pane(page, 'inbox');
    await check('inbox');
    await h.pane(page, 'send');
    await h.shot(page, 'narrow-main');
    await page.click('#settingsButton');
    await check('settings');
    await h.shot(page, 'narrow-settings');
    await page.click('#addDevice');
    await page.locator('#inviteQR svg').waitFor();
    await check('add');
    await page.click('#inviteDone');
    for (const path of ['/', '/phone']) {
        await page.goto(h.ORIGIN + path);
        await check(path);
    }
    await page.goto(h.ORIGIN + '/');
    await h.shot(page, 'home');
    await page.setViewportSize({ width: 390, height: 844 });
    await h.shot(page, 'home');
});

test('contrast of every visible text', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const low = () =>
        page.evaluate(() => {
            const parse = (c) => {
                const m = c.match(/[\d.]+/g).map(Number);
                return m.length > 3 ? m : [...m, 1];
            };
            const lum = ([r, g, b]) => {
                const f = (v) => {
                    v /= 255;
                    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
                };
                return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
            };
            const out = new Set();
            const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            while (walk.nextNode()) {
                const e = walk.currentNode.parentElement;
                if (!walk.currentNode.textContent.trim() || !e.checkVisibility() || e.closest('.unseen, script, noscript')) continue;
                let back = e;
                let bg = [0, 0, 0, 0];
                while (back && bg[3] === 0) {
                    bg = parse(getComputedStyle(back).backgroundColor);
                    back = back.parentElement;
                }
                const [a, b] = [lum(parse(getComputedStyle(e).color)), lum(bg)].sort((x, y) => y - x);
                const ratio = (a + 0.05) / (b + 0.05);
                if (ratio < 4.5) out.add(`${e.textContent.trim().slice(0, 40)}: ${ratio.toFixed(2)}`);
            }
            return [...out];
        });
    assert.deepEqual(await low(), []);
    await page.click('#settingsButton');
    assert.deepEqual(await low(), []);
    await page.click('#signOut');
    await page.locator('#signInView').waitFor();
    assert.deepEqual(await low(), []);
});
