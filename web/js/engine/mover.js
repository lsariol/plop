// Moves received things to a PC: each is deleted here only once the PC's own receipt proves it's there.

import { ApiError } from './api.js';
import { b64, randomBytes } from './bytes.js';
import { bytesToSend } from './content.js';
import { isUnreachable, limitsOf } from './destinations.js';
import { keyOf, pick } from './parts.js';
import { titleOf } from './summary.js';

/** Of several tabs, the one that holds this moves things. */
const LOCK = 'plop-move';
const UPLOADS_AT_ONCE = 2;
/** So many may be on the server, waiting for the PC, and as many may wait for a direct connection. The rest stays here until some have arrived. */
const WAITING_AT_ONCE = 10;
/** The part of the account's room they may take up, so that other sends still fit. */
const SHARE_OF_ROOM = 1 / 2;
const LOOK_EVERY = 20_000;
/** What keeps things from being sent for a while, and passes. */
const HOLDS = { quota_full: 'full', destination_offline: 'offline' };

/** Whether the PC's own receipt proves that it has what was sent. */
const isThere = (send) => send?.state === 'delivered' && !send.record.reason;

/** Dispatches "change" when moving things gets on, stops or has to wait. */
export class Mover extends EventTarget {
    trouble = null; // why the rest isn't sent yet: "full", "offline" or "elsewhere" (another tab moves them)
    finished = null; // the last move that worked out whole: {count, name}
    #release = null; // gives up the lock
    #asking = false; // for the lock
    #looking = null;
    #lookAgain = false;
    #held = null; // what the server said is in the way, until it's asked again

    constructor({ account, inbox, outbox }) {
        super();
        Object.assign(this, { account, inbox, outbox });
        account.addEventListener('forgotten', () => {
            this.finished = null;
        });
        [account, inbox, outbox].forEach((part) => part.addEventListener('change', () => this.#look()));
        setInterval(() => {
            this.#held = null;
            if (!this.#release) return;
            outbox.askAll(); // the event that says something arrived can get lost
            this.#look();
        }, LOOK_EVERY);
    }

    /** What the move of a thing is about: all of it, or only the parts that were picked. Null if it isn't moved. */
    unitOf(item) {
        if (item.move || !item.partMove) return item.move ? item : null;
        return { ...pick(item, item.partMove.parts), move: item.partMove };
    }

    get #units() {
        return this.inbox.saved.map((item) => this.unitOf(item)).filter(Boolean);
    }

    /** What's still to be moved. */
    get moving() {
        return this.#units.filter(({ move }) => !move.failed);
    }

    /** What couldn't be moved, and why is in `move.failed`. */
    get stuck() {
        return this.#units.filter(({ move }) => move.failed);
    }

    /** How the move stands: how many there were, how many of them are gone, and where to. */
    get progress() {
        const left = [...this.moving, ...this.stuck];
        const moves = new Map(left.map(({ move }) => [move.id, move.of]));
        const total = [...moves.values()].reduce((sum, of) => sum + of, 0);
        return { total, done: Math.max(0, total - left.length), names: [...new Set(left.map(({ move }) => move.name))] };
    }

    /** The PCs things can be moved to. */
    get places() {
        return this.account.destinations.filter((d) => d.kind === 'desktop');
    }

    /** The send that's moving a thing. */
    sendOf(unit) {
        const key = keyOf(unit);
        return this.outbox.sends.find(({ record }) => record.item === key && record.move === unit.move?.id);
    }

    /** What the PC turned out to have, though the move was given up here. */
    get #late() {
        return this.stuck.filter((item) => isThere(this.sendOf(item)));
    }

    /** What of a thing that isn't being moved arrived somewhere all the same, because its move was stopped too late: {name, what}. */
    arrivedAt(item) {
        for (const { state, record } of this.outbox.sends) {
            if (!record.item || !isThere({ state, record })) continue;
            const [id, text, ...files] = record.item.split(' ');
            if (id !== item.id) continue;
            if (text === undefined) return { name: record.destinationName, what: 'this' };
            const there = pick(item, { text: text === 'text', files: files.map(Number) });
            if (there.text || there.files.length > 0) return { name: record.destinationName, what: `“${titleOf(there)}”` };
        }
        return null;
    }

    /** Moves things to a PC, or tries again with those that couldn't be. */
    async start(items, { id: to, name }) {
        const move = { id: b64(randomBytes(9)), to, name, of: items.length, at: Date.now() };
        this.finished = null;
        this.#held = null;
        const ids = new Set(items.map((item) => item.id));
        const before = this.#units.filter((unit) => ids.has(unit.id));
        await this.#cancel(before);
        for (const unit of before) {
            const send = this.sendOf(unit);
            if (unit.parts && isThere(send)) await this.inbox.release(unit, send.record.move); // it was there before it could be stopped
        }
        if ((await this.inbox.setMove(items, move)) === 0) throw new ApiError('gone', "That isn't here any more.");
    }

    /** Leaves everything where it is. What the server has already still goes to the PC if `letGo`. */
    async stop({ letGo = false } = {}) {
        this.finished = null;
        const items = [...this.moving, ...this.stuck];
        await this.inbox.setMove(items, undefined);
        await this.#cancel(items, letGo ? ['sending'] : undefined);
    }

    async #cancel(items, states = ['sending', 'ready', 'failed']) {
        for (const send of items.map((item) => this.sendOf(item))) {
            if (states.includes(send?.state)) await this.outbox.cancel(send);
        }
    }

