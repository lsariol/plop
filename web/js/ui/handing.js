// Handing what was received to other apps: saving, sharing and copying.

import { fileOf } from '../engine/files.js';
import { isApple, isInstalled, isPhone } from '../engine/platform.js';
import { isPicture, isVideo, safeType } from '../engine/summary.js';
import { ask } from './dom.js';
import { toPNG } from './pictures.js';
import { local } from './storage.js';
import { count } from './words.js';

/** Safari reads everything it shares into memory. Chrome refuses more than this. */
const MOST_SHARED = isApple() || !('userAgentData' in navigator) ? { bytes: 500e6, files: 100 } : { bytes: 50 * 1024 * 1024, files: 10 };
/** On an iPhone's home screen a download can open a page that only closing the app gets rid of (WebKit bugs 290847 and 236943). */
const DOWNLOADS_TRAP = isApple() && isInstalled();
/** A browser may still be reading a file long after the tap that saved it. */
const RELEASE_AFTER = 10 * 60_000;
/** Browsers drop downloads that start at the same moment. */
const BETWEEN_SAVES = 400;
/** What an iPhone offers to put into Photos. It goes by the ending of the name, whatever the type. */
const FOR_PHOTOS = /\.(jpe?g|png|gif|hei[cf]|webp|mp4|m4v|mov)$/i;
/** Which ways to save by a share sheet were explained already. */
const EXPLAINED = 'plop-explained-saving';

const isForPhotos = (file) => FOR_PHOTOS.test(file.name) && file.type !== 'application/octet-stream';
const things = (files) =>
    files.every(isPicture)
        ? count(files.length, 'photo', 'photos')
        : files.every(isVideo)
          ? count(files.length, 'video', 'videos')
          : count(files.length, 'file', 'files');

/** What an iPhone's share sheet calls saving these to Photos. For several kinds at once that isn't certain. */
function namedInSheet(files) {
    const kind = files.every(isPicture) ? 'Image' : files.every(isVideo) ? 'Video' : null;
    if (!kind) return 'Save …';
    return files.length === 1 ? `Save ${kind}` : `Save ${files.length} ${kind}s`;
}

/** The sheet only tells that something was done with them, not what. */
const wentWell = (what) => `Done. ${what} went where you chose.`;

