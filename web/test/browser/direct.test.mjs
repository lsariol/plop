// Direct connections between real browsers, and with the desktop app's half if its example `peer`, built for Linux, is in .dev/browser/bin.
import { spawn } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright';
import * as h from './harness.mjs';
import { PIECE, answer, devicePage, heard, newTransfer, offer, over, pair as pairOf, sendAll } from './direct-page.mjs';

const { kind } = h;
const PEER = '/bin-under-test/peer';
const ADDRESS = Object.values(os.networkInterfaces())
    .flat()
    .find((a) => a.family === 'IPv4' && !a.internal).address;
/** WebKit on Linux makes names for its addresses, but neither announces nor finds any, so its pages get addresses. */
const withAddress = (event) =>
    event.kind === 'candidate' ? { ...event, data: { ...event.data, candidate: event.data.candidate.replace(/\S+\.local/, ADDRESS) } } : event;
const others = new Map(); // the browsers besides the one the harness runs
/** This run's browser with itself, and with those that no other run tries it with. */
const pairs =
    kind === 'webkit'
        ? [
              ['webkit', 'webkit'],
              ['webkit', 'chromium'],
              ['webkit', 'firefox'],
              ['chromium', 'webkit'],
              ['firefox', 'webkit'],
          ]
        : [
              ['chromium', 'chromium'],
              ['chromium', 'firefox'],
              ['firefox', 'chromium'],
              ['firefox', 'firefox'],
          ];

async function browserOf(name) {
    if (name === kind) return h.browser;
    if (!others.has(name)) others.set(name, await { chromium, firefox, webkit }[name].launch());
    return others.get(name);
}
const contexts = async (...names) => {
    const made = [];
    for (const name of names) made.push(await (await browserOf(name)).newContext());
    return made;
};

async function pair(browserContexts) {
    const made = await pairOf(browserContexts);
    if (kind === 'webkit') for (const device of [made.sender, made.destination]) device.meddle = withAddress;
    return made;
}

before(() => h.setup());
after(async () => {
    for (const browser of others.values()) await browser.close();
    await h.teardown();
});
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    // WebKit writes this itself when the other end closes while something is being sent.
    assert.deepEqual(
        h.complaints.filter((complaint) => !complaint.endsWith('Error sending binary data through RTCDataChannel.')),
        [],
    );
    for (const browser of [h.browser, ...others.values()]) for (const context of browser.contexts()) await context.close();
});

const lengths = (count, last = PIECE) => [...Array.from({ length: count - 1 }, () => PIECE), last];

for (const [from, to] of pairs) {
    test(`${from} sends to ${to}`, { timeout: 120_000 }, async () => {
        const { sender, destination } = await pair(await contexts(from, to));
        const transfer = newTransfer();
        const sizes = lengths(10, 1);
        await answer(destination, sender, transfer, sizes, { have: [2, 3] });
        await offer(sender, destination, transfer, sizes.length);
        assert.equal((await sendAll(sender, sizes)).all, true);
        await sender.page.evaluate(() => window.attempt.close());
        const wanted = [0, 1, 4, 5, 6, 7, 8, 9];
        assert.deepEqual(await over(sender), { why: 'closed', error: undefined, opened: true, confirmed: wanted });
        assert.deepEqual(await over(destination), { why: 'ended', error: undefined, opened: true, confirmed: wanted });
        const { arrived, wrong } = await heard(destination);
        assert.deepEqual([arrived, wrong], [wanted, []]);
    });
}

test('the destination stops in the middle, and the sender hears every confirmation before', { timeout: 120_000 }, async () => {
    const { sender, destination } = await pair(await contexts(kind, kind));
    const transfer = newTransfer();
    const sizes = lengths(30, 100_000);
    await answer(destination, sender, transfer, sizes, { keeps: 5 });
    await offer(sender, destination, transfer, sizes.length);
    const sent = sendAll(sender, sizes);
    await destination.page.waitForFunction(() => window.state.arrived.length === 5);
    await destination.page.evaluate(() => window.attempt.close());
    assert.equal((await sent).all, false);
    assert.deepEqual([(await over(sender)).why, (await over(sender)).confirmed], ['ended', [0, 1, 2, 3, 4]]);
    assert.equal((await over(destination)).why, 'closed');
});

