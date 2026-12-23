// Web addresses in a received message.

/** Leaves out what would end a sentence, and characters that could make an address read differently. */
const ADDRESS = /https?:\/\/[^\s<>"\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/gi;
const TRAILING = /[.,;:!?'’”»*_]+$/;

function trim(address) {
    for (;;) {
        let next = address.replace(TRAILING, '');
        for (const [open, close] of ['()', '[]', '{}']) {
            if (next.endsWith(close) && next.split(close).length > next.split(open).length) next = next.slice(0, -1);
        }
        if (next === address) return address;
        address = next;
    }
}

/** Cuts a text into parts, of which those with a link are {text, link}. */
export function findLinks(text) {
    const parts = [];
    let at = 0;
    for (const match of text.matchAll(ADDRESS)) {
        const address = trim(match[0]);
        if (!URL.canParse(address) || !['http:', 'https:'].includes(new URL(address).protocol)) continue;
        if (match.index > at) parts.push({ text: text.slice(at, match.index) });
        parts.push({ text: address, link: address });
        at = match.index + address.length;
    }
    if (at < text.length) parts.push({ text: text.slice(at) });
    return parts;
}
