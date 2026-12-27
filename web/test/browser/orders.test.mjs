// Pausing, resuming, sending elsewhere, closing and losing the connection in an order that SEED decides.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as h from './harness.mjs';
import { seeds, shuffled } from './shuffled.mjs';
import { fileOf, hashesOf, sendTo, twoBrowsers } from './direct-app.mjs';
import { activity, go, ownId, receipt, send as sendHere, until } from './receive.mjs';

before(() => h.setup());
after(h.teardown);
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { rate: 0, down_rate: 0, requests: [] });
    for (const c of h.browser.contexts()) await c.close();
    fs.rmSync('/tmp/files', { recursive: true, force: true });
});

const PIECE = 4 * 1048576;
const SIZES = [1000, 3e6, 2 * PIECE + 5, 5 * PIECE];
const ALL = 5 * 60_000;

/** Presses a button if it's there, whether or not the page is about to draw it again. */
const tap = (button) => button.evaluate((element) => element.click(), null, { timeout: 1000 }).catch(() => {});
const rows = (page) => page.locator('#activityList li').allInnerTexts();
const resumeAll = async (page) => {
    for (const button of await page.locator('#activityList').getByRole('button', { name: 'Resume', exact: true }).all()) await tap(button);
};
async function loseConnection(ms) {
    h.cut();
    await h.sleep(ms);
    h.restore();
}

for (const seed of seeds)
    test(`sends in any order (seed ${seed}): each arrives once, where its row says`, { timeout: 2 * ALL }, async () => {
        const pick = shuffled(seed);
        const home = await h.household();
        const pcs = { 'Desk PC': home.pc, Laptop: await h.scanIn(home.pc, 'Laptop') };
        const page = await h.joined(home);
        h.line.rate = 2e6;
        const names = [];
        for (let i = 0; i < 8; i++) {
            names.push(`file${i}.bin`);
            await go(page, 'send');
            await page.locator('#destinationList .destination', { hasText: Object.keys(pcs)[pick(2)] }).click();
            await page.setInputFiles('#fileInput', [{ name: names[i], mimeType: '', buffer: crypto.randomBytes(SIZES[pick(4)]) }]);
            await page.click('#sendButton');
        }
        await go(page, 'activity');
        const log = [];
        for (let i = 0; i < 90; i++) {
            const name = names[pick(names.length)];
            const what = pick(8);
            if (what === 6) {
                log.push('cut');
                await loseConnection(pick(1500));
            } else if (what === 7) {
                log.push('online');
                await page.evaluate(() => window.dispatchEvent(new Event('online')));
            } else {
                const wanted = ['Pause', 'Resume', 'Another device', 'Pause', 'Resume', 'Try now'][what];
                const button = activity(page, name).getByRole('button', { name: wanted, exact: true });
                if ((await button.count()) === 0) continue;
                log.push(`${name} ${wanted}`);
                await tap(button);
                const dialog = page.locator('#redirectDialog');
                if (wanted === 'Another device' && (await dialog.isVisible())) {
                    await tap(page.locator('#redirectYes'));
                    await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => page.keyboard.press('Escape'));
                }
            }
            await h.sleep(pick(600));
        }
        h.line.rate = 0;
        await until(
            'all to be delivered',
            async () => {
                await resumeAll(page);
                return (await rows(page)).filter((row) => /Delivered/.test(row)).length === names.length;
            },
            ALL,
        ).catch(async (err) => {
            throw new Error(`${err.message}\n${(await rows(page)).join('\n--\n')}\n${log.join(', ')}`);
        });
        for (const name of names) {
            const places = [];
            for (const [place, pc] of Object.entries(pcs)) {
                for (const { files } of (await pc.do('received')).received ?? []) if (files[0].name === name) places.push(place);
            }
            const row = await activity(page, name).innerText();
            const said = `${name} is at ${places}, and its row says: ${row}\n${log.join(', ')}`;
            const others = places.filter((place) => row.includes(`${place} received it too`));
            assert.equal(places.length, 1 + others.length, said); // a device may have it before it's taken back, and then the row says so
            assert.ok(
                places.some((place) => new RegExp(`To ${place}|${place} received it already`).test(row)),
                said,
            );
        }
    });

for (const seed of seeds)
    test(`receives in any order (seed ${seed}), also with Plop opened again: all of it arrives`, { timeout: 2 * ALL }, async () => {
        const pick = shuffled(seed);
        const home = await h.household();
        const page = await h.joined(home);
        const me = await ownId(home);
        h.line.down_rate = 2e6;
        const ids = [];
        for (let i = 0; i < 7; i++) ids.push(await sendHere(home, me, { files: [{ name: `file${i}.bin`, size: SIZES[pick(4)], seed: i + 1 }] }));
        await go(page, 'activity');
        const log = [];
        for (let i = 0; i < 70; i++) {
            const what = pick(9);
            if (what === 6) {
                log.push('cut');
                await loseConnection(pick(1500));
            } else if (what === 7 && i % 3 === 0) {
                log.push('reload');
                await page.reload();
                await page.locator('#activityTab').waitFor();
                await go(page, 'activity');
            } else if (what > 6) {
                log.push('online');
                await page.evaluate(() => window.dispatchEvent(new Event('online')));
            } else {
                const [name, wanted] = [`file${pick(7)}.bin`, ['Pause', 'Resume', 'Pause', 'Resume', 'Try now', 'Pause'][what]];
                const button = activity(page, name).getByRole('button', { name: wanted, exact: true });
                if ((await button.count()) === 0) continue;
                log.push(`${name} ${wanted}`);
                await tap(button);
            }
            await h.sleep(pick(500));
        }
        h.line.down_rate = 0;
        await until(
            'all to be here',
            async () => {
                await resumeAll(page);
                return (await Promise.all(ids.map((id) => receipt(home, id, 'delivered')))).every(({ valid }) => valid);
            },
            ALL,
        ).catch(async (err) => {
            throw new Error(`${err.message}\n${(await rows(page)).join('\n--\n')}\n${log.join(', ')}`);
        });
    });