test('a page that goes away ends it for the other', { timeout: 120_000 }, async () => {
    const { sender, destination } = await pair(await contexts(kind, kind));
    const transfer = newTransfer();
    const sizes = lengths(30);
    await answer(destination, sender, transfer, sizes, { keeps: 3 });
    await offer(sender, destination, transfer, sizes.length);
    const sent = sendAll(sender, sizes);
    await destination.page.waitForFunction(() => window.state.arrived.length > 3);
    await sender.page.waitForFunction(() => window.state.confirmed.length === 3);
    await destination.page.close();
    assert.equal((await sent).all, false);
    const { why, confirmed } = await over(sender);
    assert.deepEqual([why, confirmed], ['broken', [0, 1, 2]]);
});

test('an answer that somebody changed opens nothing', { timeout: 120_000 }, async () => {
    const { sender, destination } = await pair(await contexts(kind, kind));
    destination.meddle = (event) =>
        event.kind === 'answer' ? { ...event, data: event.data.replace(/(fingerprint:sha-256 )../i, '$100') } : withAddress(event);
    const transfer = newTransfer();
    await answer(destination, sender, transfer, [PIECE]);
    await offer(sender, destination, transfer, 1);
    assert.equal((await over(sender)).why, 'refused');
    assert.equal((await over(destination)).opened, false);
});

for (const name of kind === 'webkit' ? ['webkit'] : ['chromium', 'firefox']) {
    test(`${name} hides the addresses in the home network behind names`, { timeout: 60_000 }, async () => {
        const told = [];
        const { sender, destination } = await pair(await contexts(name, name));
        for (const device of [sender, destination])
            device.meddle = (event) => {
                told.push(event);
                return kind === 'webkit' ? withAddress(event) : event;
            };
        const transfer = newTransfer();
        await answer(destination, sender, transfer, [PIECE]);
        await offer(sender, destination, transfer, 1);
        assert.equal(await sender.page.evaluate(() => window.attempt.opened), true);
        const hosts = told.filter((event) => event.kind === 'candidate').map((event) => event.data.candidate.split(' ')[4]);
        assert.ok(hosts.length > 0);
        assert.deepEqual(
            hosts.filter((host) => !host.endsWith('.local')),
            [],
        );
        const descriptions = told.filter((event) => event.kind !== 'candidate').map((event) => event.data);
        assert.deepEqual(
            descriptions
                .join('\n')
                .match(/\b\d+\.\d+\.\d+\.\d+\b/g)
                .filter((ip) => !['0.0.0.0', '127.0.0.1'].includes(ip)),
            [],
        );
    });
}

test('300 MB: how fast, how smooth and in how much memory', { timeout: 300_000, skip: !process.env.MEASURE }, async (t) => {
    const { sender, destination } = await pair(await contexts(kind, kind));
    const transfer = newTransfer();
    const sizes = lengths(75);
    await answer(destination, sender, transfer, sizes, { checks: false });
    await offer(sender, destination, transfer, sizes.length);
    const before = memory();
    let most = 0;
    let watching = true;
    const watch = (async () => {
        while (watching) {
            most = Math.max(most, memory());
            await h.sleep(100);
        }
    })();
    await destination.page.evaluate(() => {
        window.isMeasuring = true;
    });
    const result = await sendAll(sender, sizes, { checks: false });
    watching = false;
    await watch;
    t.diagnostic(
        `${kind}: ${JSON.stringify(result)}, destination's longest pause ${Math.round((await heard(destination)).longest)} ms, memory ${before} to ${most} MB`,
    );
    assert.equal(result.all, true);
});

/** The memory of all of the browser's pages, in MB. */
function memory() {
    let sum = 0;
    for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
        try {
            if (!/WebKit|MiniBrowser|--type=/i.test(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'))) continue;
            sum += Number(fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/RssAnon:\s+(\d+)/)?.[1] ?? 0);
        } catch {
            /* it ended */
        }
    }
    return Math.round(sum / 1000);
}

// ─── The desktop app's half ───────────────────────────────────────────────

const PC = { account: Buffer.alloc(16, 1).toString('base64url'), transfer: Buffer.alloc(16, 2).toString('base64url') };
const sha256 = (data) => createHash('sha256').update(data).digest();