export function createHanding({ onReady }) {
    const held = new Map(); // by transfer, its files by their numbers as the browser takes them, or null while they're looked up

    async function hold({ id, files }) {
        const before = held.get(id) ?? [];
        held.set(id, null);
        const found = await Promise.all(
            files.map(async (f) => {
                try {
                    return [f.number, new File([await fileOf(id, f.number)], f.name, { type: safeType(f) })];
                } catch {
                    return [f.number, 'gone'];
                }
            }),
        );
        held.set(id, new Map([...before, ...found]));
        onReady();
    }

    /** The files of some picks that are still here. They're looked up ahead, since sharing only works straight from a tap. Null while that takes. */
    function filesOf(picks) {
        const all = picks.flatMap((pick) => {
            if (pick.files.length === 0) return [];
            const known = held.get(pick.id);
            if (known !== null && !pick.files.every(({ number }) => known?.has(number))) hold(pick);
            return pick.files.map(({ number }) => known?.get(number));
        });
        return all.every(Boolean) ? all.filter((file) => file !== 'gone') : null;
    }

    function canShare(files) {
        if (!navigator.canShare || files.length === 0 || files.length > MOST_SHARED.files) return false;
        return files.reduce((sum, f) => sum + f.size, 0) <= MOST_SHARED.bytes && navigator.canShare({ files });
    }

    /** Opens the share sheet, and returns whether something was done with it. */
    async function share(data) {
        try {
            await navigator.share(data);
            return true;
        } catch (err) {
            if (err.name === 'AbortError') return false;
            throw new Error("That couldn't be handed over. Try again.", { cause: err });
        }
    }

    /** Says once what to tap in the share sheet, where phones keep this. */
    async function explain(kind, what) {
        const known = (local.get(EXPLAINED) ?? '').split(' ');
        if (known.includes(kind)) return true;
        if (!(await ask(`Next, tap ${what}`, '', 'OK'))) return false;
        local.set(EXPLAINED, [...known, kind].join(' ').trim());
        return true;
    }

    /** Saving by the share sheet: on an iPhone or iPad nothing else can, and nowhere else into another app. */
    async function saveBySheet(kind, what, data, done) {
        if (!(await explain(kind, what)) || !(await share(data))) return { text: 'Nothing was saved.', isDone: false };
        return { text: done, isDone: true };
    }

    async function download(files) {
        if (
            DOWNLOADS_TRAP &&
            !(await ask(
                'Save this file?',
                "Your iPhone can't share it, only save it. It may show a page without a way back: then close Plop and open it again. Your Inbox stays as it is.",
                'Save',
            ))
        )
            return null;
        for (const [i, file] of files.entries()) {
            if (i > 0)
                await new Promise((resolve) => {
                    setTimeout(resolve, BETWEEN_SAVES);
                });
            const link = document.createElement('a');
            link.href = URL.createObjectURL(file);
            link.download = file.name;
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), RELEASE_AFTER);
        }
        return { text: `Downloading ${things(files)}. Your browser shows when ${files.length === 1 ? "it's" : "they're"} done.`, isDone: true };
    }

    const copyText = async (text) => {
        await navigator.clipboard.writeText(text);
        return { text: 'Copied', isDone: true };
    };

    /** Safari takes a picture that's still being made only this way, straight from the tap. */
    const copyPicture = async (file) => {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': toPNG(file) })]);
        return { text: 'Copied', isDone: true };
    };

    /** Saving files on an iPhone or iPad: what Photos takes goes there, and the rest to Files. */
    function sheetWays(files) {
        const visual = files.filter(isForPhotos);
        const others = files.filter((file) => !isForPhotos(file));
        const ways = [];
        const add = (name, kind, some, named) => {
            if (canShare(some)) ways.push({ key: kind, name, act: () => saveBySheet(kind, `“${named}”`, { files: some }, wentWell(things(some))) });
            else if (some.length === 1)
                ways.push({ key: kind, name: 'Save to Files', label: `Save to Files: ${some[0].name}`, act: () => download(some) }); // several downloads at once get lost
            else ways.push({ key: kind, name, isTooMuch: true });
        };
        if (visual.length > 0) add('Save to Photos', 'photos', visual, namedInSheet(visual));
        if (others.length > 0) add('Save to Files', 'files', others, 'Save to Files');
        return ways;
    }

    /** What can be done with some picks, best first. `act` has to run straight from a tap, and returns what to say afterwards, or null. */
    function ways(picks) {
        const files = filesOf(picks) ?? [];
        const text = picks
            .map((pick) => pick.text)
            .filter(Boolean)
            .join('\n\n');
        const onlyText = picks.every((pick) => pick.files.length === 0);
        const all = [];
        if (files.length > 0) all.push(...(isApple() ? sheetWays(files) : [{ name: 'Download', act: () => download(files) }]));
        if (text) all.push({ name: onlyText ? 'Copy' : 'Copy text', act: () => copyText(text) });
        if (files.length === 1 && !text && isPicture(files[0]) && 'ClipboardItem' in window) all.push({ name: 'Copy', act: () => copyPicture(files[0]) });
        if (text && onlyText && isPhone() && navigator.share) {
            all.push({ name: 'Save to Notes', act: () => saveBySheet('notes', isApple() ? '“Notes”' : 'your notes app', { text }, wentWell('The text')) });
        }
        if (!isApple() && canShare(files)) {
            all.push({
                name: 'Share',
                act: async () => ((await share({ files })) ? { text: wentWell(things(files)), isDone: true } : { text: 'Nothing was shared.', isDone: false }),
            });
        }
        return all;
    }

    const countGone = ({ id, files }) => files.filter(({ number }) => held.get(id)?.get(number) === 'gone').length;

    return {
        ways,
        /** One file as the browser takes it, or null if it isn't there. */
        fileOf: (item, number) => filesOf([{ ...item, files: item.files.filter((file) => file.number === number) }])?.[0] ?? null,
        /** How many files of a thing, or of what's picked of it, aren't here any more. */
        countGone,
        keepOnly(ids) {
            for (const id of held.keys()) if (!ids.has(id)) held.delete(id);
        },
    };
}
