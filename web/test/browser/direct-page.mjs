// One end of a direct connection in a page of the real server, under its real rules for what a page may do.
import { randomUUID } from 'node:crypto';
import { complaints, ORIGIN, watch } from './harness.mjs';

export const PIECE = 4 * 1024 * 1024;

/** Opens a page that is one of two devices. Signals go to `other`, and `meddle` may change or drop them. */
export async function devicePage(context, account) {
    const page = await context.newPage();
    watch(page);
    const device = { page, other: null, meddle: (event) => event };
    await page.exposeFunction('pass', async (event) => {
        const passed = device.meddle(event);
        if (passed && device.other) await device.other.take(passed).catch((err) => complaints.push(`signal: ${err.message}`));
    });
    await page.goto(`${ORIGIN}/app`);
    device.me = await page.evaluate(
        async ({ account, piece }) => {
            const engine = document.querySelector('script[type=module]').src.replace(/js\/.*/, 'js/engine/');
            const [{ DirectRoute }, keys, { b64, sha256 }] = await Promise.all(['direct', 'keys', 'bytes'].map((name) => import(`${engine}${name}.js`)));
            const identity = await keys.openKeys(await keys.makeKeys());
            const seen = new Set();
            const known = new Uint8Array(piece + 29);
            for (let at = 0; at < known.length; at += 65_536) crypto.getRandomValues(known.subarray(at, at + 65_536)); // it doesn't compress

            /** A chunk's bytes, which both ends can make: noise from a number. */
            const contentOf = (chunk, length) => {
                const words = new Uint32Array(Math.ceil(length / 4));
                let x = (chunk + 1) * 0x9e3779b9;
                for (let i = 0; i < words.length; i++) {
                    x ^= x << 13;
                    x ^= x >>> 17;
                    x ^= x << 5;
                    words[i] = x;
                }
                return new Uint8Array(words.buffer, 0, length);
            };
            const direct = new DirectRoute({ account: { id: account, identity }, signal: (event) => window.pass(event) });
            Object.assign(window, {
                direct,
                identity,
                b64,
                sha256,
                contentOf,
                known,
                state: { arrived: [], wrong: [], confirmed: [], trusted: true, longest: 0 },
                claimSession: async (session) => !seen.has(session) && Boolean(seen.add(session)),
            });
            // How long the page can't do anything else.
            const beat = new MessageChannel();
            let last = performance.now();
            beat.port1.onmessage = () => {
                const now = performance.now();
                if (window.isMeasuring) window.state.longest = Math.max(window.state.longest, now - last);
                last = now;
                setTimeout(() => beat.port2.postMessage(null), 5);
            };
            beat.port2.postMessage(null);
            return { id: identity.id, sign_pub: b64(identity.signPub) };
        },
        { account, piece: PIECE },
    );
    device.take = (event) => page.evaluate((e) => window.direct.take(e), event);
    return device;
}

/** Two pages that know each other. */
export async function pair(contexts) {
    const account = Buffer.from(randomUUID().replaceAll('-', ''), 'hex').toString('base64url');
    const [sender, destination] = await Promise.all(contexts.map((context) => devicePage(context, account)));
    Object.assign(sender, { other: destination });
    Object.assign(destination, { other: sender });
    return { sender, destination };
}

/** Far more than it takes, so that a busy computer fails no test. */
const OPENS_WITHIN = 60_000;

export const newTransfer = () => Buffer.from(randomUUID().replaceAll('-', ''), 'hex').toString('base64url');

/** Has a page offer a connection. */
export const offer = (sender, destination, transfer, chunks, more = {}) =>
    sender.page.evaluate(
        ({ to, transfer, chunks, opensWithin, more }) => {
            window.attempt = window.direct.offer({
                transfer,
                destination: to,
                chunks,
                isTrusted: () => window.state.trusted,
                onConfirmed: (chunk) => window.state.confirmed.push(chunk),
                opensWithin,
                ...more,
            });
        },
        { to: destination.me, transfer, chunks, opensWithin: OPENS_WITHIN, more },
    );

/** Has a page answer as soon as there's an offer, and check every chunk against what it should be. `keeps` is how many it confirms. */
export const answer = (destination, sender, transfer, lengths, { have = [], keeps = Infinity, checks = true, ...more } = {}) =>
    destination.page.evaluate(
        ({ from, transfer, lengths, have, keeps, checks, opensWithin, more }) => {
            const { direct, state, contentOf } = window;
            const begin = () => {
                const attempt = direct.answer({
                    transfer,
                    sender: from,
                    have,
                    pieces: lengths.map((length, chunk) => ({ chunk, length })),
                    isTrusted: () => state.trusted,
                    claimSession: window.claimSession,
                    onChunk: (chunk, sealed) => {
                        state.arrived.push(chunk);
                        if (checks) {
                            const right = contentOf(chunk, lengths[chunk] + 29);
                            if (sealed.length !== right.length || sealed.some((byte, i) => byte !== right[i])) state.wrong.push(chunk);
                        }
                        if (state.arrived.length <= keeps) attempt.got(chunk);
                    },
                    opensWithin,
                    ...more,
                });
                window.attempt = attempt;
                return attempt;
            };
            if (begin()) return;
            direct.addEventListener('offer', begin, { once: true });
        },
        { from: sender.me, transfer, lengths, have, keeps, checks, opensWithin: OPENS_WITHIN, more },
    );

/** Sends every chunk that isn't there. Returns whether all were confirmed, and how fast. */
export const sendAll = (sender, lengths, { checks = true } = {}) =>
    sender.page.evaluate(
        async ({ lengths, checks }) => {
            const { attempt, contentOf, known, state } = window;
            if (!(await attempt.opened)) return { all: false, ...(await attempt.over) };
            window.isMeasuring = !checks;
            const begun = performance.now();
            let next = 0;
            const work = async () => {
                while (next < lengths.length && (await attempt.room(known.length))) {
                    const chunk = next++;
                    if (attempt.has(chunk)) continue;
                    if (!(await attempt.send(chunk, checks ? contentOf(chunk, lengths[chunk] + 29) : known.subarray(0, lengths[chunk] + 29)))) return;
                }
            };
            await Promise.all([work(), work()]);
            const all = await attempt.allConfirmed();
            window.isMeasuring = false;
            const seconds = (performance.now() - begun) / 1000;
            return { all, speed: Math.round(lengths.reduce((sum, n) => sum + n, 0) / 1e6 / seconds), longest: Math.round(state.longest) };
        },
        { lengths, checks },
    );

export const over = ({ page }) =>
    page.evaluate(async () => {
        const { why, error, opened, confirmed } = await window.attempt.over;
        return { why, error: error?.message, opened, confirmed };
    });
export const heard = ({ page }) => page.evaluate(() => window.state);
