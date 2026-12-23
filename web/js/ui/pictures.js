// Small pictures of received photos, made on this device.

import { fileOf } from '../engine/files.js';
import { Slots } from '../engine/slots.js';
import { safeType } from '../engine/summary.js';

/** Bigger ones take too much memory just to be shown small. */
const LARGEST_FILE = 40e6;
const LARGEST_PICTURE = 110e6; // pixels
const LARGEST_COPY = 24e6; // pixels, which is a phone's usual photo
const SIDE = 360;

/** Draws a picture so that it fits, and returns the canvas. */
async function draw(file, fit) {
    const url = URL.createObjectURL(file);
    try {
        const image = new Image();
        image.src = url;
        await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = () => reject(new Error("The browser can't show this picture."));
        });
        const { naturalWidth: width, naturalHeight: height } = image;
        if (!width || width * height > LARGEST_PICTURE) throw new Error('This picture is too large.');
        const scale = Math.min(1, fit(width, height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const context = canvas.getContext('2d');
        context.fillStyle = '#FFFFFF';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return canvas;
    } finally {
        URL.revokeObjectURL(url);
    }
}

const toBlob = (canvas, type, quality) => new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The picture couldn't be made."))), type, quality);
});

/** A received picture as PNG, the only kind every clipboard takes. */
export const toPNG = async (file) =>
    toBlob(await draw(file, (width, height) => Math.sqrt(LARGEST_COPY / (width * height))), 'image/png');

export function createPictures({ inbox }) {
    const made = new Map(); // by transfer, the addresses of its small pictures
    const oneAtATime = new Slots(1);

    async function make(item, index) {
        const name = `${index}.small`;
        try {
            const kept = await fileOf(item.id, name);
            if (kept.size > 0) return URL.createObjectURL(new Blob([kept], { type: 'image/jpeg' }));
        } catch { /* it wasn't made yet */ }
        const file = item.files[index];
        if (file.size > LARGEST_FILE) return null;
        await oneAtATime.take();
        try {
            const full = new Blob([await fileOf(item.id, index)], { type: safeType(file) });
            const small = await toBlob(await draw(full, (width, height) => SIDE / Math.min(width, height)), 'image/jpeg', 0.8);
            inbox.keepBeside(item.id, name, new Uint8Array(await small.arrayBuffer())).catch(() => {}); // it's made again next time
            return URL.createObjectURL(small);
        } catch {
            return null;
        } finally {
            oneAtATime.give();
        }
    }

    return {
        /** The address of a file's small picture, or null if there can't be one. */
        small(item, index) {
            if (!made.has(item.id)) made.set(item.id, new Map());
            const own = made.get(item.id);
            if (!own.has(index)) own.set(index, make(item, index));
            return own.get(index);
        },
        /** Lets go of the pictures of everything that isn't shown any more. */
        keepOnly(ids) {
            for (const [id, own] of made) {
                if (ids.has(id)) continue;
                made.delete(id);
                for (const making of own.values()) making.then((url) => url && URL.revokeObjectURL(url));
            }
        },
    };
}
