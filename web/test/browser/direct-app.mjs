// Two browsers of one account, for tests of what they send each other directly.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as h from './harness.mjs';
import { activity, until } from './receive.mjs';

const ADDRESS = Object.values(os.networkInterfaces())
    .flat()
    .find((a) => a.family === 'IPv4' && !a.internal).address;

/** Notes a page's connections in `links`. WebKit on Linux never finds the names it makes for addresses, so pages get this container's. */
export const watchLinks = (page) =>
    page.addInitScript(
        ({ address }) => {
            const links = (window.links = []);
            window.opened = 0;
            const Real = window.RTCPeerConnection;
            window.RTCPeerConnection = class extends Real {
                constructor(...options) {
                    super(...options);
                    links.push(this);
                    this.addEventListener('connectionstatechange', () => {
                        if (this.connectionState === 'connected') window.opened++;
                    });
                }
            };
            window.breakLinks = () => links.forEach((link) => link.close());
            // Storing what came directly, and reading a piece to send, take so many milliseconds longer, so that a test can do something meanwhile.
            window.storeDelay = window.readDelay = 0;
            const read = Blob.prototype.arrayBuffer;
            Blob.prototype.arrayBuffer = async function () {
                if (window.readDelay > 0 && this.size > 1e6)
                    await new Promise((ok) => {
                        setTimeout(ok, window.readDelay);
                    });
                return read.call(this);
            };
            const post = Worker.prototype.postMessage;
            Worker.prototype.postMessage = function (message, moved) {
                if (message.operation === 'store' && window.storeDelay > 0) setTimeout(() => post.call(this, message, moved), window.storeDelay);
                else post.call(this, message, moved);
            };
            if (address) {
                const toJSON = RTCIceCandidate.prototype.toJSON;
                RTCIceCandidate.prototype.toJSON = function () {
                    const data = toJSON.call(this);
                    return { ...data, candidate: data.candidate.replace(/\S+\.local/, address) };
                };
            }
        },
        { address: h.kind === 'webkit' ? ADDRESS : null },
    );

/** How many connections a page made, and how many of them are open. `window.opened` counts those that ever were. */
export const linksOf = (page) =>
    page.evaluate(() => ({ made: window.links.length, open: window.links.filter((link) => link.connectionState === 'connected').length }));

/** Another device of the household, in a browser whose connections are watched. */
export async function joined(home, options) {
    const page = await h.phone(options);
    await watchLinks(page);
    if (options?.desktop) {
        await page.goto(`${h.ORIGIN}/app`);
        await page.fill('#deviceName', 'Laptop');
        await h.joinByPassword(home, page);
    } else {
        const { link } = await home.pc.do('invite');
        await page.goto(new URL(link, h.ORIGIN).href);
        await page.locator('#iphoneHere').click();
        await h.inside(page);
    }
    return page;
}

export const isOnline = (page, count) =>
    until('the others to be online and ready for a connection', () =>
        page.evaluate(async (most) => {
            const { devices } = await (await fetch('/api/v1/devices', { headers: { 'Plop-Client': 'web/0.7.0' } })).json();
            return devices.filter((d) => d.online && d.capabilities.direct).length === most;
        }, count),
    );

/** An account with a PC that can't connect directly, a phone and a laptop. */
export async function twoBrowsers() {
    const home = await h.household();
    const phone = await joined(home);
    const laptop = await joined(home, { desktop: true });
    await isOnline(phone, 2);
    return { home, phone, laptop };
}

const FILES = '/tmp/files';
const PART = 4 * 1048576;
/** A file on disk, of random bytes that don't compress. */
export function fileOf(name, bytes) {
    fs.mkdirSync(FILES, { recursive: true });
    const file = path.join(FILES, name);
    const out = fs.openSync(file, 'w');
    const hash = crypto.createHash('sha256');
    for (let at = 0; at < bytes; at += PART) {
        const part = crypto.randomBytes(Math.min(PART, bytes - at));
        fs.writeSync(out, part);
        hash.update(part);
    }
    fs.closeSync(out);
    return { name, file, bytes, sha256: hash.digest('hex') };
}

/** Sends files on disk to a device. */
export async function sendTo(page, to, files, text) {
    await h.pane(page, 'send');
    await page.locator('#destinationList .destination', { hasText: to }).click();
    if (text) await page.fill('#message', text);
    await page.setInputFiles(
        '#fileInput',
        files.map(({ file }) => file),
    );
    await page.click('#sendButton');
}

/** The hashes of the received files a page holds, by transfer and number. */
export const hashesOf = (page) =>
    page.evaluate(async () => {
        const all = {};
        const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('received', { create: true });
        for await (const [id, folder] of root.entries()) {
            for await (const [number, handle] of folder.entries()) {
                const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await (await handle.getFile()).arrayBuffer()));
                all[`${id}/${number}`] = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
            }
        }
        return all;
    });
export const holds = async (page, { sha256 }) => Object.values(await hashesOf(page)).includes(sha256);

/** Waits until the list says something about a thing, for as long as a large one may take. */
export async function shows(page, words, pattern, patience = 4 * h.PATIENCE) {
    let text = '';
    await until(`${words} to say ${pattern}`, async () => pattern.test((text = await activity(page, words).innerText())), patience).catch((err) => {
        throw new Error(`${err.message}; it says: ${text}`);
    });
}
/** What a tap on a thing says about its route. */
export async function routeOf(page, words) {
    const row = activity(page, words);
    if ((await row.locator('.row-open').getAttribute('aria-expanded')) !== 'true') await row.locator('.row-open').click();
    return row.locator('.facts div', { hasText: 'Route' }).locator('dd').innerText();
}

const pages = () =>
    fs.readdirSync('/proc').filter((pid) => {
        try {
            return /WebProcess|--type=renderer/.test(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
        } catch {
            return false; // not a process, or it just ended
        }
    });
const ticksOf = (pid) => Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[11]);
/** The process a page runs in: the one that works when the page does. */
export async function processOf(page) {
    const before = new Map(pages().map((pid) => [pid, ticksOf(pid)]));
    await page.evaluate(() => {
        for (const end = performance.now() + 1000; performance.now() < end; );
    });
    const worked = (pid) => ticksOf(pid) - before.get(pid);
    return Number([...before.keys()].filter((pid) => fs.existsSync(`/proc/${pid}`)).sort((a, b) => worked(b) - worked(a))[0]);
}
