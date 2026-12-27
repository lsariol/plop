// What once went wrong, so it doesn't again.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as h from './harness.mjs';
import { records } from './receive.mjs';

before(() => h.setup());
after(h.teardown);
beforeEach(() => {
    h.complaints.length = 0;
});
afterEach(async () => {
    h.restore();
    Object.assign(h.line, { rate: 0, onChunk: null, onAny: null });
    const said = [...h.complaints];
    for (const c of h.browser.contexts()) await c.close();
    assert.deepEqual(said, []);
});
const quiet = (pattern) => {
    h.complaints.splice(0, h.complaints.length, ...h.complaints.filter((c) => !pattern.test(c)));
};
const row = (page, words) => page.locator('#activityList li', { hasText: words }).first();
const button = (page, name) => page.getByRole('button', { name, exact: true });
const send = async (page, text, files) => {
    await h.pane(page, 'send');
    if (text) await page.fill('#message', text);
    if (files) await page.setInputFiles('#fileInput', files);
    await page.click('#sendButton');
};
const texts = async (pc) => ((await pc.do('received')).received ?? []).map((g) => g.text);
/** Everything kept in the browser. */
const kept = (page) =>
    page.evaluate(
        () =>
            new Promise((resolve) => {
                const open = indexedDB.open('plop');
                open.onsuccess = () => {
                    const out = {};
                    const t = open.result.transaction(['values', 'sends']);
                    for (const store of ['values', 'sends']) {
                        t.objectStore(store).openCursor().onsuccess = ({ target: { result: c } }) => {
                            if (!c) return;
                            out[c.key] = c.value;
                            c.continue();
                        };
                    }
                    t.oncomplete = () => {
                        open.result.close();
                        resolve({
                            keys: Object.keys(out),
                            text: JSON.stringify([out, { ...localStorage }, { ...sessionStorage }]),
                            pub: out.keys && btoa(String.fromCharCode(...out.keys.signPub)),
                            form: out.keys && Object.keys(out.keys),
                            statements: out.statements,
                        });
                    };
                };
            }),
    );
const signIn = async (page, home) => {
    await page.fill('#username', home.username);
    await page.fill('#password', home.password);
    await page.click('#passwordButton');
};
const until = async (check, what = String(check)) => {
    for (let i = 0; !(await check()); i++) {
        assert.ok(i < 100, what);
        await h.sleep(100);
    }
};
/** A phone whose message waits on the server for a PC that's offline, and which then loses its connection. */
async function waitingSend(text) {
    const home = await h.household();
    const page = await h.joined(home);
    await home.pc.do('online', { online: 'no' });
    await page.locator('.destination .offline').waitFor();
    await send(page, text);
    await row(page, "gets it when it's back online").waitFor();
    h.cut();
    return { home, page };
}
const back = async (home) => {
    await home.pc.do('online', { online: 'yes' });
    await h.sleep(1500);
};

// ─── Canceled sends ────────────────────────────────────────────────────

test('canceled without a connection, then sent again: arrives once', async () => {
    const { home, page } = await waitingSend('once only');
    await h.pane(page, 'activity');
    await button(page, 'Cancel').click();
    await row(page, 'Canceling').getByText('needs a connection').waitFor();
    await h.shot(page, 'phone-canceling');
    await h.pane(page, 'activity');
    await button(page, 'Send again').click();
    await row(page, 'Waiting').waitFor();
    h.restore();
    await row(page, "gets it when it's back online").waitFor({ timeout: 60_000 });
    await back(home);
    await row(page, 'Delivered').waitFor();
    assert.deepEqual(await texts(home.pc), ['once only']);
});

test('canceled without a connection, taken off the list, reopened: never arrives', async () => {
    const { home, page } = await waitingSend('never');
    await h.pane(page, 'activity');
    await button(page, 'Cancel').click();
    await row(page, 'Cancel').waitFor();
    await h.pane(page, 'activity');
    await page.getByRole('button', { name: 'Remove never from the list' }).click();
    await row(page, 'never').waitFor({ state: 'detached' });
    await h.sleep(300);
    await page.goto('about:blank');
    h.restore();
    h.line.requests.length = 0;
    await page.goto(h.ORIGIN + '/app');
    await page.locator('#connection', { hasText: 'Connected' }).waitFor();
    await h.sleep(800);
    await back(home);
    assert.deepEqual(await texts(home.pc), []);
    assert.equal(
        (await kept(page)).keys.some((k) => k.startsWith('cancel ')),
        false,
    );
});

