// What the tests of receiving share.

import * as h from './harness.mjs';

const b64 = (data) => Buffer.from(data).toString('base64');
export const ownId = async (home, name = 'iPhone') => (await home.pc.do('devices')).find((d) => d.name.startsWith(name) && d.state === 'trusted').id;
/** Has the PC send. Files are {name, type, data} or {name, type, size, seed}. */
export async function send(home, to, { text, tags, files = [], ...more } = {}, extra = {}) {
    const content = {
        text,
        tags,
        ...more,
        files: files.map((f) => ({ name: f.name, size: f.size ?? f.data.length, type: f.type })),
        contents: files.map((f) => (f.data ? { data: b64(f.data) } : { seed: f.seed ?? 1 })),
    };
    return (await home.pc.do('send', { device: to, content: JSON.stringify(content), ...extra })).transfer;
}
export const receipt = (home, transfer, result) => home.pc.do('receipt', { transfer, result });
export const go = h.pane;
export const item = (page, words) => page.locator('#inboxList .item', { hasText: words }).first();
/** What the browser's private storage holds: paths and sizes. */
export const kept = (page) =>
    page.evaluate(async () => {
        const all = {};
        const walk = async (folder, path) => {
            for await (const [name, handle] of folder.entries()) {
                try {
                    if (handle.kind === 'directory') await walk(handle, `${path}${name}/`);
                    else all[path + name] = (await handle.getFile()).size;
                } catch (err) {
                    if (err.name !== 'NotFoundError') throw err; // it may be deleted while it's looked at
                }
            }
        };
        await walk(await navigator.storage.getDirectory(), '');
        return all;
    });
export const until = async (what, act, ms = h.PATIENCE) => {
    const end = Date.now() + ms;
    let last;
    for (;;) {
        last = await act();
        if (last) return last;
        if (Date.now() > end) throw new Error(`not in time: ${what}`);
        await h.sleep(100);
    }
};
export const activity = (page, words) => page.locator('#activityList li', { hasText: words }).first();
export const own = (files) => Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith('received/')));

/** What's in one of the page's stores. */
export const records = (page, store) =>
    page.evaluate(
        (name) =>
            new Promise((ok, no) => {
                const request = indexedDB.open('plop');
                request.onerror = () => no(request.error);
                request.onsuccess = () => {
                    const all = request.result.transaction(name).objectStore(name).getAll();
                    all.onsuccess = () => {
                        request.result.close();
                        ok(all.result);
                    };
                };
            }),
        store,
    );
/** Changes a record behind the app's back. */
export const change = (page, store, key, values) =>
    page.evaluate(
        ([name, id, more]) =>
            new Promise((ok, no) => {
                const request = indexedDB.open('plop');
                request.onerror = () => no(request.error);
                request.onsuccess = () => {
                    const transaction = request.result.transaction(name, 'readwrite');
                    const records = transaction.objectStore(name);
                    records.get(id).onsuccess = ({ target }) => records.put({ ...target.result, ...more });
                    transaction.oncomplete = () => {
                        request.result.close();
                        ok();
                    };
                };
            }),
        [store, key, values],
    );
/** Changes a byte of the first file of a transfer. */
export const damage = (page, id, at) =>
    page.evaluate(
        async ([name, place]) => {
            const folder = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('received')).getDirectoryHandle(name);
            const handle = await folder.getFileHandle('0');
            const [before] = new Uint8Array(await (await handle.getFile()).slice(place, place + 1).arrayBuffer());
            const file = await handle.createWritable({ keepExistingData: true });
            await file.write({ type: 'write', position: place, data: new Uint8Array([before ^ 1]) });
            await file.close();
        },
        [id, at],
    );

/** Real photos of different shapes, for `send`. */
export const photos = async (page, n) =>
    (
        await page.evaluate(
            (many) =>
                Array.from({ length: many }, (_, i) => {
                    const canvas = document.createElement('canvas');
                    [canvas.width, canvas.height] = i % 2 ? [900, 600] : [600, 1100];
                    const context = canvas.getContext('2d');
                    const colors = context.createLinearGradient(0, 0, 900, 900);
                    colors.addColorStop(0, `hsl(${i * 30} 70% 60%)`);
                    colors.addColorStop(1, `hsl(${i * 30 + 60} 60% 30%)`);
                    context.fillStyle = colors;
                    context.fillRect(0, 0, 1100, 1100);
                    return canvas.toDataURL('image/jpeg').split(',')[1];
                }),
            n,
        )
    ).map((data, i) => ({ name: `IMG_${i}.jpg`, type: 'image/jpeg', data: Buffer.from(data, 'base64') }));

/** Stands in for the share sheet and the clipboard: what went there is in `shared` and `copied`, and `closeSheet` closes the sheet. */
export async function sheet(page, more = {}) {
    await page.addInitScript((given) => {
        Object.assign(window, { shared: [], sizes: [], copied: [], closeSheet: false });
        const share = async (data) => {
            if (navigator.userActivation && !navigator.userActivation.isActive) throw new DOMException('no tap', 'NotAllowedError');
            if (window.closeSheet) throw new DOMException('closed', 'AbortError');
            window.sizes.push(...(data.files ?? []).map(({ size }) => size));
            window.shared.push(data.files ? data.files.map(({ name }) => name) : data.text);
        };
        const canShare = ({ files }) => files.every(({ name }) => !name.startsWith('odd.'));
        for (const [name, value] of Object.entries({ share, canShare, ...given })) Object.defineProperty(navigator, name, { value });
        const clipboard = navigator.clipboard ?? {};
        Object.defineProperty(clipboard, 'writeText', {
            value: async (text) => {
                window.copied.push(text);
            },
        });
        Object.defineProperty(clipboard, 'write', {
            value: async ([picture]) => {
                window.copied.push((await picture.getType('image/png')).size > 100);
            },
        });
    }, more);
    await page.reload();
    await page.locator('#sendView').waitFor();
}