    dismissFinished() {
        this.finished = null;
        this.#changed();
    }

    #changed() {
        this.dispatchEvent(new Event('change'));
    }

    // ─── Working ──────────────────────────────────────────────────────────

    /** Looks what there is to do. Calls made meanwhile share one more look. */
    #look() {
        if (this.moving.length + this.#late.length === 0 && !this.#release) return;
        this.#lookAgain = true;
        this.#looking ??= this.#lookUntilCurrent()
            .catch((err) => console.error(err))
            .finally(() => {
                this.#looking = null;
                if (this.#lookAgain) this.#look();
            });
    }

    async #lookUntilCurrent() {
        while (this.#lookAgain) {
            this.#lookAgain = false;
            if (this.#release) await this.#cancelDeleted();
            if (this.moving.length + this.#late.length === 0) return this.#rest();
            if (this.account.phase !== 'ready') return;
            if (!this.#release) return this.#askForLock();
            await this.#step();
        }
    }

    /** What was deleted here while it was being sent isn't meant to arrive any more. */
    async #cancelDeleted() {
        for (const send of this.outbox.sends) {
            const { item, move } = send.record;
            if (item && send.state === 'sending' && !this.moving.some((unit) => keyOf(unit) === item && unit.move.id === move)) await this.outbox.cancel(send);
        }
    }

    #rest() {
        this.trouble = null;
        this.#release?.();
        this.#release = null;
        this.#changed();
    }

    /** Only one tab moves things, and it goes on for as long as it's open. Another takes over what it left. */
    #askForLock() {
        if (this.#asking) return;
        this.#asking = true;
        const patience = setTimeout(() => {
            this.trouble = 'elsewhere';
            this.#changed();
        }, 1_000);
        navigator.locks
            .request(LOCK, async () => {
                clearTimeout(patience);
                this.trouble = null;
                await Promise.all([this.inbox.load(), this.outbox.load()]);
                this.#asking = false;
                await new Promise((resolve) => {
                    this.#release = resolve;
                    this.#look();
                });
            })
            .catch((err) => {
                this.#asking = false;
                console.error(err);
            });
    }

    async #step() {
        const queued = [];
        const underway = [];
        for (const item of this.#late) await this.#arrived(item, this.sendOf(item));
        for (const item of this.moving) {
            this.#adoptProof(item);
            const send = this.sendOf(item);
            if (!send) queued.push(item);
            else if (send.unfinished) underway.push(send);
            else if (isThere(send)) await this.#arrived(item, send);
            else if (send.record.reason === 'closed') queued.push(item);
            else if (HOLDS[send.record.reason]) {
                this.#held = HOLDS[send.record.reason];
                await this.outbox.dismiss(send); // the server never took it
                queued.push(item);
            } else await this.#fail(item, send.record.reason ?? send.state);
        }
        await this.#sendMore(queued, underway);
        this.#changed();
    }

    /** The send that an earlier move to the same PC left behind. */
    #earlier(item) {
        const key = keyOf(item);
        return this.outbox.sends.find(({ record }) => record.item === key && record.destination === item.move.to);
    }

    /** An earlier move's proof counts if it came after this move began. Before that, the PC's copy may have been deleted. */
    #adoptProof(item) {
        const earlier = this.#earlier(item);
        if (isThere(earlier) && earlier.record.changedAt > item.move.at) earlier.record.move = item.move.id;
    }

    /** The one place where moving deletes something. The outbox has checked the PC's signature. */
    async #arrived(item, send) {
        const { of, name, id } = item.move;
        this.#held = null;
        if (!(await this.inbox.release(item, send.record.move))) return;
        const hasMore = [...this.moving, ...this.stuck].some(({ move }) => move.id === id);
        if (!hasMore) this.finished = { count: of, name };
    }

    async #fail(item, reason) {
        const send = this.sendOf(item);
        if (send) send.content = null; // its files are here, not in the send
        await this.inbox.setMove([item], { ...item.move, failed: reason });
    }

    async #sendMore(queued, underway) {
        const { account } = this;
        this.trouble = this.#held;
        let uploads = underway.filter((send) => send.state === 'sending' && !send.waitsForDirect).length;
        const onServer = underway.filter((send) => !send.needsDirect);
        let waiting = onServer.length;
        let bytes = onServer.reduce((sum, send) => sum + send.size, 0);
        let direct = underway.length - onServer.length;
        for (const item of queued) {
            const device = account.device(item.move.to);
            const { most, kept, mostPerFile } = limitsOf(account, device);
            const sealed = bytesToSend(item.files);
            const isLarge = sealed > kept; // it only goes directly
            const fits = isLarge ? direct < WAITING_AT_ONCE : waiting < WAITING_AT_ONCE && (bytes === 0 || bytes + item.size <= kept * SHARE_OF_ROOM);
            if (!account.canSendTo(item.move.to)) await this.#fail(item, 'destination_gone');
            else if (item.files.some((f) => f.size > mostPerFile)) await this.#fail(item, 'too_large_there');
            else if (sealed > most) await this.#fail(item, 'too_large');
            else if (isUnreachable(account, device)) this.trouble = 'offline';
            else if (!this.#held && uploads < UPLOADS_AT_ONCE && fits) {
                if (!(await this.#send(item, device))) continue;
                uploads++;
                if (isLarge) direct++;
                else {
                    waiting++;
                    bytes += item.size;
                }
            }
        }
    }

    async #send(item, device) {
        const content = await this.inbox.contentOf(item);
        // Meanwhile it may have been stopped, or its earlier transfer turned out to go on or to have arrived.
        this.#adoptProof(item);
        if (
            !this.moving.some((unit) => keyOf(unit) === keyOf(item) && unit.move.id === item.move.id) ||
            !['failed', undefined].includes(this.sendOf(item)?.state)
        )
            return false;
        if (!content) {
            await this.#fail(item, 'unreadable');
            return false;
        }
        const earlier = this.#earlier(item);
        try {
            // The same send again: it first makes sure that its earlier transfer won't arrive, or already has.
            if (earlier) {
                earlier.record.move = item.move.id;
                await this.outbox.retry(Object.assign(earlier, { content }));
            } else await this.outbox.send(device, content, { item: keyOf(item), move: item.move.id, text: '' });
        } catch (err) {
            await this.#fail(item, err instanceof ApiError ? err.code : 'fault');
            return false;
        }
        return true;
    }
}