test('canceled without a connection, then edited and sent: only the new one arrives', async () => {
    const { home, page } = await waitingSend('first try');
    await h.pane(page, 'activity');
    await button(page, 'Cancel').click();
    await h.pane(page, 'activity');
    await button(page, 'Edit').click();
    await until(async () => (await page.inputValue('#message')) === 'first try');
    await send(page, 'second try');
    await row(page, 'Waiting').waitFor();
    h.restore();
    await row(page, "gets it when it's back online").waitFor({ timeout: 60_000 });
    await back(home);
    await row(page, 'Delivered').waitFor();
    assert.deepEqual(await texts(home.pc), ['second try']);
});

test('it was delivered before the cancel got through: said so, and not sent again', async () => {
    const { home, page } = await waitingSend('too late');
    await h.pane(page, 'activity');
    await button(page, 'Cancel').click();
    await h.pane(page, 'activity');
    await button(page, 'Send again').click();
    await back(home); // only the phone has no connection
    assert.deepEqual(await texts(home.pc), ['too late']);
    h.restore();
    await row(page, 'Delivered').waitFor({ timeout: 60_000 });
    await h.sleep(1500);
    assert.deepEqual(await texts(home.pc), ['too late']);
    assert.equal(await page.locator('#activityList li').count(), 1);
});

test('leaving the account drops what was still to be canceled', async () => {
    const { page } = await waitingSend('secret plan');
    await h.pane(page, 'activity');
    await button(page, 'Cancel').click();
    await until(async () => (await kept(page)).keys.some((k) => k.startsWith('cancel ')), 'nothing noted');
    h.line.onAny = async (req, res) => {
        if (!req.url.endsWith('/cancel')) return false;
        res.writeHead(503).end();
        return true;
    };
    h.restore();
    await page.locator('#connection', { hasText: 'Connected' }).waitFor({ timeout: 60_000 });
    await page.click('#settingsButton');
    await page.click('#leave');
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    await until(async () => (await kept(page)).keys.length === 0, 'something was kept');
    assert.ok(!(await kept(page)).text.includes('secret plan'));
});

// ─── Several tabs ──────────────────────────────────────────────────────

test('signing in on a tab left behind keeps the keys the other tab made', async () => {
    const home = await h.household();
    const stale = await h.phone();
    await stale.goto(h.ORIGIN + '/app');
    await stale.locator('#signInView').waitFor();
    const fresh = await stale.context().newPage();
    h.watch(fresh);
    await fresh.goto(h.ORIGIN + '/app');
    await signIn(fresh, home);
    await fresh.locator('#waitingView').waitFor();
    const { pub } = await kept(fresh);
    await signIn(stale, home);
    await stale.locator('#waitingView').waitFor();
    assert.equal((await kept(stale)).pub, pub);
    assert.equal((await home.pc.do('devices')).filter((d) => d.state === 'pending').length, 1);
});

test('a tab left behind takes over the new keys when it is used again, and erases nothing', async () => {
    const home = await h.household();
    const stale = await h.joined(home);
    const { pub } = await kept(stale);
    const fresh = await stale.context().newPage();
    h.watch(fresh);
    await fresh.goto(h.ORIGIN + '/app');
    await fresh.locator('#sendView').waitFor();
    await fresh.click('#settingsButton');
    await fresh.click('#leave');
    await fresh.click('#askYes');
    await fresh.locator('#signInView').waitFor();
    await signIn(fresh, home);
    await fresh.locator('#waitingView').waitFor();
    const now = (await kept(fresh)).pub;
    assert.notEqual(now, pub);
    await stale.evaluate(() => window.dispatchEvent(new Event('focus')));
    await stale.locator('#waitingView').waitFor();
    await h.sleep(500);
    assert.equal((await kept(fresh)).pub, now);
    assert.equal((await home.pc.do('devices')).filter((d) => d.state === 'pending').length, 1);
});

