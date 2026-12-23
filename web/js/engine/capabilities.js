// What this app can do on this device, for the devices that send to it.

import { canKeepFiles } from './files.js';
import { isPhone } from './platform.js';

/**
 * Receiving takes little memory however large a file is, but passing one on doesn't: Safari reads all of
 * a shared file into memory first, and an iPhone ends an app that takes too much.
 */
const LARGEST_ON_PHONE = 500e6;
const LARGEST_ON_COMPUTER = 4e9;

async function look() {
    const receive = await canKeepFiles();
    return {
        protocol: 1, codecs: ['stored', 'gzip'], direct: false, receive,
        max_file_bytes: receive ? (isPhone() ? LARGEST_ON_PHONE : LARGEST_ON_COMPUTER) : null,
    };
}

let looked;
/** What this app can do here. A browser that can't receive is tried again the next time, since that may pass. */
export async function capabilities() {
    const found = await (looked ??= look());
    if (!found.receive) looked = undefined;
    return found;
}

/** Whether two lists of capabilities say the same, in whatever order. */
export function sameCapabilities(a, b) {
    const text = (c) => JSON.stringify(Object.keys(c ?? {}).sort().map((key) => [key, c[key]]));
    return text(a) === text(b);
}
