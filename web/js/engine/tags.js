// The account's tags, which can also change without a connection. Things keep their tags' IDs (`tagIds`) and, for when there's no list, names (`tags`).

import * as database from './database.js';
import { ApiError } from './api.js';
import { b64, randomBytes } from './bytes.js';
import { MAX_TAGS } from './content.js';
import { MOST_TAGS, TagView, addUses, cleanName, emptyList, hasRoom, nameKey, nextChanges, takeList, takeResults } from './tag-list.js';

const KEPT = 'tags';
/** Of several tabs, the one that holds this exchanges changes with the server. */
const LOCK = 'plop-tags';
const CHANNEL = 'plop-tags';
const TRY_AGAIN = 30_000;
/** A server asks for less than this. A longer wait means that the clock was changed. */
const LONGEST_WAIT = 3600_000;

const inTurn = (act) => (navigator.locks ? navigator.locks.request(LOCK, act) : act());
const newId = () => b64(randomBytes(16));
const isSame = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Dispatches "change" when the list, or what's to be told about it, may have changed. */
export class Tags extends EventTarget {
    #state = null; // what's stored, or null while there's no account
    #view = new TagView(emptyList(null));
    #due = false; // whether the server may know something new
    #syncing = null;
    #again = false;
    #later; // a timer
    #tidying = null;
    #tidyAgain = false;
    #tidyLater = null; // a timer, after it didn't work
    #others = 'BroadcastChannel' in globalThis ? new BroadcastChannel(CHANNEL) : null;

    constructor({ account, inbox, outbox }) {
        super();
        Object.assign(this, { account, inbox, outbox });
        account.addEventListener('connected', () => {
            this.#due = true;
        });
        account.addEventListener('change', () => this.#onAccount());
        account.addEventListener('forgotten', () => this.#take(null));
        account.addEventListener('tags', ({ detail: { revision } }) => {
            if (revision <= this.#state?.revision) return;
            this.#due = true;
            this.sync();
        });
        [inbox, outbox].forEach((part) => part.addEventListener('change', () => this.#tidy()));
        // The tab that changed something may be gone before it could tell the server.
        this.#others?.addEventListener('message', () => this.#load().then(() => this.#state?.changes.length > 0 && this.sync()));
    }

    // ─── The list ─────────────────────────────────────────────────────────

    /** Every tag, by name. */
    get list() {
        return this.#view.list;
    }

    /** Those shown ready to tap where something is sent. */
    get quick() {
        return this.#view.quick;
    }

    /** Changes the server refused, for the person to know. */
    get refused() {
        return this.#state?.refused ?? [];
    }

    /** Whether the server's list was here at least once. */
    get isKnown() {
        return this.#view.isKnown;
    }

    find(name) {
        return this.#view.find(cleanName(name));
    }

    suggest(typed) {
        return this.#view.suggest(cleanName(typed));
    }

    /** The tag an ID stands for, null if it's gone, or undefined while nobody knows. */
    current(id) {
        return this.#view.current(id) ?? (this.isKnown ? null : undefined);
    }

    /** The tags of something received or sent. Those that aren't in the list, as far as it's known, have only a name. */
    of(record) {
        return this.#view.of(record);
    }

    /** Their names as they are now: as many as can be sent on with a thing. */
    namesOf(record) {
        return this.of(record)
            .slice(0, MAX_TAGS)
            .map(({ name }) => name);
    }

    // ─── Changing it ──────────────────────────────────────────────────────

    /** Makes a tag. Fails with "taken" and the tag in the way if there's one with that name. */
    make(name, { color = null, pinned = false } = {}) {
        return this.#edit((state, view) => this.#make(state, view, checked(name), { color, pinned }));
    }

    #make(state, view, name, more = {}) {
        checkFree(view, name);
        if (view.size >= MOST_TAGS) throw tooMany();
        const id = newId();
        state.changes.push({ key: newId(), op: 'create', id, name, ...more });
        return id;
    }

    /** Changes a tag's name, color or whether it's pinned. */
    change(id, { name, ...more }) {
        return this.#edit((state, view) => {
            if (name !== undefined) checkFree(view, checked(name), id);
            const now = { ...more, ...(name === undefined ? {} : { name: checked(name) }) };
            const tag = view.current(id);
            const news = Object.entries(now).filter(([key, value]) => tag && tag[key] !== value);
            if (news.length > 0) state.changes.push({ key: newId(), op: 'change', id: tag.id, ...Object.fromEntries(news) });
        });
    }

    /** Gives everything that has a tag another one instead. */
    merge(id, into) {
        return this.#edit((state) => {
            state.changes.push({ key: newId(), op: 'merge', id, into });
        });
    }