for (const seed of seeds)
    test(`two devices that connect directly send each other files in any order (seed ${seed}): each arrives once`, { timeout: 2 * ALL }, async (t) => {
        const pick = shuffled(seed);
        const { home, phone, laptop } = await twoBrowsers();
        const pages = { iPhone: phone, Laptop: laptop };
        h.line.rate = h.line.down_rate = 4e6;
        for (const page of [phone, laptop])
            await page.evaluate(() => {
                window.storeDelay = 150;
            });
        const films = [];
        for (let i = 0; i < 8; i++) {
            const [from, to] = i % 3 === 2 ? ['Laptop', 'iPhone'] : ['iPhone', 'Laptop'];
            films.push({ ...fileOf(`film${i}.bin`, [14 * PIECE, 3e6, 5 * PIECE, 9 * PIECE + 7][i && pick(4)]), from, to });
            await sendTo(pages[from], to, [films[i]]);
        }
        for (const page of [phone, laptop]) await go(page, 'activity').catch(() => {});
        await until('a direct connection', () => phone.evaluate(() => window.opened > 0));
        const log = [];
        for (let i = 0; i < 80; i++) {
            const name = films[pick(films.length)].name;
            const [where, page] = Object.entries(pages)[pick(2)];
            const what = pick(14);
            if (what < 6) {
                const wanted = ['Pause', 'Resume', 'Another device', 'Pause', 'Resume', 'Try now'][what];
                const button = activity(page, name).getByRole('button', { name: wanted, exact: true });
                if ((await button.count()) === 0) continue;
                log.push(`${where}: ${name} ${wanted}`);
                await tap(button);
                const dialog = page.locator('#redirectDialog');
                if (wanted === 'Another device' && (await dialog.isVisible())) {
                    await tap(page.locator('#redirectYes'));
                    await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => page.keyboard.press('Escape'));
                }
            } else if (what < 11) {
                const broken = await page.evaluate(() => {
                    const open = window.links.filter((link) => link.connectionState === 'connected').length;
                    window.breakLinks();
                    return open;
                });
                if (broken > 0) log.push(`${where}: broken`);
            } else if (what === 11) {
                if (pick(3) > 0) continue; // it takes the longest
                log.push('cut');
                await loseConnection(pick(3000));
            } else if (what === 12) {
                log.push(`${where}: on or off`);
                await page.evaluate(() => document.getElementById('allowsDirect').click());
            } else {
                log.push('online');
                for (const each of [phone, laptop]) await each.evaluate(() => window.dispatchEvent(new Event('online')));
            }
            await h.sleep(pick(900));
        }
        h.line.rate = h.line.down_rate = 0;
        for (const page of [phone, laptop])
            await page.evaluate(() => {
                window.storeDelay = 0;
            });
        const sentBy = async (page) => (await rows(page)).filter((row) => /To |received it already/.test(row));
        await until(
            'all to be delivered',
            async () => {
                for (const page of [phone, laptop]) await resumeAll(page);
                return [...(await sentBy(phone)), ...(await sentBy(laptop))].filter((row) => /Delivered/.test(row)).length === films.length;
            },
            ALL,
        ).catch(async (err) => {
            throw new Error(`${err.message}\n${[...(await rows(phone)), 'LAPTOP', ...(await rows(laptop))].join('\n--\n')}\n${log.join(', ')}`);
        });
        const there = { iPhone: Object.values(await hashesOf(phone)), Laptop: Object.values(await hashesOf(laptop)) };
        there['Desk PC'] = ((await home.pc.do('received')).received ?? []).flatMap(({ files }) => files.map((f) => f.sha256));
        for (const { name, from, sha256 } of films) {
            const places = Object.entries(there).flatMap(([place, hashes]) => hashes.filter((hash) => hash === sha256).map(() => place));
            const row = await activity(pages[from], name).innerText();
            const said = `${name} is at ${places}, and its row says: ${row}\n${log.join(', ')}`;
            const others = places.filter((place) => row.includes(`${place} received it too`));
            assert.equal(places.length, 1 + others.length, said);
            assert.ok(
                places.some((place) => new RegExp(`To ${place}|${place} received it already`).test(row)),
                said,
            );
        }
        t.diagnostic(`${await phone.evaluate(() => window.opened)} direct connections; ${log.join(', ')}`);
    });
