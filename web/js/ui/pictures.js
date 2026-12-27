// Small pictures of received photos and videos, made on this device.

import { fileOf } from '../engine/files.js';
import { Slots } from '../engine/slots.js';
import { isVideo, safeType } from '../engine/summary.js';

/** Bigger ones take too much memory just to be shown small. */
const LARGEST_FILE = 40e6;
const LARGEST_PICTURE = 110e6; // pixels
const LARGEST_COPY = 24e6; // pixels, which is a phone's usual photo
const SIDE = 360;
/** Videos often begin with a black frame. */
const FRAME_AT = 0.5; // seconds
/** Some browsers never say that they can't play a video. */
const VIDEO_PATIENCE = 8_000;

async function loadPicture(url) {
    const image = new Image();
    image.src = url;
    await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(new Error("The browser can't show this picture."));
    });
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, release: () => {} };
}

/** One of a video's first frames. Only what that takes is read, however long the video is. */
async function loadFrame(url) {
    const video = document.createElement('video');
    const release = () => {
        video.removeAttribute('src');
        video.load();
    };
    try {
        await new Promise((resolve, reject) => {
            const patience = setTimeout(() => reject(new Error('The video took too long.')), VIDEO_PATIENCE);
            const done = (act) => () => {
                clearTimeout(patience);
                act();
            };
            video.onerror = done(() => reject(new Error("The browser can't show this video.")));
            video.onloadeddata = () => {
                video.currentTime = Math.min(FRAME_AT, (video.duration || 0) / 2);
            };
            video.onseeked = done(resolve);
            Object.assign(video, { muted: true, playsInline: true, preload: 'auto', src: url });
            video.load();
        });
    } catch (err) {
        release();
        throw err;
    }
    return { source: video, width: video.videoWidth, height: video.videoHeight, release };
}

/** Draws a picture, or a frame of a video, so that it fits, and returns the canvas. */
async function draw(file, fit, load = loadPicture) {
    const url = URL.createObjectURL(file);
    let loaded;
    try {
        loaded = await load(url);
        const { source, width, height } = loaded;
        if (!width || width * height > LARGEST_PICTURE) throw new Error('This picture is too large.');
        const scale = Math.min(1, fit(width, height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const context = canvas.getContext('2d');
        context.fillStyle = '#FFFFFF';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        return canvas;
    } finally {
        loaded?.release();
        URL.revokeObjectURL(url);
    }
}

const toBlob = (canvas, type, quality) =>
    new Promise((resolve, reject) => {
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The picture couldn't be made."))), type, quality);
    });

/** A received picture as PNG, the only kind every clipboard takes. */
export const toPNG = async (file) => toBlob(await draw(file, (width, height) => Math.sqrt(LARGEST_COPY / (width * height))), 'image/png');

export function createPictures({ inbox }) {
    const made = new Map(); // by transfer, the addresses of its small pictures
    // A video can take long, which mustn't hold up the photos.
    const pictureSlot = new Slots(1);
    const videoSlot = new Slots(1);

    async function make({ id }, file) {
        const name = `${file.number}.small`;
        try {
            const kept = await fileOf(id, name);
            if (kept.size > 0) return URL.createObjectURL(new Blob([kept], { type: 'image/jpeg' }));
        } catch {
            /* it wasn't made yet */
        }
        const ofVideo = isVideo(file);
        if (!ofVideo && file.size > LARGEST_FILE) return null;
        const give = await (ofVideo ? videoSlot : pictureSlot).take();
        try {
            const full = new Blob([await fileOf(id, file.number)], { type: safeType(file) });
            const small = await toBlob(
                await draw(full, (width, height) => SIDE / Math.min(width, height), ofVideo ? loadFrame : loadPicture),
                'image/jpeg',
                0.8,
            );
            inbox.keepBeside(id, name, new Uint8Array(await small.arrayBuffer())).catch(() => {}); // it's made again next time
            return URL.createObjectURL(small);
        } catch {
            return null;
        } finally {
            give();
        }
    }

    return {
        /** The address of a file's small picture, or null if there can't be one. */
        small(item, file) {
            if (!made.has(item.id)) made.set(item.id, new Map());
            const own = made.get(item.id);
            if (!own.has(file.number)) own.set(file.number, make(item, file));
            return own.get(file.number);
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