    delete(id) {
        return this.#edit((state) => {
            state.changes.push({ key: newId(), op: 'delete', id });
        });
    }

    dismiss(refusal) {
        return this.#edit((state) => {
            state.refused = state.refused.filter(({ key }) => key !== refusal.key);
        });
    }

    /** The IDs of the tags with these names. Those that don't exist yet are made. Without room for more, a name is only noted. */
    async #idsOf(names) {
        const ids = await this.#edit((state) =>
            names
                .map(cleanName)
                .filter(Boolean)
                .map((name) => {
                    const view = new TagView(state);
                    const same = view.find(name) ?? view.findUnlisted(name);
                    if (same) return [nameKey(name), same.id];
                    if (hasRoom(state, view)) return [nameKey(name), this.#make(state, view, name)];
                    const id = newId();
                    state.unlisted[id] = { name };
                    return [nameKey(name), id];
                }),
        );
        return new Map(ids);
    }

    // ─── What has them ────────────────────────────────────────────────────

    /** Notes the tags of a send that was just made, and that they were used. */
    async use(send) {
        const { tags } = send.record;
        if (tags.length === 0) return;
        const ids = [...(await this.#idsOf(tags)).values()];
        await this.outbox.setTags(send, ids);
        await this.#write((state) => addUses(state, ids));
    }

    /** Puts tags on something in the Inbox, by their names, and takes others off it. */
    async put(item, { add, remove }) {
        if (add.length + remove.length === 0) return;
        const isNew = (name) => !this.find(name) && !this.#view.findUnlisted(cleanName(name));
        if (add.some(isNew) && !hasRoom(this.#state, this.#view)) throw tooMany();
        const named = await this.#idsOf([...(item.tagIds ? [] : item.tags), ...add]);
        const idOf = (name) => named.get(nameKey(cleanName(name)));
        const added = add.map(idOf).filter(Boolean);
        // One this tab doesn't know yet was put there by another a moment ago, and stays.
        const now = (id) => this.#view.current(id)?.id ?? id;
        const off = new Set(remove.map((tag) => now(tag.id ?? idOf(tag.name))));
        await this.inbox.changeSaved([item.id], (r) => {
            // They're only compared by what they are now: a merge that's waiting may still be refused.
            const had = (r.tagIds ?? r.tags.map(idOf).filter(Boolean)).filter((id) => !off.has(now(id)));
            const isHere = new Set(had.map(now));
            return this.#withTags(r, [...new Set([...had, ...added.filter((id) => !isHere.has(now(id)))])]);
        });
        await this.#write((state) => addUses(state, added));
    }

    #withTags(record, tagIds) {
        const tagged = { ...record, tagIds };
        return { ...tagged, tags: this.namesOf(tagged) };
    }

    /** Gives things that only have names the tags of those names, and keeps the names beside the IDs right. Calls made meanwhile share one more look. */
    #tidy() {
        this.#tidyAgain = true;
        if (this.#tidyLater) return;
        this.#tidying ??= this.#tidyUntilDone()
            .catch((err) => {
                if (err.code !== 'signed_out') console.warn('Tags could not be looked after', err);
                this.#tidyLater = setTimeout(() => {
                    this.#tidyLater = null;
                    this.#tidy();
                }, TRY_AGAIN);
            })
            .finally(() => {
                this.#tidying = null;
                if (this.#tidyAgain) this.#tidy();
            });
    }

    async #tidyUntilDone() {
        while (this.#tidyAgain) {
            this.#tidyAgain = false;
            if (!this.isKnown || this.account.phase !== 'ready') return;
            await this.#adopt();
            await this.#listLate();
            const isBehind = (r) => r.tagIds && !isSame(this.namesOf(r), r.tags);
            const behind = this.inbox.saved.filter(isBehind).map(({ id }) => id);
            if (behind.length > 0) await this.inbox.changeSaved(behind, (r) => (isBehind(r) ? this.#withTags(r, r.tagIds) : undefined));
        }
    }

    async #adopt() {
        const isNew = ({ tags, tagIds }) => tags.length > 0 && !tagIds;
        const items = this.inbox.saved.filter(isNew);
        const sends = this.outbox.sends.filter(({ state, record }) => state !== 'sending' && isNew(record)); // `use` does those just made
        if (items.length + sends.length === 0) return;
        const named = await this.#idsOf([...new Set([...items, ...sends.map(({ record }) => record)].flatMap(({ tags }) => tags))]);
        const idsOf = ({ tags }) => [...new Set(tags.map((name) => named.get(nameKey(cleanName(name)))).filter(Boolean))];
        const adopted = await this.inbox.changeSaved(
            items.map(({ id }) => id),
            (r) => (isNew(r) ? this.#withTags(r, idsOf(r)) : undefined),
        );
        for (const send of sends) await this.outbox.setTags(send, idsOf(send.record));
        if (adopted.length > 0) await this.#write((state) => adopted.forEach(({ tagIds, at }) => addUses(state, tagIds, at)));
    }

    /** Gives names that got no place in the list one, once there is any. */
    async #listLate() {
        const records = [...this.inbox.saved, ...this.outbox.sends.map(({ record }) => record)];
        const inUse = new Set(records.flatMap(({ tagIds }) => tagIds ?? []));
        const canJoin = (state, id, view) => {
            const late = state.unlisted[id];
            return Boolean(late) && !late.isFinal && (view.find(late.name) !== null || hasRoom(state, view));
        };
        const waiting = Object.keys(this.#state?.unlisted ?? {}).filter((id) => inUse.has(id) && canJoin(this.#state, id, this.#view));
        if (waiting.length === 0) return;
        await this.#edit((state) => {
            for (const id of waiting) {
                if (!canJoin(state, id, new TagView(state))) continue;
                state.changes.push({ key: newId(), op: 'create', id, name: state.unlisted[id].name });
                delete state.unlisted[id];
            }
        });
    }

    // ─── Keeping it ───────────────────────────────────────────────────────

    /** Changes what's stored in one step, so no tab undoes what another did. What stays the same is neither written nor told. */
    async #write(change) {
        const { id, phase } = this.account;
        let state = null;
        let isNew = false;
        if (phase === 'ready') {
            await database.changeValueOf(id, KEPT, (kept) => {
                state = kept?.account === id ? kept : emptyList(id);
                const before = JSON.stringify(state);
                change(state);
                isNew = JSON.stringify(state) !== before;
                return isNew ? state : undefined;
            });
        }
        if (!state || this.account.id !== id) throw new ApiError('signed_out', "You're signed out.");
        if (isNew || JSON.stringify(state) !== JSON.stringify(this.#state)) this.#take(state);
        if (isNew) this.#others?.postMessage('changed');
    }

    /** Lets the person change the list, and hands that to the server when it can. */
    async #edit(act) {
        let result;
        await this.#write((state) => {
            result = act(state, new TagView(state));
        });
        this.sync();
        return result;
    }

    async #load() {
        const { id } = this.account;
        const state = await database.get(KEPT);
        if (this.account.id === id) this.#take(id && (state?.account === id ? state : emptyList(id)));
    }

    #take(state) {
        this.#state = state;
        this.#view = new TagView(state ?? emptyList(null));
        this.dispatchEvent(new Event('change'));
        if (state) return this.#tidy();
        clearTimeout(this.#tidyLater);
        this.#tidyLater = null;
    }

    async start() {
        await this.#load();
        this.#onAccount();
    }

    /** Leaves nothing to read here. */
    async clear() {
        await database.remove(KEPT);
        this.#take(null);
        this.#others?.postMessage('changed');
    }

    #onAccount() {
        const { id, phase } = this.account;
        if (phase === 'ready' && this.#state?.account !== id)
            this.#load().then(
                () => this.#onAccount(),
                (err) => console.warn('The tags could not be read', err),
            );
        else if (this.#due) this.sync();
    }

    // ─── The server ───────────────────────────────────────────────────────

    /** Sends what was changed here, and asks for what changed elsewhere. Calls made meanwhile share one more round. */
    sync() {
        this.#again = true;
        this.#syncing ??= this.#syncUntilDone().finally(() => {
            this.#syncing = null;
            if (this.#again) this.sync();
        });
        return this.#syncing;
    }

    async #syncUntilDone() {
        clearTimeout(this.#later);
        while (this.#again) {
            this.#again = false;
            const { phase, features } = this.account;
            if (phase !== 'ready' || !features.includes('tags')) return;
            try {
                await inTurn(() => this.#exchange().catch((err) => this.#failed(err)));
            } catch (err) {
                this.#again = false;
                console.error(err);
            }
        }
    }

    /** Tries again later. When the server says how long to leave it alone, that's noted for every tab before another one's turn. */
    async #failed(err) {
        if (!(err instanceof ApiError)) throw err;
        this.#again = false;
        if (err.temporary) this.#syncIn(Math.max(TRY_AGAIN, err.retryAfter));
        if (err.retryAfter > 0)
            await this.#write((state) => {
                state.notBefore = Date.now() + err.retryAfter;
            });
    }

    #syncIn(ms) {
        clearTimeout(this.#later);
        this.#later = setTimeout(() => this.sync(), ms);
    }

    /** Asks before it sends, to notice a server set back to a backup. Another tab may have changed what's stored, so that's read each time. */
    async #exchange() {
        const { account } = this;
        await this.#load();
        if (account.phase !== 'ready' || !this.#state || (!this.#due && this.#state.changes.length === 0)) return;
        const wait = (this.#state.notBefore ?? 0) - Date.now();
        if (wait > 0 && wait <= LONGEST_WAIT) return this.#syncIn(wait);
        await this.#ask();
        for (let sent; (sent = nextChanges(this.#state?.changes ?? [])).length > 0; ) {
            const { results } = await account.call('POST', '/tags', { changes: sent.map(({ key, ...change }) => change) });
            this.#due = true;
            await this.#write((state) => takeResults(state, sent, results));
        }
        if (this.#due && this.#state) await this.#ask();
    }

    async #ask() {
        const { account } = this;
        const { revision } = this.#state;
        this.#due = false; // unless there's news while it asks
        try {
            const answer = await account.call('GET', `/tags${revision === null ? '' : `?after=${revision}`}`);
            await this.#write((state) => takeList(state, answer));
        } catch (err) {
            this.#due = true;
            throw err;
        }
    }
}

const tooMany = () => new ApiError('too_many_tags', `You have ${MOST_TAGS} tags, which is the most. Delete or merge some first.`);

function checked(name) {
    const clean = cleanName(name);
    if (!clean) throw new ApiError('no_name', 'Enter a name.');
    return clean;
}

function checkFree(view, name, own = null) {
    const same = view.find(name);
    if (same && same.id !== own) throw Object.assign(new ApiError('taken', `There's already a tag called “${same.name}”.`), { tag: same });
}
