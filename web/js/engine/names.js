// Names for received files. A sender's are only suggestions: they never choose a folder, nor make a file look like another kind.

import { utf8 } from './bytes.js';

/** Fits every system's limit, with room for " (n)". */
const MAX_BYTES = 200;
/** An "extension" longer than this is just part of the name. */
const MAX_EXTENSION_BYTES = 20;

/** Characters that hide or reorder text, such as the one that shows "exe.jpg" for a program. */
const MISLEADING = '\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200e\\u200f\\u2028-\\u202e\\u2066-\\u2069';
const FORBIDDEN = new RegExp(`[${MISLEADING}<>:"/\\\\|?*]`, 'g');
/** What Windows takes for a device, with or without an extension. */
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9¹²³])\s*(\.|$)/i;

const length = (text) => utf8(text).length;

/** Text from another device, without what would hide or reorder parts of the line it's shown in. */
export const plainText = (text) => text.replace(new RegExp(`[${MISLEADING}]`, 'g'), '');

function splitExtension(name) {
    const dot = name.lastIndexOf('.');
    return dot > 0 && length(name.slice(dot)) <= MAX_EXTENSION_BYTES ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

function shorten(name) {
    if (length(name) <= MAX_BYTES) return name;
    const [stem, extension] = splitExtension(name);
    let room = MAX_BYTES - length(extension);
    let kept = '';
    for (const character of stem) {
        room -= length(character);
        if (room < 0) break;
        kept += character;
    }
    return kept.replace(/[. ]+$/, '') + extension;
}

/** Turns a received name into a plain file name. */
export function safeName(name) {
    const last = name.split(/[/\\]/).findLast((part) => part !== '') ?? '';
    const short = shorten(
        last
            .replace(FORBIDDEN, '_')
            .replace(/[. ]+$/, '')
            .replace(/^ +/, ''),
    );
    if (short === '') return 'file';
    return RESERVED.test(short) ? `_${short}` : short;
}

/** Safe names for a transfer's files, with a number where two would be the same. */
export function safeNames(names) {
    const taken = new Set();
    return names.map((name) => {
        const safe = safeName(name);
        const [stem, extension] = splitExtension(safe);
        let candidate = safe;
        for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${extension}`;
        taken.add(candidate.toLowerCase());
        return candidate;
    });
}
