// Web addresses in a received message.

/** Leaves out what would end a sentence, and characters that could make an address read differently. */
const ADDRESS = /https?:\/\/[^\s<>"\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/gi;
const TRAILING = new Set('.,;:!?\'’"”»*_');
const PAIRS = { ')': '(', ']': '[', '}': '{' };

/** Leaves off what ends the sentence rather than the address, such as a bracket that was opened before it. */
function trim(address) {
    const counts = {};
    for (const c of address) counts[c] = (counts[c] ?? 0) + 1;
    let end = address.length;
    for (; end > 0; end--) {
        const last = address[end - 1];
        if (last in PAIRS && counts[last] > (counts[PAIRS[last]] ?? 0)) counts[last]--;
        else if (!TRAILING.has(last)) break;
    }
    return address.slice(0, end);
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
