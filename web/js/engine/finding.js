// Finding things among what was received: by words, by tag, by where they came from and by what they are.

import { findLinks } from './links.js';
import { isPicture, isVideo } from './summary.js';
import { nameKey } from './tag-list.js';

/** Text as it's compared: without capitals and accents. */
const plain = (text) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

const KINDS = {
    text: ({ text }) => findLinks(text).some((part) => !part.link && part.text.trim() !== ''),
    link: ({ text }) => findLinks(text).some((part) => part.link),
    photo: ({ files }) => files.some(isPicture),
    video: ({ files }) => files.some(isVideo),
    file: ({ files }) => files.some((f) => !isPicture(f) && !isVideo(f)),
};

/** By record, which is a new one after every change: its words as they're compared, and its kinds. */
const known = new WeakMap();

function about(item) {
    if (!known.has(item)) {
        known.set(item, {
            words: plain([item.text, ...item.files.map((f) => f.name)].join('\n')),
            kinds: new Set(Object.keys(KINDS).filter((kind) => KINDS[kind](item))),
        });
    }
    return known.get(item);
}

/** Tells tags apart, also those that have only a name. */
export const tagKey = ({ id, name }) => id ?? nameKey(name);

export const isEmptyQuery = ({ words, tag, sender, kind }) => !words.trim() && !tag && !sender && !kind;

/**
 * The things that fit a query: {words, tag, sender, kind}, of which each may be ''. Every word has to be in
 * the message, a file's name, a tag's or the sender's. `tagsOf` and `senderOf` tell a thing's tags and its
 * sender's name.
 */
export function find(items, { words, tag, sender, kind }, { tagsOf, senderOf }) {
    const wanted = plain(words).split(/\s+/).filter(Boolean);
    const names = new Map(); // the same few again and again
    const plainName = (name) => {
        if (!names.has(name)) names.set(name, plain(name));
        return names.get(name);
    };
    return items.filter((item) => {
        if (sender && item.sender !== sender) return false;
        if (kind && !about(item).kinds.has(kind)) return false;
        const tags = tag || wanted.length > 0 ? tagsOf(item) : [];
        if (tag && !tags.some((t) => tagKey(t) === tag)) return false;
        return wanted.every((word) => about(item).words.includes(word) || plainName(senderOf(item)).includes(word)
            || tags.some(({ name }) => plainName(name).includes(word)));
    });
}
