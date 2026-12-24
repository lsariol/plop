// The account's list of tags as this device knows it: what the server said last, with the changes made here
// that it hasn't answered yet laid over it. Nothing here asks the server or stores anything.

import { wellFormed } from './bytes.js';
import { MAX_TAG_LENGTH } from './content.js';
import { plainText } from './names.js';

export const COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
/** The most an account can have. */
export const MOST_TAGS = 500;
const MOST_CHANGES = 100; // in one request
const MOST_PINNED = 6;
const QUICK = 3;
const MOST_SUGGESTED = 5;
/** After this long, having used a tag counts half as much. */
const HALF_LIFE = 14 * 24 * 3600_000;

/** What Unicode counts as white space, which isn't quite what \s stands for. */
const SPACES = /[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g;

/** A tag's name as the server keeps it, or '' if nothing is left of it. */
export function cleanName(name) {
    const plain = plainText(wellFormed(name).replace(SPACES, ' ')).normalize('NFC').replace(/ +/g, ' ').trim();
    return [...plain].slice(0, MAX_TAG_LENGTH).join('').trimEnd();
}

/** What two names have in common when they're the same tag. */
export const nameKey = (name) => name.toLowerCase();

const byName = (a, b) => a.name.localeCompare(b.name);

/**
 * What's kept of an account's tags. `revision` is the server's, or null before it was asked. `unlisted` are
 * names that things here have, but that got no place in the list.
 */
export const emptyList = (account) => ({ account, revision: null, live: {}, merged: {}, changes: [], refused: [], uses: {}, unlisted: {} });

// ─── What it comes to ─────────────────────────────────────────────────────

/** The tags as they'll be once the server has carried out what's still to be sent. */
export class TagView {
    #live;
    #merged;
    #uses;
    #unlisted;

    constructor({ live, merged, changes, uses, unlisted, revision }) {
        /** Whether the server's list was here at least once. */
        this.isKnown = revision !== null;
        this.#unlisted = new Map(Object.entries(unlisted).map(([id, { name }]) => [id, { id, name, color: null, pinned: false }]));
        this.#live = new Map(Object.entries(live).map(([id, tag]) => [id, { id, ...tag }]));
        this.#merged = new Map(Object.entries(merged));
        const existing = new Map(); // by the ID of a tag made here, the tag that had its name already
        for (const change of changes) {
            const id = existing.get(change.id) ?? change.id;
            const into = existing.get(change.into) ?? change.into;
            const same = this.#carryOut({ ...change, id, into });
            if (same) existing.set(id, same);
        }
        this.list = [...this.#live.values()].sort(byName);
        this.#uses = new Map();
        for (const [id, { score, at }] of Object.entries(uses)) {
            const tag = this.current(id);
            if (tag) this.#uses.set(tag.id, (this.#uses.get(tag.id) ?? 0) + score * decay(at));
        }
    }

    /** Does what the server will do. Returns the ID of the tag that's used instead of a new one, if any. */
    #carryOut({ op, id, into, name, color, pinned }) {
        const tag = this.#live.get(id);
        const same = name === undefined ? null : this.find(name);
        if (op === 'create') {
            if (tag || this.#merged.has(id)) return null;
            if (!same) this.#live.set(id, { id, name, color: color ?? null, pinned: pinned ?? false });
            else this.#merged.set(id, same.id);
            return same?.id;
        }
        if (!tag) return null;
        if (op === 'change' && (!same || same.id === id)) {
            this.#live.set(id, { id, name: name ?? tag.name, color: color === undefined ? tag.color : color, pinned: pinned ?? tag.pinned });
        }
        const target = op === 'merge' ? this.current(into) : null;
        if (op === 'delete' || (target && target.id !== id)) this.#live.delete(id);
        if (target && target.id !== id) this.#merged.set(id, target.id);
        return null;
    }

    get size() {
        return this.#live.size;
    }

    /** The tag an ID stands for now, also if that one was merged, or null if it's gone. */
    current(id) {
        const seen = new Set();
        while (!this.#live.has(id) && this.#merged.has(id) && !seen.has(id)) {
            seen.add(id);
            id = this.#merged.get(id);
        }
        return this.#live.get(id) ?? this.#unlisted.get(id) ?? null;
    }

    /** The tags some IDs stand for now, each once. */
    all(ids) {
        return [...new Set(ids.map((id) => this.current(id)).filter(Boolean))];
    }

    /** The tags of something received or sent, each once. Before the list is known, some have only a name. */
    of({ tags, tagIds }) {
        const found = tagIds?.map((id) => this.current(id));
        if (found && (this.isKnown || !found.includes(null))) return [...new Set(found.filter(Boolean))];
        const names = new Map();
        for (const name of tags) if (!names.has(nameKey(cleanName(name)))) names.set(nameKey(cleanName(name)), name);
        return [...names.values()].map((name) => ({ id: null, name, color: null }));
    }

    find(name) {
        return withName(this.#live, name);
    }

    /** A name that has no place in the list. */
    findUnlisted(name) {
        return withName(this.#unlisted, name);
    }

    #useOf(tag) {
        return this.#uses.get(tag.id) ?? 0;
    }

    /** The few shown ready to tap: the pinned ones, and then the most used until there are three. */
    get quick() {
        const pinned = this.list.filter((tag) => tag.pinned).slice(0, MOST_PINNED);
        const others = this.list.filter((tag) => !tag.pinned).sort((a, b) => this.#useOf(b) - this.#useOf(a));
        return [...pinned, ...others.slice(0, Math.max(0, QUICK - pinned.length))];
    }

    /** What the person may mean by the start of a name: those that begin with it, then those that hold it, the most used first. */
    suggest(typed) {
        const key = nameKey(typed);
        const place = (tag) => nameKey(tag.name).indexOf(key);
        return this.list.filter((tag) => place(tag) >= 0)
            .sort((a, b) => (place(a) > 0) - (place(b) > 0) || this.#useOf(b) - this.#useOf(a)).slice(0, MOST_SUGGESTED);
    }
}

function withName(tags, name) {
    const key = nameKey(name);
    for (const tag of tags.values()) if (nameKey(tag.name) === key) return tag;
    return null;
}

const decay = (at, now = Date.now()) => 2 ** ((at - now) / HALF_LIFE);

/** Notes that tags were used at some time. */
export function addUses(state, ids, at = Date.now()) {
    for (const id of ids) {
        const { score = 0, at: last = at } = state.uses[id] ?? {};
        const latest = Math.max(at, last);
        state.uses[id] = { score: score * decay(last, latest) + decay(at, latest), at: latest };
    }
}

/** Whether the list can take one more. The server may have refused one though there seemed to be room. */
export const hasRoom = (state, view = new TagView(state)) => view.size < Math.min(MOST_TAGS, state.most ?? MOST_TAGS);

/**
 * What things here keep of their tags when this list is erased: the names as shown, and the IDs if the
 * server knows them all by those names. Else the names are all they'll be found by.
 */
export function withoutList(state) {
    const view = new TagView(state);
    return ({ tags, tagIds }) => {
        if (!tagIds || (!view.isKnown && !tagIds.some((id) => view.current(id)))) return { tags, tagIds };
        const shown = view.of({ tags, tagIds });
        const isAnswered = shown.every(({ id, name }) => state.live[id]?.name === name);
        return { tags: shown.map(({ name }) => name), tagIds: isAnswered ? shown.map(({ id }) => id) : undefined };
    };
}

// ─── The server's answers ─────────────────────────────────────────────────

/**
 * The changes for the next request. It ends before one about a tag that's only made in it: if that name is
 * taken, the server answers with another tag, and then the change is meant for that one.
 */
export function nextChanges(changes) {
    const made = new Set();
    const isEarly = ({ op, id, into }) => made.has(into) || (op !== 'create' && made.has(id));
    const next = [];
    for (const change of changes) {
        if (next.length === MOST_CHANGES || isEarly(change)) break;
        if (change.op === 'create') made.add(change.id);
        next.push(change);
    }
    return next;
}

function take(state, { id, name, color, pinned, state: is, merged_into: into }) {
    delete state.live[id];
    if (is !== 'merged') delete state.merged[id];
    if (is === 'live') state.live[id] = { name: plainText(name), color: COLORS.includes(color) ? color : null, pinned };
    else if (is === 'merged') state.merged[id] = into;
}

/** Takes over how the server answered the changes it was sent. */
export function takeResults(state, sent, results) {
    const keys = new Set(sent.map(({ key }) => key));
    state.changes = state.changes.filter(({ key }) => !keys.has(key));
    sent.forEach((change, i) => {
        const { tag, error } = results[i];
        if (tag) take(state, tag);
        if (error) return refuse(state, change, error.code, tag);
        if (change.op !== 'create') return;
        if (tag.id === change.id) return delete state.most;
        state.merged[change.id] = tag.id;
        for (const later of state.changes) {
            if (later.id === change.id) later.id = tag.id;
            if (later.into === change.id) later.into = tag.id;
        }
    });
}

function refuse(state, { key, op, id, name }, code, other) {
    const isFull = op === 'create' && code === 'quota_full';
    if (op === 'create') state.unlisted[id] = { name, isFinal: !isFull }; // what has it keeps the name
    if (isFull) state.most = Object.keys(state.live).length;
    if (op === 'change' && code === 'conflict') state.refused.push({ key, why: 'taken', id, name, other: other?.id });
    else if (isFull) state.refused.push({ key, why: 'full', name });
    else if (op === 'merge') state.refused.push({ key, why: 'unmerged', id, name: state.live[id]?.name ?? '' });
    else console.warn('tags: the server refused a change', op, code);
}

/** After a server was set back to a backup: what it lacks is made again under the same IDs, before what's waiting. */
function handInAgain(state, tags) {
    const has = new Set(tags.map(({ id }) => id));
    const lost = Object.entries(state.live).filter(([id]) => !has.has(id));
    state.changes.unshift(...lost.map(([id, tag]) => ({ key: `again ${id}`, op: 'create', id, ...tag })));
}

/** Takes over the server's list, or what changed in it. */
export function takeList(state, { revision, complete, tags }) {
    if (complete && revision < state.revision) handInAgain(state, tags);
    if (complete) state.live = {};
    for (const tag of tags) take(state, tag);
    state.revision = revision;
}
