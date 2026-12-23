// Handing what was received to other apps: sharing, saving and copying.

import { fileOf } from '../engine/files.js';
import { isApple } from '../engine/platform.js';
import { isPicture, safeType } from '../engine/summary.js';
import { toPNG } from './pictures.js';

/** Safari reads everything it shares into memory. Chrome refuses more than this. */
const MOST_SHARED = isApple() || !('userAgentData' in navigator) ? { bytes: 500e6, files: 100 } : { bytes: 50 * 1024 * 1024, files: 10 };
/** A browser may still be reading a file long after the tap that saved it. */
const RELEASE_AFTER = 10 * 60_000;
/** Browsers drop downloads that start at the same moment. */
const BETWEEN_SAVES = 400;

export function createHanding({ onReady }) {
    const held = new Map(); // by transfer, its files as the browser takes them, or null while they're looked up

    async function hold(item) {
        held.set(item.id, null);
        const files = await Promise.all(item.files.map(async (f, i) => {
            try {
                return new File([await fileOf(item.id, i)], f.name, { type: safeType(f) });
            } catch {
                return 'gone';
            }
        }));
        held.set(item.id, files);
        onReady();
    }

    /** The files of some items. They're looked up ahead, since sharing only works straight from a tap. */
    function filesOf(items) {
        let all = [];
        for (const item of items) {
            if (!held.has(item.id)) hold(item);
            all = held.get(item.id) && all ? all.concat(held.get(item.id)) : null;
        }
        return all;
    }

    const usable = (files) => Boolean(files) && files.length > 0 && !files.includes('gone');

    function canShare(files) {
        if (!navigator.canShare || !usable(files) || files.length > MOST_SHARED.files) return false;
        return files.reduce((sum, f) => sum + f.size, 0) <= MOST_SHARED.bytes && navigator.canShare({ files });
    }

    async function share(data) {
        try {
            await navigator.share(data);
        } catch (err) {
            if (err.name !== 'AbortError') throw new Error("That couldn't be shared. Try Save.", { cause: err });
        }
    }

    async function save(files) {
        for (const [i, file] of files.entries()) {
            if (i > 0) await new Promise((resolve) => { setTimeout(resolve, BETWEEN_SAVES); });
            const link = document.createElement('a');
            link.href = URL.createObjectURL(file);
            link.download = file.name;
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), RELEASE_AFTER);
        }
    }

    return {
        filesOf,
        canShare,
        canShareText: () => Boolean(navigator.share),
        /** An iPhone's app saves one file at a time; several go through its share sheet. */
        canSave: (files) => usable(files) && (files.length === 1 || !isApple()),
        canCopyPicture: (file) => isPicture(file) && 'ClipboardItem' in window,
        isGone: (item) => Boolean(held.get(item.id)?.includes('gone')),
        share,
        save,
        copyText: (text) => navigator.clipboard.writeText(text),
        /** Safari takes a picture that's still being made only this way, straight from the tap. */
        copyPicture: (file) => navigator.clipboard.write([new ClipboardItem({ 'image/png': toPNG(file) })]),
        keepOnly(ids) {
            for (const id of held.keys()) if (!ids.has(id)) held.delete(id);
        },
    };
}