test('a tab left behind is told it was removed after the other tab signed in again', async () => {
    const home = await h.household();
    const stale = await h.joined(home);
    // it doesn't hear that its connection was closed, as after the computer slept
    await stale.routeWebSocket(/events/, (ws) => {
        const server = ws.connectToServer();
        server.onMessage((m) => ws.send(m));
        server.onClose(() => {});
    });
    await stale.reload();
    await stale.locator('.destination .online').waitFor();
    // the stale tab's own answer comes late, when the other tab already has new keys
    let release;
    const hold = new Promise((r) => {
        release = r;
    });
    let taken = false;
    h.line.onAny = async (req, res) => {
        if (taken || req.url !== '/api/v1/account') return false;
        taken = true;
        await hold;
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"code":"device_revoked","message":"x"}}');
        return true;
    };
    await stale.click('#settingsButton'); // asks for the account
    await until(() => taken, 'never asked');
    const fresh = await stale.context().newPage();
    h.watch(fresh);
    await fresh.goto(h.ORIGIN + '/app');
    await fresh.locator('#sendView').waitFor();
    await fresh.click('#settingsButton');
    await fresh.click('#leave');
    await fresh.click('#askYes');
    await fresh.locator('#signInView').waitFor();
    await signIn(fresh, home);
    await fresh.locator('#waitingView').waitFor();
    const { pub } = await kept(fresh);
    release();
    await h.sleep(1500);
    assert.equal((await kept(fresh)).pub, pub);
    assert.equal((await home.pc.do('devices')).filter((d) => d.state === 'pending').length, 1);
});

// ─── Blocked storage ───────────────────────────────────────────────────

const blocked = (names) =>
    names.forEach((name) =>
        Object.defineProperty(window, name, {
            get() {
                throw new DOMException('The operation is insecure.', 'SecurityError');
            },
        }),
    );

test('small storage blocked: the app and the phone page still work', async () => {
    const home = await h.household();
    const page = await h.phone({ agent: h.ANDROID });
    await page.addInitScript(blocked, ['localStorage', 'sessionStorage']);
    await page.goto(h.ORIGIN + '/phone');
    await page.locator('#androidSteps').waitFor();
    await page.goto(h.ORIGIN + '/app');
    await signIn(page, home);
    await page.locator('#waitingView').waitFor();
    const { id } = (await home.pc.do('devices')).find((d) => d.state === 'pending');
    await home.pc.do('compare', { device: id });
    await page.click('#waitingMatch');
    await home.pc.do('approve', { device: id });
    await page.locator('.destination').waitFor();
    await send(page, 'without storage');
    assert.deepEqual(
        (await h.received(home.pc)).map((g) => g.text),
        ['without storage'],
    );
});

for (const [how, script] of [
    [
        'refused',
        () => {
            IDBFactory.prototype.open = () => {
                throw new DOMException('The operation is insecure.', 'SecurityError');
            };
        },
    ],
    [
        'silent',
        () => {
            IDBFactory.prototype.open = () => ({});
        },
    ],
]) {
    test(`4: the browser's database is ${how}: said plainly`, async () => {
        const home = await h.household();
        const page = await h.phone();
        await page.addInitScript(script);
        await page.goto(h.ORIGIN + '/app');
        await page.locator('#signInWhy', { hasText: "This browser can't keep this device's keys" }).waitFor();
        await signIn(page, home);
        await page.locator('#passwordError', { hasText: "This browser can't keep this device's keys" }).waitFor();
        quiet(/storage:|no_keys|keep this device's keys/);
    });
}

// ─── Full storage ──────────────────────────────────────────────────────

const full = () => {
    window.full = false;
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function (...args) {
        if (window.full) throw new DOMException('Quota exceeded.', 'QuotaExceededError');
        return put.apply(this, args);
    };
};

/** The first list of tags is stored soon after joining, which the storage has to have room for. */
const tagsAreHere = (page) =>
    until(async () => (await records(page, 'values')).some((value) => value?.changes && value.revision !== null), 'the tags are here');

test('storage full: said so, and the draft stays', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await tagsAreHere(page);
    await page.addInitScript(full);
    await page.reload();
    await page.locator('.destination .online').waitFor();
    await page.evaluate(() => {
        window.full = true;
    });
    await page.fill('#tag', 'ideas');
    await page.press('#tag', 'Enter');
    await send(page, 'worth keeping');
    await page.locator('#composerError', { hasText: "This device's storage is full" }).waitFor();
    assert.equal(await page.inputValue('#message'), 'worth keeping');
    await h.shot(page, 'phone-storage-full');
    await page.evaluate(() => {
        window.full = false;
    });
    await page.click('#sendButton');
    assert.deepEqual(
        (await h.received(home.pc)).map((g) => [g.text, g.tags]),
        [['worth keeping', ['ideas']]],
    );
});

