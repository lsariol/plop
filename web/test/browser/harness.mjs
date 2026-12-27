// Runs the real server behind a proxy that can cut and slow the connection, with test PCs beside it. See run.sh.

import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium, webkit } from 'playwright';

export const kind = process.env.BROWSER ?? 'chromium';
const BIN = '/bin-under-test';
const SHOTS = '/shots';
export const payloads = '/tmp/payloads';

export const PORT = 8390;
export const ORIGIN = `http://localhost:${PORT}`;
const SERVER = PORT + 1;
const PCS = PORT + 2;
const settings = {
    SERVER_PORT: String(SERVER),
    PAYLOAD_DIR: payloads,
    PUBLIC_ORIGIN: ORIGIN,
    TRUSTED_PROXY: 'true',
    GOMAXPROCS: '2',
    ALLOW_REGISTRATION: 'true', // only the oldest server knows it
};

/** How long one step may take. A computer with much else to do needs it, and one that hasn't is long done. */
export const PATIENCE = 60_000;
export const sleep = (ms) =>
    new Promise((r) => {
        setTimeout(r, ms);
    });

let server = null;
/** `exe` is one that run.sh built, and `push` the secret the server's key for notifications comes from. */
export async function startServer({ exe = 'plop', version = 'v0.6.0', push = '' } = {}) {
    Object.assign(settings, { WEBPUSH_SECRET: push, PLOP_VERSION: version });
    fs.mkdirSync(payloads, { recursive: true });
    server = spawn(path.join(BIN, exe), [], { env: { ...process.env, ...settings }, stdio: ['ignore', 'ignore', fs.openSync('/tmp/server.log', 'a')] });
    for (const until = Date.now() + PATIENCE; Date.now() < until && server.exitCode === null; ) {
        try {
            if ((await fetch(`http://127.0.0.1:${SERVER}/health`)).ok) return;
        } catch {
            /* not yet */
        }
        await sleep(100);
    }
    throw new Error(`the server did not start: ${fs.readFileSync('/tmp/server.log', 'utf8').slice(-2000)}`);
}
export async function stopServer() {
    if (!server) return;
    const gone = new Promise((ok) => {
        server.once('exit', ok);
    });
    server.kill();
    await gone;
    server = null;
}
export const plop = (...args) =>
    execFileSync(path.join(BIN, 'plop'), args, { encoding: 'utf8', env: { ...process.env, ...settings }, stdio: ['ignore', 'pipe', 'pipe'] });
export const inviteCode = () => plop('invite').match(/[2-9A-Z]{4}(-[2-9A-Z]{4})+/)[0];
export const resetCode = (user) => plop('reset-account', user, '--yes').match(/[2-9A-Z]{4}(-[2-9A-Z]{4})+/)[0];

// ─── Proxy ────────────────────────────────────────────────────────────────
/** Rates are bytes a second: `rate` and `down_rate` of each request with a chunk, `total` of all of them together. */
export const line = {
    down: false,
    rate: 0,
    down_rate: 0,
    total: 0,
    sockets: new Set(),
    chunkPuts: 0,
    onChunk: null,
    onAny: null,
    slowPage: 0,
    quiet: false,
    requests: [],
};
let free = 0; // when what was let through so far has passed the line
/** Lets some bytes of a chunk through at the rate that's set. */
async function pass(bytes, rate) {
    if (rate) await sleep((bytes / rate) * 1000);
    if (!line.total) return;
    free = Math.max(free, Date.now()) + (bytes / line.total) * 1000;
    await sleep(free - Date.now());
}
const ip = () => `10.${1 + Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;

/** What the server answers to a page's GET request, for a `line.onAny` that changes it. */
export const upstream = ({ url, headers: { cookie = '', 'plop-client': client = '' } }) =>
    fetch(`http://127.0.0.1:${SERVER}${url}`, { headers: { cookie, 'plop-client': client } });

/** For `line.onAny`: changes the server's answers to requests for these paths. */
export const changing = (paths, change) => async (req, res) => {
    if (req.method !== 'GET' || !paths.some((p) => (p instanceof RegExp ? p.test(req.url) : p === req.url))) return false;
    const answer = await upstream(req);
    const body = await answer.json();
    change(body);
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
    return true;
};