/** The keys its program makes for a device from a seed. */
function pcDevice(seed, end) {
    const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), sha256(`${seed} ${end} signing`)]);
    const signPub = Buffer.from(createPublicKey(createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })).export({ format: 'jwk' }).x, 'base64url');
    const field = (bytes) => Buffer.concat([Buffer.from([0, 0, 0, bytes.length]), bytes]);
    const id = sha256(Buffer.concat([field(Buffer.from('plop/v1/device-id')), field(signPub)])).subarray(0, 16);
    return { pkcs8, id: id.toString('base64url'), sign_pub: signPub.toString('base64url') };
}

for (const name of kind === 'webkit' ? ['webkit'] : ['chromium', 'firefox']) {
    for (const does of ['sends to', 'receives from']) {
        test(`${name} ${does} the desktop app`, { timeout: 90_000, skip: !fs.existsSync(PEER) && 'its program is not there' }, async (t) => {
            const seed = `${process.pid}`;
            const isSender = does === 'sends to';
            const [mine, theirs] = (isSender ? ['sender', 'destination'] : ['destination', 'sender']).map((end) => pcDevice(seed, end));
            const [context] = await contexts(name);
            const device = await devicePage(context, PC.account);
            // It knows both devices by their keys, and one session.
            await device.page.evaluate(
                async ({ pkcs8, sign_pub: signPub, id }) => {
                    const { identity } = window;
                    const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(pkcs8), 'Ed25519', false, ['sign']);
                    Object.assign(identity, {
                        id,
                        signKey: key,
                        signPub: Uint8Array.from(atob(signPub.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0)),
                    });
                    const random = crypto.getRandomValues.bind(crypto);
                    crypto.getRandomValues = (bytes) => (bytes.length === 16 ? bytes.fill(3) : random(bytes));
                },
                { ...mine, pkcs8: [...mine.pkcs8] },
            );
            device.me = mine;

            const megabytes = 256;
            const chunks = megabytes / 4;
            const app = spawn(PEER, [isSender ? 'receive' : 'send', String(megabytes), seed], { stdio: ['pipe', 'pipe', 'inherit'], env: { ADDRESS } });
            t.after(() => app.kill());
            const ended = new Promise((resolve) => {
                app.on('close', resolve);
            });
            let report;
            createInterface({ input: app.stdout }).on('line', (line) => {
                const message = JSON.parse(line);
                if (!message.kind) report = message;
                else
                    device
                        .take({ type: 'signal', from: theirs.id, to: mine.id, transfer_id: PC.transfer, ...message })
                        .catch((err) => h.complaints.push(err.message));
            });
            device.other = { take: async ({ session, kind: what, data, sig }) => app.stdin.write(`${JSON.stringify({ session, kind: what, data, sig })}\n`) };

            // Its chunks are 4 MiB of their own number.
            if (isSender) {
                await offer(device, { me: theirs }, PC.transfer, chunks);
                const sent = await device.page.evaluate(async (count) => {
                    const { attempt } = window;
                    if (!(await attempt.opened)) return false;
                    for (let chunk = 0; chunk < count; chunk++) await attempt.send(chunk, new Uint8Array(4 << 20).fill(chunk));
                    return attempt.allConfirmed();
                }, chunks);
                if (!sent) assert.fail(JSON.stringify(await over(device)));
                await device.page.evaluate(() => window.attempt.close());
            } else {
                await device.page.evaluate(
                    ({ from, transfer, count }) => {
                        const begin = () => {
                            window.attempt = window.direct.answer({
                                transfer,
                                sender: from,
                                have: [],
                                pieces: Array.from({ length: count }, () => ({ length: 4 << 20 })),
                                isTrusted: () => true,
                                claimSession: window.claimSession,
                                opensWithin: 60_000,
                                onChunk: (chunk, sealed) => {
                                    window.state.arrived.push(chunk);
                                    if (sealed.length !== 4 << 20 || sealed.some((byte) => byte !== chunk % 256)) window.state.wrong.push(chunk);
                                    window.attempt.got(chunk);
                                },
                            });
                            return window.attempt;
                        };
                        if (!begin()) window.direct.addEventListener('offer', begin, { once: true });
                    },
                    { from: theirs, transfer: PC.transfer, count: chunks },
                );
                await device.page.waitForFunction(() => window.attempt);
            }
            const { why, confirmed } = await over(device);
            assert.deepEqual([why, confirmed.length, (await heard(device)).wrong], [isSender ? 'closed' : 'ended', chunks, []]);
            assert.equal(await ended, 0);
            t.diagnostic(`${name} ${does} the desktop app: ${JSON.stringify(report)}`);
        });
    }
}