test('storage full: a removed device is no longer trusted all the same', async () => {
    const home = await h.household();
    const laptop = await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home);
    await tagsAreHere(page);
    await page.addInitScript(full);
    await page.reload();
    await page.locator('.destination .online').nth(1).waitFor();
    await page.evaluate(() => {
        window.full = true;
    });
    await home.pc.do('revoke', { device: laptop.id });
    await until(async () => (await page.locator('.destination').count()) === 1, 'still a destination');
    await page.locator('#notices', { hasText: "This device's storage is full" }).waitFor();
});

// ─── Keys ──────────────────────────────────────────────────────────────

/** Safari stores an X25519 key, but gives nothing back. */
const loses = () => {
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function (value, ...rest) {
        return put.call(this, value?.encKey ? { ...value, encKey: null } : value, ...rest);
    };
};

test('keys are kept as they are where that works', async () => {
    const page = await h.joined(await h.household());
    const { form } = await kept(page);
    assert.ok(form.includes('encKey') && !form.includes('wrappedEncKey'), form.join());
    if (process.env.BROWSER !== 'webkit') {
        assert.equal(
            await page.evaluate(
                () =>
                    new Promise((r) => {
                        const o = indexedDB.open('plop');
                        o.onsuccess = () => {
                            o.result.transaction('values').objectStore('values').get('keys').onsuccess = (e) => r(e.target.result.encKey.extractable);
                        };
                    }),
            ),
            false,
        );
    }
    await page.reload();
    await page.locator('.destination').waitFor();
});

test('wrapped where the browser loses them, and they open later too', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.addInitScript(loses);
    await page.goto(h.ORIGIN + (await home.pc.do('invite')).link);
    await page.click('#iphoneHere');
    await page.locator('.destination').waitFor();
    const { form, pub } = await kept(page);
    assert.ok(form.includes('wrappedEncKey') && !form.includes('encKey'), form.join());
    await page.reload();
    await page.locator('.destination').waitFor();
    assert.equal((await kept(page)).pub, pub);
    await send(page, 'with wrapped keys');
    assert.deepEqual(
        (await h.received(home.pc)).map((g) => g.text),
        ['with wrapped keys'],
    );
});

// ─── Pairing ─────────────────────────────────────────────────────

/** A phone that scanned a code the PC no longer knows: it vouched for the PC, but isn't let in. */
async function halfWay(home) {
    const { link } = await home.pc.do('invite');
    await home.pc.do('forget-secret');
    const page = await h.phone();
    await page.goto(h.ORIGIN + link);
    await page.click('#iphoneHere');
    await page.locator('#waitingText', { hasText: 'Finishing up' }).waitFor();
    return page;
}

test('turned away after a scan: the approval it gave is gone', async () => {
    const home = await h.household();
    const page = await halfWay(home);
    await until(async () => (await kept(page)).statements?.length === 1, 'no approval to begin with');
    const { id } = (await home.pc.do('devices')).find((d) => d.state === 'pending');
    await home.pc.do('reject', { device: id });
    await page.getByText("This device wasn't added.").waitFor();
    await until(async () => !(await kept(page)).statements, 'the approval is still there');
});

