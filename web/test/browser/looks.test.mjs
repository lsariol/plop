// Every newer screen on a narrow phone, with normal and double-size text, in both themes: nothing cut off, too small or hard to see.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as h from './harness.mjs';
import { playPush, point } from './push.mjs';
import { go, item, ownId, send, until } from './receive.mjs';

const isChromium = h.kind === 'chromium';
before(() => h.setup({ serve: { push: 'a secret only for these tests, long enough' }, whole: isChromium }));
after(h.teardown);

const measure = () => {
    const out = [];
    const { scrollWidth, clientWidth } = document.documentElement;
    if (scrollWidth > clientWidth) out.push(`the page is ${scrollWidth} wide`);
    const dialogs = [...document.querySelectorAll('dialog[open]')];
    const top = dialogs.find((d) => d.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2))) ?? dialogs.at(-1) ?? document.body;
    if (top.scrollWidth > top.clientWidth) out.push(`${top.id} is ${top.scrollWidth} wide`);
    const seen = (e) => e.checkVisibility() && !e.closest('.unseen, [inert], script, noscript, option');
    for (const e of top.querySelectorAll('button, a:not(.item-text a), input, select, textarea, [role=option], .swatch, label:has(input)')) {
        const { width, height, left, right } = e.getBoundingClientRect();
        if (width === 0 || !seen(e) || e.matches('.swatch input, .check input, .pick input, .destination input, .choice input')) continue;
        if (width < 43.5 || height < 43.5) out.push(`${e.id || e.textContent} is ${width} x ${height}`);
        if (left < 0 || right > innerWidth + 0.5) out.push(`${e.id || e.textContent} reaches from ${left} to ${right}`);
    }
    const parse = (color) => {
        const all = color.match(/[\d.]+/g).map(Number);
        return all.length > 3 ? all : [...all, 1];
    };
    const light = ([r, g, b]) => {
        const part = (v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
        return 0.2126 * part(r) + 0.7152 * part(g) + 0.0722 * part(b);
    };
    const behind = (e) => {
        for (let at = e; at; at = at.parentElement) {
            const color = parse(getComputedStyle(at).backgroundColor);
            if (color[3] > 0) return color;
        }
        return [255, 255, 255, 1];
    };
    const contrast = (color, back) => {
        const [a, b] = [light(color), light(back)].sort((x, y) => y - x);
        return (a + 0.05) / (b + 0.05);
    };
    const texts = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) {
        const e = texts.currentNode.parentElement;
        if (!texts.currentNode.textContent.trim() || !seen(e)) continue;
        const found = contrast(parse(getComputedStyle(e).color), behind(e));
        if (found < 4.5) out.push(`${texts.currentNode.textContent.trim().slice(0, 40)}: ${found.toFixed(2)}`);
    }
    for (const e of top.querySelectorAll('.dot:not(.none)')) {
        if (!seen(e)) continue;
        const found = contrast(parse(getComputedStyle(e).backgroundColor), behind(e.parentElement));
        if (found < 3) out.push(`${e.className}: ${found.toFixed(2)}`);
        if (!e.closest('.swatch') && !e.parentElement.textContent.trim()) out.push(`${e.className} stands alone`);
    }
    return out;
};

/** Waits until buttons have faded to the colors they're to have. */
const faded = async () => {
    for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
    await Promise.allSettled(document.getAnimations().map((a) => a.finished));
};

for (const scale of [100, 200]) {
    test(`the newer screens at 320 px, text at ${scale}%`, async () => {
        const home = await h.household('A computer with quite a long name in the office');
        const page = await h.phone({ viewport: { width: 320, height: 720 } });
        await page.addInitScript(
            (size) =>
                document.addEventListener('DOMContentLoaded', () => {
                    document.documentElement.style.fontSize = `${size}%`;
                }),
            scale,
        );
        if (isChromium) {
            await page.addInitScript(playPush, [...point()]);
            await page.addInitScript(() => Object.defineProperty(Notification, 'permission', { get: () => 'default' }));
        }
        const check = async (where) => {
            for (const colorScheme of ['light', 'dark']) {
                await page.emulateMedia({ colorScheme });
                await page.evaluate(faded);
                assert.deepEqual(await page.evaluate(measure), [], `${where}, ${colorScheme}`);
            }
            await h.shot(page, `narrow-${where}-${scale}`);
        };
        const colors = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
        const names = ['averyveryverylongtagthatneverendsandhasnospaces12', ...colors.slice(1)];
        await home.pc.do('change-tags', {
            body: JSON.stringify({
                changes: names.map((name, i) => ({ op: 'create', id: crypto.randomBytes(16).toString('base64url'), name, color: colors[i], pinned: i < 6 })),
            }),
        });
        const { link } = await home.pc.do('invite');
        await page.goto(h.ORIGIN + link);
        await page.locator('#iphoneHere').click();
        await page.locator('#notifyAsk').waitFor();
        await check('notify');
        await page.reload(); // no answer, so there's a card now
        await page.locator('#notices .card', { hasText: 'Hear about it' }).waitFor();
        await check('notify-card');
        await page.getByRole('button', { name: 'Not now' }).click();
        await page.locator('.destination:visible').first().waitFor();
        await until('the tags', async () => (await page.locator('#tagList button').count()) === 6);
        await page.locator('#tagList button').first().click();
        await page.locator('#tag').pressSequentially('e');
        await page.keyboard.press('ArrowDown');
        await check('composer');
        await page.keyboard.press('Escape');

        const id = await ownId(home);
        await send(home, id, { text: `https://example.com/${'long'.repeat(40)}`, tags: names.slice(0, 5) });
        await send(home, id, {
            files: [
                { name: `${'x'.repeat(100)}.pdf`, size: 10 },
                { name: `${'y'.repeat(60)}.mp4`, type: 'video/mp4', size: 10 },
            ],
            tags: names.slice(5),
        });
        await go(page, 'inbox');
        await until('both', async () => (await page.locator('#inboxList .item').count()) === 2);
        await item(page, '.pdf').locator('.picture').scrollIntoViewIfNeeded();
        await item(page, '.pdf').locator('.picture-name').waitFor();
        await page.click('#inboxSearch');
        await page.selectOption('#searchTag', { label: names[0] });
        await check('search');
        await page.click('#searchClear');
        await check('inbox');
        await page.fill('#searchWords', 'not here');
        await check('nothing');
        await page.click('#nothingClear');
        await item(page, 'example.com')
            .getByRole('button', { name: /^Tags of/ })
            .click();
        await check('item-tags');
        await page.click('#itemTagsCancel');

        await page.click('#settingsButton');
        await check('settings');
        await page.click('#showTags');
        await until('the list', async () => (await page.locator('#allTags li').count()) === 8);
        await check('tags');
        await page.locator('#allTags button').first().click();
        await check('tag');
        await page.click('#tagMerge');
        await check('merge');
        await page.getByRole('button', { name: 'Continue' }).click();
        await check('merge-sure');
        await page.context().close();
    });
}