const proxy = http.createServer(async (req, res) => {
    if (line.down) return req.socket.destroy();
    line.requests.push(`${req.method} ${req.url}`);
    if (await line.onAny?.(req, res)) return;
    if (line.slowPage && req.url === '/app') await sleep(line.slowPage);
    if (req.method === 'PUT' && req.url.includes('/chunks/')) {
        line.chunkPuts++;
        if (await line.onChunk?.(req, res)) return;
    }
    const up = http.request(
        { host: '127.0.0.1', port: SERVER, method: req.method, path: req.url, headers: { ...req.headers, 'cf-connecting-ip': ip() } },
        (answer) => {
            res.writeHead(answer.statusCode, answer.headers);
            if ((line.down_rate || line.total) && req.url.includes('/chunks/')) {
                (async () => {
                    const closed = new Promise((ok) => {
                        res.once('close', ok);
                    });
                    for await (const part of answer) {
                        if (!res.write(part))
                            await Promise.race([
                                closed,
                                new Promise((ok) => {
                                    res.once('drain', ok);
                                }),
                            ]);
                        await pass(part.length, line.down_rate);
                    }
                    res.end();
                })().catch(() => res.destroy());
            } else answer.pipe(res);
        },
    );
    up.on('error', () => req.socket.destroy());
    res.on('close', () => {
        if (!res.writableFinished) up.destroy();
    });
    if (line.rate || line.total) {
        try {
            for await (const part of req) {
                up.write(part);
                await pass(part.length, line.rate);
            }
            up.end();
        } catch {
            up.destroy();
        }
    } else req.pipe(up);
});
proxy.on('connection', (s) => {
    line.sockets.add(s);
    s.on('error', () => {});
    s.on('close', () => line.sockets.delete(s));
    if (line.down) s.destroy();
});
const events = new Set();
proxy.on('upgrade', (req, socket, head) => {
    events.add(socket);
    if (line.down || line.quiet) return socket.destroy();
    const up = net.connect(SERVER, '127.0.0.1', () => {
        const headers = { ...req.headers, 'cf-connecting-ip': ip() };
        up.write(
            `${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers)
                .map(([k, v]) => `${k}: ${v}`)
                .join('\r\n')}\r\n\r\n`,
        );
        up.write(head);
        up.pipe(socket).pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
    socket.on('close', () => up.destroy());
});
/** Cuts off the server's events, but nothing else. They stay off while `line.quiet`. */
export function hangUp() {
    for (const s of events) s.destroy();
    events.clear();
}
export function cut() {
    line.down = true;
    for (const s of line.sockets) s.destroy();
}
export function restore() {
    line.down = false;
}

// ─── PCs ──────────────────────────────────────────────────────────────────
let pcs;
async function ask(who, what, body = {}) {
    const r = await fetch(`http://127.0.0.1:${PCS}/${who}/${what}`, { method: 'POST', body: JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`pc ${what}: ${text}`);
    return JSON.parse(text);
}
export async function newPC(how, body) {
    const { key, id } = await ask('new', how, body);
    return { id, name: body.name, do: (what, more) => ask(key, what, more) };
}
/** A PC that scans another's QR code, once it's trusted. */
export async function scanIn(host, name) {
    const pc = await newPC('scan', { link: (await host.do('invite')).link, name });
    for (const until = Date.now() + PATIENCE; Date.now() < until; ) {
        if ((await host.do('devices')).some((d) => d.id === pc.id && d.state === 'trusted')) return pc;
        await sleep(100);
    }
    throw new Error(`${name} was not approved`);
}
let people = 0;
/** An account with one PC in it. */
export async function household(name = 'Desk PC') {
    const username = `person${Date.now().toString(36)}${people++}`;
    const password = 'correct horse battery';
    const pc = await newPC('register', { username, password, invite: inviteCode(), name });
    return { username, password, pc };
}
export async function received(pc, n = 1, patience = PATIENCE) {
    const until = Date.now() + patience;
    for (;;) {
        const r = await pc.do('received');
        if ((r.received?.length ?? 0) >= n) return r.received;
        if (Date.now() > until) throw new Error(`received ${r.received?.length ?? 0} of ${n}; problems: ${r.problems}`);
        await sleep(150);
    }
}

// ─── Browsers ─────────────────────────────────────────────────────────────
export const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1';
export const ANDROID = 'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36';
export let browser;
export async function phone({ agent = IPHONE, desktop = false, ...more } = {}) {
    const context = await browser.newContext(
        desktop
            ? { viewport: { width: 1280, height: 860 }, ...more }
            : {
                  viewport: { width: 390, height: 844 },
                  userAgent: agent,
                  hasTouch: true,
                  isMobile: browser.browserType().name() === 'chromium',
                  deviceScaleFactor: 2,
                  ...more,
              },
    );
    context.setDefaultTimeout(PATIENCE);
    const page = await context.newPage();
    watch(page);
    return page;
}
export const complaints = [];
export function watch(page) {
    page.on('pageerror', (e) => complaints.push(`error: ${e.message}`));
    page.on('console', (m) => {
        if (['error', 'warning'].includes(m.type()) && !/Failed to load resource|WebSocket connection/.test(m.text()))
            complaints.push(`${m.type()}: ${m.text()}`);
    });
}
/** Waits until a device that was just set up is ready, past the offer of notifications. */
export async function inside(page) {
    await page.locator('#notifyNo:visible, .destination:visible').first().waitFor();
    if (await page.locator('#notifyNo').isVisible()) await page.click('#notifyNo');
    await page.locator('.destination').first().waitFor();
}
/** Signs in with the household's password and has the PC approve that. */
export async function joinByPassword(home, page) {
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.click('#passwordButton');
    await page
        .locator('#waitingView')
        .waitFor()
        .catch(async (err) => {
            throw new Error(`the sign-in got stuck, and the page says: ${await page.locator('body').innerText()}`, { cause: err });
        });
    const { id } = (await home.pc.do('devices')).find((d) => d.state === 'pending');
    await home.pc.do('compare', { device: id });
    await page.click('#waitingMatch');
    await home.pc.do('approve', { device: id });
    await inside(page);
}
/** Opens Plop in a fresh browser that joins the household by QR code. */
export async function joined(home, options) {
    const page = await phone(options);
    if (options?.desktop) {
        await page.goto(ORIGIN + '/app');
        await joinByPassword(home, page);
        return page;
    }
    const { link } = await home.pc.do('invite');
    await page.goto(ORIGIN + link);
    const here = page.locator('#iphoneHere');
    if ((options?.agent ?? IPHONE) === IPHONE) await here.click();
    await inside(page);
    return page;
}
/** Brings a pane to the front, on a screen that shows one at a time. */
export async function pane(page, name) {
    if (await page.locator('#tabs').isVisible()) await page.click(`#${name}Tab`);
    await page.locator(`#${name}View:not([inert])`).waitFor();
    await page.waitForFunction((id) => Math.abs(document.getElementById(id).getBoundingClientRect().left) < 0.5 || innerWidth >= 1100, `${name}View`);
    await sleep(60);
}
const VIEWS = [
    ['phone', { width: 390, height: 844 }],
    ['desktop', { width: 1280, height: 860 }],
];
/** Pictures of what's shown now, in both themes and at both widths. */
export async function shot(page, name, full = true) {
    const before = complaints.length;
    const own = page.viewportSize();
    const webkitOnly = kind === 'webkit';
    await sleep(500); // a pane may still be moving
    for (const [width, size] of webkitOnly ? [['own', own]] : own.width === 320 ? [['narrow', own]] : VIEWS) {
        if (size.width !== own.width) await page.setViewportSize(size);
        for (const theme of ['light', 'dark']) {
            await page.emulateMedia({ colorScheme: theme });
            if (full) await page.evaluate(() => scrollTo(0, 0));
            const height =
                full &&
                (await page.evaluate(() => {
                    const panes = document.querySelector('#panes');
                    if (!panes || panes.hidden || document.querySelector('dialog[open]')) return 0;
                    const shown = [...document.querySelectorAll('.pane')].filter((p) => !p.inert);
                    return (
                        innerHeight - panes.clientHeight + Math.max(...shown.map((p) => p.firstElementChild.offsetHeight + (p.children[1]?.offsetHeight ?? 0)))
                    );
                }));
            if (height > size.height) {
                await page.setViewportSize({ width: size.width, height });
                await sleep(250);
            }
            const dir = path.join(SHOTS, webkitOnly ? 'webkit' : 'chromium', `${width}-${theme}`);
            fs.mkdirSync(dir, { recursive: true });
            await page.screenshot({ path: path.join(dir, `${name.replace(/^(phone|desktop|narrow)-/, '')}.png`), fullPage: full, animations: 'disabled' });
            if (height > size.height) await page.setViewportSize(size);
        }
        if (size.width !== own.width) await page.setViewportSize(own);
    }
    await sleep(webkitOnly ? 400 : 0);
    complaints.push(...complaints.splice(before).filter((c) => !c.includes('Refused to apply a stylesheet'))); // Playwright's own
}

/** The QR code's picture, without the message Playwright's own style causes in WebKit. */
export async function qrPicture(page) {
    const before = complaints.length;
    const png = await page.locator('#inviteQR').screenshot();
    await sleep(400);
    complaints.push(...complaints.splice(before).filter((c) => !c.includes('Refused to apply a stylesheet')));
    return png;
}

/** `serve` is for startServer, and `whole` takes the browser that also has notifications. */
export async function setup({ serve = {}, whole = false } = {}) {
    await new Promise((r) => {
        proxy.listen(PORT, '127.0.0.1', r);
    });
    await startServer(serve).catch(async (err) => {
        await teardown();
        throw err;
    });
    pcs = spawn(path.join(BIN, 'pc'), [`http://127.0.0.1:${SERVER}`, String(PCS)], {
        stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...process.env, GOMAXPROCS: '2' },
    });
    for (
        let i = 0;
        i < 200 &&
        !(await fetch(`http://127.0.0.1:${PCS}/`).then(
            () => true,
            () => false,
        ));
        i++
    )
        await sleep(50);
    browser =
        kind === 'webkit' ? webkitWithStorage() : await chromium.launch({ args: ['--enable-precise-memory-info'], ...(whole ? { channel: 'chromium' } : {}) });
}
/** WebKit keeps files only in a real profile, so every context gets one of its own. */
function webkitWithStorage() {
    const open = new Set();
    return {
        contexts: () => [...open],
        browserType: () => webkit,
        async newContext(options) {
            const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'plop-'));
            const context = await webkit.launchPersistentContext(profile, { ...options, headless: true });
            open.add(context);
            context.on('close', () => {
                open.delete(context);
                fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
            });
            return context;
        },
        async close() {
            for (const c of [...open]) await c.close();
        },
    };
}
export async function teardown() {
    await browser?.close();
    pcs?.kill();
    await stopServer();
    proxy.closeAllConnections();
    proxy.close();
}