test('no update while two devices get to know each other', async () => {
    const home = await h.household();
    const page = await h.phone();
    await page.goto(h.ORIGIN + '/app');
    await signIn(page, home);
    await page.locator('#waitingView').waitFor();
    const { id } = (await home.pc.do('devices')).find((d) => d.state === 'pending');
    await home.pc.do('compare', { device: id });
    const shown = page.locator('#waitingNumber').filter({ hasText: /\d{3} \d{3}/ });
    const number = await shown.textContent();
    h.line.onAny = async (req, res) => {
        if (req.url !== '/app/version') return false;
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('0123abcd');
        return true;
    };
    let loads = 0;
    page.on('load', () => {
        loads++;
    });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await h.sleep(1500);
    assert.equal(loads, 0);
    assert.equal(await shown.textContent(), number);
    // once that's over, it comes
    await page.click('#waitingMatch');
    await home.pc.do('approve', { device: id });
    await page.locator('.destination').waitFor();
    await until(() => loads === 1, 'the update never came');
});

// ─── Sending again ─────────────────────────────────────────────

test('not confirmed: it can be sent again, files and all', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    let forge = true;
    h.line.onAny = async (req, res) => {
        if (!forge || req.method !== 'GET' || !/^\/api\/v1\/transfers\/[^/?]+$/.test(req.url)) return false;
        const answer = await fetch(`http://127.0.0.1:${h.PORT + 1}${req.url}`, { headers: { cookie: req.headers.cookie, 'plop-client': 'web/0.5.0' } });
        const body = await answer.json();
        if (body.state === 'delivered') body.receipt = body.receipt.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
        res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        return true;
    };
    await send(page, 'really?', [{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') }]);
    await row(page, 'Not confirmed').waitFor();
    await h.shot(page, 'phone-not-confirmed');
    forge = false;
    await h.pane(page, 'activity');
    await button(page, 'Send again').click();
    await row(page, 'Delivered').waitFor();
    const got = await texts(home.pc);
    assert.deepEqual(got, ['really?', 'really?']);
    assert.equal(await button(page, 'Send again').count(), 0);
});

test('a file that changed is not put back, but named; the good one is', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    const p = '/tmp/changes.bin';
    fs.writeFileSync(p, Buffer.alloc(30e6, 1));
    fs.utimesSync(p, 1.7e9, 1.7e9); // WebKit compares whole seconds
    const good = '/tmp/good.txt';
    fs.writeFileSync(good, 'good');
    h.line.rate = 5e6;
    await page.fill('#message', 'with files');
    await page.setInputFiles('#fileInput', [p, good]);
    h.line.onAny = async (req) => {
        if (req.method === 'POST' && req.url === '/api/v1/transfers') fs.writeFileSync(p, 'changed');
        return false;
    };
    await page.click('#sendButton');
    await row(page, 'Choose it again.').waitFor();
    await h.pane(page, 'activity');
    await button(page, 'Edit').click();
    await page.locator('#filesAgain', { hasText: `Choose your files again: changes.bin` }).waitFor();
    assert.deepEqual(await page.locator('#fileList .row-main').allTextContents(), [`good.txt`]);
    await h.shot(page, 'phone-choose-again');
    fs.rmSync(p);
    fs.rmSync(good);
});

// ─── Focus and large text ─────────────────────────────────────────────

const focused = (page) => page.evaluate(() => document.activeElement.getAttribute('aria-label') || document.activeElement.id || document.activeElement.tagName);

test('the focus goes somewhere sensible after renaming and removing', async () => {
    const home = await h.household();
    await h.scanIn(home.pc, 'Laptop');
    const page = await h.joined(home, { desktop: true });
    await page.locator('.destination', { hasText: 'Desk PC' }).click();
    for (const text of ['one', 'two']) {
        await page.fill('#message', text);
        await page.click('#sendButton');
        await row(page, text).getByText('Delivered').waitFor();
    }
    await page.getByRole('button', { name: 'Remove two from the list' }).press('Enter');
    await row(page, 'two').waitFor({ state: 'detached' });
    await until(async () => (await focused(page)) === 'Remove one from the list', 'not on the next row');
    await page.keyboard.press('Enter');
    await until(async () => (await focused(page)) === 'activityTitle', 'not on the title');

    await page.click('#settingsButton');
    await page.getByRole('button', { name: 'Rename Laptop' }).press('Enter');
    await page.fill('#renameName', 'Old laptop');
    await page.keyboard.press('Enter');
    await page.locator('#renameDialog').waitFor({ state: 'hidden' });
    await until(async () => (await focused(page)) === 'Rename Old laptop', 'not on the renamed device');
    await page.getByRole('button', { name: 'Remove Old laptop' }).press('Enter');
    await page.locator('#removeButton').press('Enter');
    await page.locator('#removeDialog').waitFor({ state: 'hidden' });
    await until(async () => (await focused(page)) === 'devicesTitle', 'not on the list of devices');
});

test('text at 200%', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await page.addInitScript(() =>
        document.addEventListener('DOMContentLoaded', () => {
            document.documentElement.style.fontSize = '200%';
        }),
    );
    const check = async (where) => {
        for (const width of [390, 320]) {
            await page.setViewportSize({ width, height: 844 });
            const bad = await page.evaluate(() => {
                const out = [];
                const { scrollWidth, clientWidth } = document.documentElement;
                if (scrollWidth > clientWidth)
                    out.push(
                        `${scrollWidth} wide`,
                        ...[...document.querySelectorAll('body *')]
                            .filter((e) => e.getBoundingClientRect().right > clientWidth + 1)
                            .slice(0, 5)
                            .map((e) => `${e.tagName} ${e.id} ${e.className?.baseVal ?? e.className}`),
                    );
                const title = document.querySelector('.header-title, h1');
                if (title.textContent === 'plop') {
                    const range = document.createRange();
                    range.selectNodeContents(title);
                    if (range.getClientRects().length > 1) out.push('plop breaks');
                }
                for (const d of document.querySelectorAll('dialog[open]'))
                    if (d.scrollWidth > d.clientWidth) out.push(`dialog ${d.scrollWidth} > ${d.clientWidth}`);
                return out;
            });
            assert.deepEqual(bad, [], `${where} at ${width}`);
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await h.shot(page, `phone-large-${where}`);
    };
    await page.reload();
    await page.locator('#connection', { hasText: 'Connected' }).waitFor();
    await page.fill('#tag', 'recipes');
    await page.press('#tag', 'Enter');
    await send(page, 'large', [{ name: 'IMG_2024_holiday_pictures.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('x') }]);
    await row(page, 'Delivered').waitFor();
    await check('main');
    await page.click('#settingsButton');
    await check('settings');
    await page.click('#addDevice');
    await page.locator('#inviteQR svg').waitFor();
    await check('add');
    await page.click('#inviteDone');
    for (const p of ['/', '/phone']) {
        await page.goto(h.ORIGIN + p);
        await check(p === '/' ? 'home' : 'phone');
    }
    await page.goto(h.ORIGIN + '/app');
    await page.click('#settingsButton');
    await page.click('#leave');
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    await check('signin');
});

// ─── Signing out ────────────────────────────────────────────────────

test('tags are not said to choose a folder', async () => {
    const page = await h.joined(await h.household());
    assert.match(await page.locator('label[for=tag]').innerText(), /kept with what you send/);
    assert.doesNotMatch(await page.innerText('body'), /folder/);
});

test('signing out leaves nothing to read, and what waits still arrives', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await home.pc.do('online', { online: 'no' });
    await page.locator('.destination .offline').waitFor();
    await send(page, 'private message');
    await row(page, "gets it when it's back online").waitFor();
    await page.fill('#message', 'private draft');
    await page.click('#settingsButton');
    await page.click('#signOut');
    await page.getByText('are erased from this device').waitFor();
    await h.shot(page, 'phone-sign-out', false);
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    await until(async () => !(await kept(page)).text.includes('private'), 'something can still be read');
    await back(home);
    assert.deepEqual(await texts(home.pc), ['private message']);
    await signIn(page, home);
    await page.locator('.destination').waitFor({ state: 'attached' });
    assert.equal(await page.inputValue('#message'), '');
});

test('removing this device erases the draft and the messages', async () => {
    const home = await h.household();
    const page = await h.joined(home);
    await home.pc.do('online', { online: 'no' });
    await page.locator('.destination .offline').waitFor();
    await send(page, 'private message');
    await row(page, "gets it when it's back online").waitFor();
    await page.fill('#message', 'private draft');
    await page.click('#settingsButton');
    await page.click('#leave');
    await page.click('#askYes');
    await page.locator('#signInView').waitFor();
    assert.ok(!(await kept(page)).text.includes('private'));
});
