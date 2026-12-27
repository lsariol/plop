// Everything this device receives, from the server's first word of it to the signed receipt.

import * as database from './database.js';
import * as files from './files.js';
import { ApiError } from './api.js';
import { b64, sha256, unb64 } from './bytes.js';
import { capabilities } from './capabilities.js';
import { bytesToSend, mostSealed, piecesOf, receiptIsValid, signReceipt } from './content.js';
import { needsDirect } from './destinations.js';
import { plainText, safeNames } from './names.js';
import { Lane } from './lane.js';
import { Unfit, checkTrailer, countChunks, openTransfer } from './opening.js';
import { Pace } from './pace.js';
import { asItem, isMoving, present, without } from './parts.js';
import { routeOf } from './route-choice.js';
import { SMALL, Slots, rankOf } from './slots.js';

/** Of several tabs, the one that holds this receives. */
const LOCK = 'plop-receive';
/** After this long, a tab that holds the lock but does nothing is one its browser has put to sleep. */
const LOCK_PATIENCE = 10_000;
const CHANNEL = 'plop-received';

const MEGABYTE = 1024 * 1024;
const TRANSFERS_AT_ONCE = 4;
const CHUNKS_AT_ONCE = 4;
/** Megabytes of chunks held in memory at once, over all transfers. Each is there sealed, packed and open. */
const CHUNK_MEMORY = 16;
/** How many more small transfers there may be, and how much more memory they may take. */
const MORE_SMALL = 4;
const MEMORY_FOR_SMALL = 8;
/** What arrived is flushed and reported after this much, or this long. */
const CHECKPOINT_BYTES = 32 * MEGABYTE;
const CHECKPOINT_TIME = 2_000;
/** Chunks that came directly and are opened and written at once. The others wait in memory, sealed. */
const STORED_AT_ONCE = 2;
/** The server hears this long after a chunk came directly that it's here. */
const REPORT_AFTER = 2_000;
/** How long the sender waits for the last confirmation, so that the server knows of everything before. */
const REPORT_PATIENCE = 5_000;
/** Left free, so the browser never has to clean up because of Plop. */
const SPARE_SPACE = 64 * MEGABYTE;

const FIRST_WAIT = 1_000;
const LONGEST_WAIT = 30_000;
/** After sleeping, a download that hasn't moved for this long won't move again. */
const STUCK = 10_000;
/** An event that says more is there can get lost. */
const ASK_EVERY = 20_000;
/** Whether something that's paused was canceled meanwhile, which an event says as well. */
const PAUSED_LOOK = 5 * 60_000;
/** How long the list of what happened shows a transfer that's over. */
const KEEP_LISTED = 7 * 24 * 3600_000;

const RESULTS = { saved: 'delivered', declined: 'declined', failed: 'failed' };
const ENDED = ['delivered', 'canceled', 'expired', 'failed'];

/** Something in the way that may pass by itself, or once the person did something about it. */
class Waiting extends Error {
    constructor(trouble, details = {}, retryAfter = 0) {
        super(`Receiving waits: ${trouble}.`);
        Object.assign(this, { trouble, details, retryAfter });
    }
}

/** What's kept of a transfer forever, so it's never saved twice. */
const remembered = ({ id, account, state, reason, answered, sender, keyNo, manifestHash }) => ({
    id,
    account,
    state,
    reason,
    answered,
    sender,
    keyNo,
    manifestHash,
    gone: true,
});

/** The hash a receipt names a sealed manifest by, or nothing if it isn't even base64. */
async function hashOf(sealed) {
    try {
        return b64(await sha256(unb64(sealed)));
    } catch {
        return '';
    }
}

/** Waits, but not once the signal says stop. */
const pause = (ms, signal) =>
    new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener(
            'abort',
            () => {
                clearTimeout(timer);
                resolve();
            },
            { once: true },
        );
    });

const inRanges = (ranges) => {
    const chunks = new Set();
    for (const [first, last] of ranges) {
        for (let n = first; n <= last; n++) chunks.add(n);
    }
    return chunks;
};

function toRanges(chunks) {
    const ranges = [];
    for (const n of [...chunks].sort((a, b) => a - b)) {
        if (ranges.length > 0 && ranges.at(-1)[1] === n - 1) ranges.at(-1)[1] = n;
        else ranges.push([n, n]);
    }
    return ranges;
}

/** One transfer at work in this tab. */
export class Run {
    trouble = null; // why it isn't getting on right now
    details = {}; // more about the trouble
    waiting = false; // for the sender to go on
    step = 'connecting'; // what it's at, as long as nothing is in the way
    paused = false;
    slot = null; // gives back its place among those that are fetched at once
    rank = 1;
    keptUntil = null; // when the server gives up what isn't here yet, as long as it's all there
    checked = false; // whether what an earlier run left was looked at
    pieces = []; // of its files
    fetchedHere = new Set(); // chunks that are in its files, perhaps not safely yet
    progress = 0; // bytes that are here
    underway = new Map(); // by chunk on its way, how much of its piece is here, and how many sealed bytes
    fetched = new Set(); // chunks that were asked for
    saved = 0; // bytes that compression saved
    repeated = 0; // chunks that had to be asked for again
    problem = null; // the last one that held it up
    received = 0; // bytes that came over the network, also in vain
    directBytes = 0; // of what's here, how many bytes came directly
    links = new Set(); // direct connections, and those being opened
    here = null; // as long as this fetches something, the hashes of what's here by chunk
    answer = null; // answers the sender's offer of a connection meanwhile
    arriving = new Map(); // by chunk on its way directly, the same as in "underway"
    toKeep = new Map(); // hashes by chunk that came directly, but aren't recorded yet
    keeping = null; // a promise, while those are recorded
    untold = new Set(); // chunks that came directly, which the server hasn't heard of
    telling = null; // a timer for that
    fault = null; // why nothing more can be stored here
    needsDirect = false; // whether it's more than the server keeps, so that it only comes directly
    pace = new Pace();
    damaged = new Map(); // by chunk that came in damaged, how long it rests and until when
    moved = 0; // when some last came in
    over = false; // it was stopped, not finished
    attempt = new AbortController();
    #news = false;
    #wake = null;

    get bytes() {
        const onTheirWay = [...new Set([...this.underway.keys(), ...this.arriving.keys()])].filter((chunk) => !this.fetchedHere.has(chunk));
        return onTheirWay.reduce((sum, chunk) => sum + this.arrivedOf(chunk), this.progress);
    }

    /** How much of a chunk came in so far. While it changes over to a direct connection it may come both ways. */
    arrivedOf(chunk) {
        return Math.max(this.underway.get(chunk)?.done ?? 0, this.arriving.get(chunk)?.done ?? 0);
    }

    /** Whether there's a direct connection right now. */
    get isDirect() {
        return [...this.links].some((link) => link.isOpen && !link.isLeaving);
    }

    /** How it got here, for when it's over. */
    get how() {
        const { pieces, directBytes, isDirect, saved, repeated, problem } = this;
        return { ...routeOf({ pieces, directBytes, serverBytes: Math.max(0, this.progress - directBytes), isDirect }), saved, repeated, problem };
    }

    /** Takes note of how much of a chunk came in, of its piece and sealed. */
    note(chunk, done, sealed, onItsWay = this.underway) {
        this.received += sealed - (onItsWay.get(chunk)?.sealed ?? 0);
        onItsWay.set(chunk, { done, sealed });
        this.moved = Date.now();
        this.pace.note(this.received, this.bytes);
    }

    /** A chunk is about to come in. */
    expect(chunk) {
        if (this.fetched.has(chunk)) this.repeated++;
        this.fetched.add(chunk);
    }

    /** A piece is in its file, though perhaps not safely yet. */
    arrived({ chunk, length }, sealed) {
        if (this.fetchedHere.has(chunk)) return;
        this.fetchedHere.add(chunk);
        this.progress += length;
        this.saved += mostSealed(this.pieces[chunk]) - sealed;
    }

    /** Closes the direct connection, if there is one. */
    disconnect() {
        for (const link of this.links) link.close();
        this.arriving.clear();
    }

    /** Leaves a chunk that keeps coming in damaged alone, for longer each time. */
    rest(chunk) {
        const pause = Math.min((this.damaged.get(chunk)?.pause ?? FIRST_WAIT / 2) * 2, LONGEST_WAIT);
        this.damaged.set(chunk, { pause, until: Date.now() + pause });
    }

    /** Something happened that this run should look at. */
    tell() {
        this.#news = true;
        this.#wake?.();
    }

    /** Starts over at once with a look at how things stand. */
    interrupt() {
        this.attempt.abort();
        this.disconnect();
        this.tell();
    }

    /** Waits for news, for at most this long. Returns whether there was any. */
    async news(ms) {
        if (!this.#news) {
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, ms);
                this.#wake = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
            this.#wake = null;
        }
        const had = this.#news;
        this.#news = false;
        return had;
    }
}

/** Dispatches "change" when something was received, removed or changed state, "progress" while a file comes in, and "arrived" once it's saved. */
export class Inbox extends EventTarget {
    items = []; // newest first, everything that still has something to show
    canReceive = null; // unknown until the browser was tried
    #runs = new Map();
    #notMine = new Set(); // transfers this device sent
    #worker = new files.FileWorker();
    #looks = new Slots(TRANSFERS_AT_ONCE); // at what a transfer is, before it gets its place
    #transfers = new Slots(TRANSFERS_AT_ONCE, { kept: MORE_SMALL });
    #direct = new Slots(STORED_AT_ONCE); // for chunks that came directly
    #lane = new Lane(CHUNK_MEMORY, { kept: MEMORY_FOR_SMALL, step: CHUNK_MEMORY / CHUNKS_AT_ONCE });
    #release = null; // gives up the lock
    #asking = null; // for the lock
    #receiving = false;
    #marking = false; // things as seen
    #owner; // the account whose things were loaded
    #displaced = false; // another tab has the server's attention
    #trusted; // the set of trusted devices the last time it changed
    #others = 'BroadcastChannel' in globalThis ? new BroadcastChannel(CHANNEL) : null;

    constructor(account, connections) {
        super();
        Object.assign(this, { account, connections });
        connections.addEventListener('offer', ({ detail }) => this.#answerOffer(detail.transfer));
        account.addEventListener('connected', () => this.#connected());
        account.addEventListener('displaced', () => {
            this.#displaced = true;
            this.#stop();
        });
        account.addEventListener('transfer', ({ detail }) => this.#onEvent(detail));
        account.addEventListener('change', () => this.#onAccount());
        account.addEventListener('forgotten', () => {
            this.#stop();
            this.items = account.kept ? this.saved : [];
            this.changed();
            this.load().catch((err) => console.error(err)); // what stayed may have changed too
        });
        this.#worker.addEventListener('progress', ({ detail: { id, chunk, done, sealed } }) => {
            const run = this.#runs.get(id);
            if (!run?.underway.has(chunk)) return;
            run.note(chunk, done, sealed);
            this.dispatchEvent(new Event('progress'));
        });
        this.#others?.addEventListener('message', ({ data }) => this.#reload(data));
    }

    changed() {
        this.dispatchEvent(new Event('change'));
    }

    /** Whether closing the app now would interrupt something. */
    get busy() {
        return [...this.#runs.values()].some((run) => !run.trouble && !run.waiting);
    }

    /** What the Inbox holds. */
    get saved() {
        return this.items.filter((item) => item.state === 'saved');
    }

    get unread() {
        return this.saved.filter((item) => !item.seen).length;
    }

    /** What the list of what happened shows. */
    get listed() {
        return this.items.filter((item) => item.listed && (item.state === 'receiving' || Date.now() - item.at < KEEP_LISTED));
    }

    /** How a transfer that isn't here yet is getting on. Its stages are those of a send. */
    progressOf({ id, size, paused, files: list }) {
        const run = this.#runs.get(id);
        const trouble = run ? (run.trouble === 'paused' ? null : run.trouble) : this.#displaced ? 'displaced' : this.account.connected ? 'idle' : 'unreachable';
        const stage = paused ? 'paused' : trouble ? 'waiting' : run.waiting ? 'waiting_for_device' : run.step;
        const isMoving = stage === 'moving' && run.pieces.length > 0;
        return {
            part: run && size > 0 ? Math.min(1, run.bytes / size) : 0,
            trouble,
            stage,
            needsDirect: needsDirect(this.account, bytesToSend(list)),
            details: run?.details ?? {},
            how: run?.how ?? null,
            isSlow: isMoving && !run.isDirect && this.#lane.isSlow,
            keptUntil: run?.keptUntil ?? null,
            pace: isMoving ? run.pace.look(size - run.bytes) : { speed: null, secondsLeft: null },
        };
    }

    /** How much of each file of a transfer that isn't here yet is here, in bytes. */
    filesDone({ id, files: list }) {
        const run = this.#runs.get(id);
        const done = list.map(() => 0);
        for (const { chunk, file, length } of run?.pieces ?? []) done[file] += run.fetchedHere.has(chunk) ? length : run.arrivedOf(chunk);
        return done;
    }

    // ─── Starting and stopping ────────────────────────────────────────────

    async start() {
        await this.load();
        this.canReceive = (await capabilities(this.account)).receive;
        this.changed();
        if (this.account.connected) this.#connected();
    }

    /** Takes over what's stored. */
    async load() {
        const owner = this.account.inboxOwner;
        this.#owner = owner;
        const isKept = (r) => !r.gone && (r.state === 'saved' || r.state === 'receiving' || Date.now() - r.at < KEEP_LISTED);
        const all = await database.allReceived();
        this.items = all
            .filter((r) => r.account === owner && isKept(r))
            .sort((a, b) => b.at - a.at)
            .map(asItem);
        this.changed();
        for (const record of all) {
            // A version from before there was an Inbox leaves these behind. Until somebody signs in, nobody knows whether they may go.
            if (record.account !== owner) {
                if (!owner) continue;
                await database.changeReceived(record.id, () => null);
                await files.removeFiles(record.id);
            } else if (!record.gone && !isKept(record)) await database.changeReceived(record.id, remembered);
        }
    }

    #connected() {
        this.#displaced = false;
        if (this.canReceive === false) return this.#lookAgain();
        if (this.account.phase !== 'ready' || !this.canReceive) return;
        if (this.#receiving) this.#catchUp();
        else if (!this.#asking) this.#askForLock();
    }

    /** Whatever kept this browser from receiving may be over. */
    async #lookAgain() {
        this.canReceive = (await capabilities(this.account)).receive;
        if (!this.canReceive) return;
        this.changed();
        if (this.account.connected) this.#connected();
    }

    /** Receives for as long as this tab has the server's attention and holds the lock. */
    #askForLock() {
        const asking = new AbortController();
        this.#asking = asking;
        let release = null;
        const hold = () =>
            new Promise((resolve) => {
                clearTimeout(patience);
                if (this.#asking !== asking) return resolve(); // another tab took over meanwhile
                this.#asking = null;
                this.#release = release = resolve;
                this.#receiving = true;
                this.#catchUp();
            });
        const ask = (options) =>
            navigator.locks.request(LOCK, options, hold).catch(() => {
                if (release && this.#release === release) this.#stop(); // another tab took the lock
            });
        const patience = setTimeout(() => {
            if (this.#asking !== asking) return;
            asking.abort();
            ask({ steal: true });
        }, LOCK_PATIENCE);
        ask({ signal: asking.signal });
    }

    #stop() {
        this.#asking?.abort();
        this.#asking = null;
        this.#receiving = false;
        for (const run of this.#runs.values()) {
            run.over = true;
            run.interrupt();
        }
        this.#runs.clear();
        this.#worker.stop();
        this.#release?.();
        this.#release = null;
        this.changed();
    }

    /** Stops a transfer's downloads, and has it look again at how things stand. */
    #interrupt(id, run) {
        run.interrupt();
        if (run.here) this.#worker.call('close', { id }).catch(() => {});
    }

    /** Goes on with what isn't finished, and asks what else there is. */
    async #catchUp() {
        try {
            const all = await database.allReceived();
            if (this.#runs.size === 0) await this.#sweep(all);
            for (const { id, state, answered } of all) {
                if (state === 'receiving' || !answered) this.#work(id);
            }
            for (let after = ''; ; ) {
                const { transfers } = await this.account.call('GET', `/transfers?role=destination&state=open,ready${after}`);
                transfers.toReversed().forEach(({ id }) => this.#work(id));
                if (transfers.length < 100) return;
                after = `&after=${transfers.at(-1).id}`;
            }
        } catch (err) {
            if (!(err instanceof ApiError)) console.error(err); // else it looks again once it's connected
        }
    }

    /** Removes the files that no record knows, as after Plop was closed while it deleted some. */
    async #sweep(all) {
        const keep = new Set(all.filter((r) => !r.gone && ['receiving', 'saved'].includes(r.state)).map((r) => r.id));
        await this.#worker.call('sweep', { keep }).catch((err) => {
            if (err.code !== 'stopped') console.warn('storage: the cleanup failed', err);
        });
        for (const record of all) if (record.state === 'saved' && !record.gone) await this.#emptyDeleted(record);
    }

    /** Frees the room of a thing's files that were deleted. An empty file stays for each, as the version before this one expects. */
    async #emptyDeleted({ id, files: list }) {
        for (const [number, { deleted }] of list.entries()) {
            if (!deleted) continue;
            try {
                if ((await files.fileOf(id, number)).size > 0) await this.#worker.call('write', { id, name: String(number), data: new Uint8Array(0) });
                await files.removeFile(id, `${number}.small`);
            } catch (err) {
                if (err.name !== 'NotFoundError' && err.code !== 'stopped') console.warn('storage: a deleted file is left for the next cleanup', err);
            }
        }
    }

    /** The person or the network is back. */
    wake() {
        for (const [id, run] of this.#runs) {
            if (run.underway.size + run.arriving.size > 0 && Date.now() - run.moved > STUCK) this.#interrupt(id, run);
            else run.tell();
        }
    }

    #onEvent({ id, state }) {
        const run = this.#runs.get(id);
        if (run && ENDED.includes(state)) this.#interrupt(id, run);
        else if (run) run.tell();
        else if (this.#receiving && !ENDED.includes(state) && !this.#notMine.has(id)) this.#work(id);
    }

    #onAccount() {
        const { phase, events } = this.account;
        if ((this.#receiving || this.#asking) && (phase !== 'ready' || events.resting)) return this.#stop();
        if (this.account.inboxOwner !== this.#owner) this.load().catch((err) => console.error(err));
        if (this.#trusted === this.account.trusted) return;
        this.#trusted = this.account.trusted;
        this.wake();
    }

    // ─── Records ──────────────────────────────────────────────────────────

    /** Changes a transfer's record, here and in the other tabs. */
    async #change(id, change) {
        const record = await database.changeReceived(id, change);
        this.#take(id, record);
        this.#others?.postMessage(id);
        return record;
    }

    /** Changes several saved things at once. `change` gets each record and returns the new one, or undefined to leave it. Returns those that changed. */
    async changeSaved(ids, change) {
        const changed = await database.changeSaved(ids, change);
        if (changed.length === 0) return changed;
        const now = new Map(changed.map((record) => [record.id, asItem(record)]));
        this.items = this.items.map((item) => now.get(item.id) ?? item);
        this.changed();
        for (const id of now.keys()) this.#others?.postMessage(id);
        return changed;
    }

    #take(id, record) {
        const others = this.items.filter((item) => item.id !== id);
        this.items = record && !record.gone ? [asItem(record), ...others].sort((a, b) => b.at - a.at) : others;
        const run = this.#runs.get(id);
        if (run && (record?.state !== 'receiving' || Boolean(record.paused) !== run.paused)) this.#interrupt(id, run);
        this.changed();
    }

    /** Another tab changed a record. */
    async #reload(id) {
        const record = await database.oneReceived(id);
        this.#take(id, record);
        if (record && !record.answered) this.#work(id);
    }

    // ─── One transfer ─────────────────────────────────────────────────────

    #work(id) {
        if (!this.#receiving) return;
        if (this.#runs.has(id)) return this.#runs.get(id).tell();
        const run = new Run();
        this.#runs.set(id, run);
        this.#untilOver(id, run)
            .catch((err) => console.error(err))
            .finally(() => {
                if (this.#runs.get(id) === run) this.#runs.delete(id);
                this.changed();
            });
    }

    /** Works on a transfer until it's over for both sides, for as long as the trouble is one that passes. */
    async #untilOver(id, run) {
        let wait = FIRST_WAIT;
        while (!run.over) {
            const before = run.progress;
            run.attempt = new AbortController();
            run.step = 'connecting';
            try {
                await this.#step(id, run);
                return;
            } catch (err) {
                if (run.over) return;
                if (run.attempt.signal.aborted) continue;
                if (err instanceof Unfit) {
                    await this.#end(id, 'failed', err.reason);
                    continue;
                }
                const isKnown = err instanceof ApiError || err instanceof Waiting;
                if (!isKnown) console.error(err);
                if (err.code === 'files_lost') run.checked = false;
                if (run.progress > before) wait = FIRST_WAIT;
                run.trouble = isKnown ? (err.trouble ?? err.code) : 'fault';
                run.details = err.details ?? {};
                run.retryAfter = err.retryAfter ?? 0;
                if (run.trouble !== 'paused') run.problem = run.trouble;
            } finally {
                run.slot?.();
                run.slot = null;
                run.waiting = false;
                run.underway.clear();
                run.arriving.clear();
            }
            this.changed();
            const told = await run.news(Math.max(wait, run.retryAfter));
            wait = told ? FIRST_WAIT : Math.min(wait * 2, LONGEST_WAIT);
        }
    }

    #isGoingOn(run) {
        if (!run.trouble && !run.waiting) return;
        run.trouble = null;
        run.details = {};
        run.waiting = false;
        this.changed();
    }

    async #step(id, run) {
        const { account } = this;
        const give = await this.#looks.take(1, { signal: run.attempt.signal });
        let found;
        try {
            found = await this.#look(id, run);
        } finally {
            give();
        }
        if (!found) return;
        const { content, sender } = found;
        const { manifest } = content;
        run.rank = rankOf(manifest.files.reduce((sum, f) => sum + f.size, 0));
        await this.#takeSlot(run);

        await this.#prepare(id, run, content);
        const hashes = await this.#bringIn(id, run, manifest, sender);
        const sealedTrailer = await this.#trailer(id, run);
        run.step = 'finishing';
        this.changed();
        await checkTrailer(content.sealer, manifest, sealedTrailer, hashes);

        // The last look at who is trusted, just before anything shows up in the Inbox.
        await account.renewTrust();
        await this.#trustedSender(sender);
        if (!(await this.#worker.call('finish', { id }))) throw new ApiError('files_lost', 'A received file is gone.');
        await this.#worker.call('close', { id });
        const saved = await this.#keep(id, false, run.how);
        if (saved) await this.#answer(saved);
    }

    /** Looks how things stand with a transfer. Returns its opened content and its sender if there's something to fetch. */
    async #look(id, run) {
        const { account } = this;
        const known = await database.oneReceived(id);
        if (known && known.state !== 'receiving') {
            await this.#answer(known);
            return null;
        }
        if (known && run.pieces.length === 0) await this.#count(run, id, { files: known.files, chunk_size: known.chunkSize });
        let transfer;
        try {
            transfer = await account.call('GET', `/transfers/${id}`);
        } catch (err) {
            if (err.code !== 'not_found') throw err;
            if (known) await this.#end(id, 'expired', null);
            return null;
        }
        if (transfer.destination_id !== account.me) {
            this.#notMine.add(id);
            return null;
        }
        if (ENDED.includes(transfer.state)) {
            if (!known) return null;
            if (transfer.state === 'delivered' && (await this.#wasSaved(known, transfer))) await this.#keep(id, true);
            else if (!(await this.#cameToNothing(known, transfer))) await this.#end(id, transfer.state, transfer.reason);
            return null;
        }
        run.keptUntil = transfer.state === 'ready' ? transfer.expires_at : null;
        run.paused = Boolean(known?.paused);
        if (run.paused) throw new Waiting('paused', {}, PAUSED_LOOK);

        const sender = await this.#trustedSender(transfer.sender_id);
        const content = await this.#open(sender, transfer, known);
        run.attempt.signal.throwIfAborted(); // nothing is recorded any more once this device was removed
        if (!known) await this.#add(sender, transfer, content);
        run.attempt.signal.throwIfAborted();
        return { content, sender: transfer.sender_id };
    }

    /** Waits for its place among the transfers that are fetched at once. */
    async #takeSlot(run) {
        run.step = 'waiting';
        this.changed();
        run.slot = await this.#transfers.take(1, { rank: run.rank, signal: run.attempt.signal });
        run.step = 'connecting';
        this.changed();
    }

    /** Puts something that's here whole into the Inbox, unless it ended another way meanwhile. */
    async #keep(id, answered, how) {
        const saved = await this.#change(id, (r) => (r?.state === 'receiving' ? { ...r, state: 'saved', at: Date.now(), answered, how } : undefined));
        if (saved?.state === 'saved') {
            this.dispatchEvent(new CustomEvent('arrived', { detail: asItem(saved) }));
            // Asked for once there's something to lose: some browsers ask the person.
            if (this.saved.length === 1) navigator.storage.persist?.().catch(() => {});
        }
        return saved;
    }

    /** Whether something delivered is all here though its record was lost: this device's own receipt and the files' hashes prove it. */
    async #wasSaved({ id, sender, keyNo, manifestHash, files: list, chunkSize }, { receipt }) {
        const { me, identity } = this.account;
        const route = { account: this.account.id, transfer: id, sender, destination: me, keyNo };
        try {
            if (!(await receiptIsValid(route, identity.signPub, unb64(manifestHash, 32), 'delivered', unb64(receipt, 64)))) return false;
        } catch {
            return false; // it isn't even base64
        }
        await this.#trustedSender(sender);
        const manifest = { files: list, chunk_size: chunkSize };
        const recorded = await database.piecesHere(id);
        if (recorded.length !== countChunks(manifest)) return false;
        await this.#worker.open(id, manifest);
        const isWhole = (await this.#worker.call('check', { id, recorded })).length === 0 && (await this.#worker.call('finish', { id }));
        await this.#worker.call('close', { id });
        return isWhole;
    }

    /** Nothing is opened for a device this one doesn't trust. */
    async #trustedSender(id) {
        const { account } = this;
        const find = () => (account.trusted.has(id) && account.device(id)?.keysValid ? account.device(id) : null);
        if (!find()) await account.refresh();
        const sender = find();
        if (!sender) throw new Waiting('untrusted');
        return sender;
    }

    async #open(sender, transfer, known) {
        try {
            const content = await openTransfer(this.account.id, this.account.identity, sender, transfer);
            if (known && known.manifestHash !== content.manifestHash) throw new Unfit('invalid_manifest');
            return content;
        } catch (err) {
            if (!(err instanceof Unfit) || known) throw err;
            // There's nothing to show of it but who sent it.
            const manifestHash = await hashOf(transfer.sealed_manifest);
            await this.#change(transfer.id, () => this.#record(sender, transfer, manifestHash, { text: '', tags: [], files: [] }));
            throw err;
        }
    }

    #record(sender, transfer, manifestHash, { text, tags, files: list, chunk_size: chunkSize }) {
        const names = safeNames(list.map((f) => f.name));
        return {
            id: transfer.id,
            account: this.account.id,
            state: 'receiving',
            reason: null,
            answered: false,
            seen: false,
            listed: true,
            at: Date.now(),
            sender: sender.id,
            senderName: sender.name,
            keyNo: transfer.key_no,
            manifestHash,
            text,
            tags: tags.map(plainText),
            files: list.map((f, i) => ({ name: names[i], size: f.size, type: f.type, modifiedAt: f.modified_at })),
            size: list.reduce((sum, f) => sum + f.size, 0),
            chunkSize,
        };
    }

    async #add(sender, transfer, content) {
        await this.#change(transfer.id, (r) => r ?? this.#record(sender, transfer, content.manifestHash, content.manifest));
    }

    /** Gets the files ready, and looks whether what an earlier run left in them is still right. */
    async #prepare(id, run, { manifest, contentKey }) {
        await this.#worker.open(id, manifest, contentKey);
        if (!run.checked) {
            const recorded = await database.piecesHere(id);
            const lost = recorded.length > 0 ? await this.#worker.call('check', { id, recorded }) : [];
            if (lost.length > 0) await database.removePieces(id, lost);
            run.checked = true;
        }
    }

    /** Fetches every chunk that isn't here yet, and takes in those the sender sends directly meanwhile. Returns the hash of each. */
    async #bringIn(id, run, manifest, sender) {
        const here = await this.#count(run, id, manifest);
        const total = manifest.files.reduce((sum, f) => sum + f.size, 0);
        await this.#makeRoom(total - run.progress);
        run.toKeep.clear();
        Object.assign(run, {
            here,
            fault: null,
            needsDirect: needsDirect(this.account, bytesToSend(manifest.files)),
            answer: total > SMALL ? () => this.#connect(id, run, here, sender) : null,
        });
        run.answer?.();
        try {
            while (!(await this.#fetchFromServer(id, run, here)));
        } finally {
            run.here = run.answer = null;
            run.disconnect();
            await run.keeping;
            clearTimeout(run.telling); // the next look at what the server knows does it
            run.telling = null;
        }
        return run.pieces.map((p) => here.get(p.chunk));
    }

    /** Fetches what the server has, also while the sender is still uploading. Its trouble is no reason to stop what comes directly. */
    async #fetchFromServer(id, run, here) {
        try {
            await this.#fetch(id, run, here);
            return true;
        } catch (err) {
            if (run.attempt.signal.aborted || !run.isDirect || !(err.temporary || err instanceof Waiting)) throw err;
            await run.news(Math.max(FIRST_WAIT, err.retryAfter));
            return false;
        }
    }

    async #fetch(id, run, here) {
        const { pieces } = run;
        let foundNothing = false;
        while (pieces.length > 0) {
            run.attempt.signal.throwIfAborted();
            if (run.fault) throw run.fault;
            const { stored, received } = await this.account.call('GET', `/transfers/${id}/chunks`);
            const onServer = inRanges(stored);
            const reported = inRanges(received);
            const missing = pieces.filter((p) => !here.has(p.chunk));
            // The server may have deleted these, believing they were safe here.
            if (missing.some((p) => reported.has(p.chunk) && !onServer.has(p.chunk))) throw new Unfit('chunks_lost');
            const isNews = (chunk) => !reported.has(chunk) && (onServer.has(chunk) || this.account.features.includes('direct'));
            const unreported = [...here.keys()].filter(isNews);
            if (unreported.length > 0) await this.#report(id, unreported);
            if (missing.length === 0) break;
            const there = missing.filter(({ chunk }) => onServer.has(chunk) && !run.arriving.has(chunk) && !run.fetchedHere.has(chunk));
            const ready = there.filter((p) => !(run.damaged.get(p.chunk)?.until > Date.now()));
            if (ready.length === 0 && there.length > 0) {
                throw new Waiting('digest_mismatch', {}, Math.min(...there.map((p) => run.damaged.get(p.chunk).until)) - Date.now());
            }
            if (ready.length === 0) {
                if (foundNothing) await this.#askServer(id, run);
                foundNothing = true;
                await this.#forNews(run);
                continue;
            }
            foundNothing = false;
            this.#isGoingOn(run);
            run.step = 'moving';
            run.pace.reset();
            run.pace.note(run.received, run.bytes);
            await this.#fetchAll(id, run, ready, here);
        }
    }

    /** Notes how much of a transfer is here. Returns the hashes of its pieces that are. */
    async #count(run, id, manifest) {
        const pieces = piecesOf(manifest);
        const here = new Map(await database.piecesHere(id));
        const { directBytes = 0 } = (await database.oneReceived(id)) ?? {};
        Object.assign(run, { pieces, fetchedHere: new Set(here.keys()), directBytes });
        run.progress = [...here.keys()].reduce((sum, chunk) => sum + pieces[chunk].length, 0);
        return here;
    }

    async #makeRoom(needed) {
        const held = this.saved.reduce((sum, item) => sum + item.size, 0) + [...this.#runs.values()].reduce((sum, run) => sum + run.progress, 0);
        const free = await files.freeSpace(held);
        if (needed > 0 && needed + SPARE_SPACE > free) throw new Waiting('storage_full', { needed, free: Math.max(0, free - SPARE_SPACE) });
    }

    /** Fetches several chunks at a time. The first problem stops them, but what's here by then counts. */
    async #fetchAll(id, run, ready, here) {
        const { signal } = run.attempt;
        const batch = { chunks: new Map(), bytes: 0, since: Date.now(), saving: Promise.resolve() };
        let problem = null;
        const save = () => {
            const { chunks } = batch;
            Object.assign(batch, { chunks: new Map(), bytes: 0, since: Date.now() });
            batch.saving = batch.saving.then(() => (chunks.size > 0 ? this.#checkpoint(id, run, chunks, here) : null));
            return batch.saving;
        };
        const weight = Math.max(CHUNK_MEMORY / CHUNKS_AT_ONCE, Math.ceil(ready[0].length / MEGABYTE));
        const work = async () => {
            while (!problem && !signal.aborted && ready.length > 0) {
                const give = await this.#lane.slots.take(weight, { rank: run.rank, signal }).catch(() => null);
                if (!give) return;
                const piece = ready.shift();
                const since = Date.now();
                let rests = 0;
                try {
                    if (!piece || problem) return;
                    run.expect(piece.chunk);
                    run.note(piece.chunk, 0, 0);
                    const { hash, sealed } = await this.#worker.call('fetch', { id, chunk: piece.chunk });
                    this.#lane.arrived(sealed, Date.now() - since);
                    run.note(piece.chunk, piece.length, sealed);
                    batch.chunks.set(piece.chunk, hash);
                    batch.bytes += piece.length;
                    run.arrived(piece, sealed);
                } catch (err) {
                    if (!signal.aborted && ['unreachable', 'cut_short'].includes(err.code)) this.#lane.failed({ isTooSlow: err.code === 'cut_short' });
                    if (err.code === 'digest_mismatch') run.rest(piece.chunk);
                    // The server has it no more, or not yet: the next look at its list tells.
                    else if (err.code !== 'not_found') problem ??= err;
                    else rests = err.retryAfter;
                } finally {
                    run.underway.delete(piece?.chunk);
                    give();
                }
                if (rests > 0) await pause(rests, signal);
                const isDue = batch.bytes >= CHECKPOINT_BYTES || Date.now() - batch.since >= CHECKPOINT_TIME;
                if (isDue && !run.over)
                    await save().catch((err) => {
                        problem ??= err;
                    });
            }
        };
        await Promise.all(Array.from({ length: CHUNKS_AT_ONCE }, work));
        if (!run.over) await save(); // else the worker is gone
        signal.throwIfAborted();
        if (problem) throw problem;
    }

    /** Pieces are recorded only once they're safely in a file, and reported only once they're recorded. */
    async #checkpoint(id, run, chunks, here) {
        await this.#keepSafe(id, chunks, here);
        this.#confirm(run, chunks.keys());
        await this.#report(id, chunks.keys());
    }

    async #keepSafe(id, chunks, here, directBytes) {
        await this.#worker.call('flush', { id });
        await database.savePieces(id, chunks, directBytes);
        for (const [chunk, hash] of chunks) here.set(chunk, hash);
    }

    async #report(id, chunks) {
        await this.account.call('POST', `/transfers/${id}/received`, { ranges: toRanges(chunks) });
    }

    // ─── Straight from the sender ─────────────────────────────────────────

    /** While a transfer is paused or has no room here, its sender is told, so it asks again sooner than if nobody had answered. */
    #answerOffer(id) {
        const run = this.#runs.get(id);
        if (run?.answer) return run.answer();
        if (!['paused', 'storage_full'].includes(run?.trouble)) return;
        const { sender } = this.items.find((item) => item.id === id) ?? {};
        this.connections.decline({ transfer: id, sender, claimSession: (session) => this.#claimSession(id, session) });
    }

    /** Answers the sender's offer of a direct connection, if one waits. */
    #connect(id, run, here, sender) {
        const link = this.connections.answer({
            transfer: id,
            sender,
            pieces: run.pieces,
            have: [...here.keys()],
            claimSession: (session) => this.#claimSession(id, session),
            onProgress: (chunk, bytes, total) => {
                if (run.fetchedHere.has(chunk)) return;
                if (!run.arriving.has(chunk)) run.expect(chunk);
                run.note(chunk, (bytes / total) * run.pieces[chunk].length, bytes, run.arriving);
                this.dispatchEvent(new Event('progress'));
            },
            onChunk: (chunk, sealed) => this.#takeIn(id, run, here, link, chunk, sealed),
        });
        if (!link) return;
        run.links.add(link);
        link.opened.then((isOpen) => {
            if (!isOpen) return;
            run.pace.reset();
            run.tell();
        });
        link.over.then(() => {
            run.links.delete(link);
            if (!run.isDirect) run.arriving.clear();
            run.tell(); // the rest comes through the server, which has to know what's here
        });
    }

    /** Notes for good that an offer was used, so a server can't have this device answer it again. Returns false if it was before. */
    async #claimSession(id, session) {
        let isNew = false;
        await database.changeReceived(id, (r) => {
            isNew = r?.state === 'receiving' && !r.sessions?.includes(session);
            return isNew ? { ...r, sessions: [...(r.sessions ?? []), session] } : undefined;
        });
        return isNew;
    }

    /** Opens and writes a chunk that came directly. */
    async #takeIn(id, run, here, link, chunk, sealed) {
        if (run.fetchedHere.has(chunk)) return void run.arriving.delete(chunk); // it's confirmed once it's safe
        const give = await this.#direct.take();
        try {
            if (run.here !== here) return;
            const { hash, sealed: length } = await this.#worker.call('store', { id, chunk, sealed }, [sealed.buffer]);
            if (run.here !== here) return;
            run.arrived(run.pieces[chunk], length);
            run.toKeep.set(chunk, hash);
            run.keeping ??= this.#keepAll(id, run, here).finally(() => {
                run.keeping = null;
            });
        } catch (err) {
            if (run.here !== here) return;
            // If the sender sealed it wrong, the server's copy tells, unless there can't be one.
            if (err instanceof Unfit && !run.needsDirect) console.warn('direct: a chunk that came directly is of no use', err);
            else run.fault = err;
            link.close();
        } finally {
            run.arriving.delete(chunk);
            give();
        }
    }

    /** Records what came directly and confirms it, as quickly as the storage takes it. */
    async #keepAll(id, run, here) {
        const { pieces } = run;
        try {
            while (run.toKeep.size > 0) {
                const chunks = run.toKeep;
                run.toKeep = new Map();
                const bytes = [...chunks.keys()].reduce((sum, chunk) => sum + (here.has(chunk) ? 0 : pieces[chunk].length), 0);
                await this.#keepSafe(id, chunks, here, bytes);
                run.directBytes += bytes;
                for (const chunk of chunks.keys()) run.untold.add(chunk);
                if (here.size === pieces.length) await Promise.race([this.#tellServer(id, run), pause(REPORT_PATIENCE, run.attempt.signal)]);
                else run.telling ??= setTimeout(() => this.#tellServer(id, run), REPORT_AFTER);
                this.#confirm(run, chunks.keys());
            }
            if (here.size === pieces.length) run.tell();
        } catch (err) {
            if (run.over) return; // the worker is gone
            run.fault = err;
            run.disconnect();
        }
    }

    /** Tells the server what came directly. If that fails, the next look at what it knows does it. */
    async #tellServer(id, run) {
        clearTimeout(run.telling);
        run.telling = null;
        const chunks = [...run.untold];
        if (chunks.length === 0 || run.over) return;
        try {
            await this.#report(id, chunks);
            chunks.forEach((chunk) => run.untold.delete(chunk));
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
        }
    }

    /** Tells the sender that chunks are safe here, whichever way they came. */
    #confirm(run, chunks) {
        for (const chunk of chunks) run.links.forEach((link) => link.got(chunk));
    }

    // ─── The rest of it ───────────────────────────────────────────────────

    /** Waits for the sender to finish. */
    async #trailer(id, run) {
        for (;;) {
            const { state, sealed_trailer: sealedTrailer } = await this.#askServer(id, run);
            if (state === 'ready' && sealedTrailer) {
                this.#isGoingOn(run);
                return sealedTrailer;
            }
            await this.#forNews(run);
        }
    }

    /** Returns how a transfer stands. If it's over, its run starts over, which takes note of how it ended. */
    async #askServer(id, run) {
        const transfer = await this.account.call('GET', `/transfers/${id}`);
        if (ENDED.includes(transfer.state)) {
            run.interrupt();
            run.attempt.signal.throwIfAborted();
        }
        return transfer;
    }

    /** Waits for the sender's next step, and lets other transfers go on meanwhile. */
    async #forNews(run) {
        this.#isGoingOn(run);
        if (run.isDirect) {
            run.step = 'moving';
            this.changed();
            await run.news(ASK_EVERY);
            return run.attempt.signal.throwIfAborted();
        }
        run.waiting = true;
        this.changed();
        run.slot();
        run.slot = null;
        await run.news(ASK_EVERY);
        run.attempt.signal.throwIfAborted();
        run.slot = await this.#transfers.take(1, { rank: run.rank, signal: run.attempt.signal });
    }

    // ─── Ending ───────────────────────────────────────────────────────────

    /** Records how a transfer ended here, unless it already ended another way. */
    async #end(id, state, reason) {
        await this.#change(id, (r) =>
            r?.state === 'receiving' ? { ...r, state, reason, answered: !RESULTS[state], at: Date.now(), how: this.#runs.get(id)?.how } : undefined,
        );
        if (!RESULTS[state]) await this.#worker.call('remove', { id });
    }

    /** Forgets a transfer whose time ran out before anything of it came, since its sender starts it over. Returns whether it was one. */
    async #cameToNothing(known, { id, state, ready_at: readyAt }) {
        if (state !== 'expired' || readyAt || known.paused || (await database.piecesHere(id)).length > 0) return false;
        await this.#change(id, (r) => (r?.state === 'receiving' ? { ...remembered(r), state, answered: true } : undefined));
        await this.#worker.call('remove', { id });
        return true;
    }

    /** Tells the server how a transfer ended here, as often as it takes. */
    async #answer(record) {
        const { account } = this;
        const { id, state, reason } = record;
        if (state !== 'saved') await this.#worker.call('remove', { id });
        const result = RESULTS[state];
        if (result && record.manifestHash) {
            const route = { account: account.id, transfer: id, sender: record.sender, destination: account.me, keyNo: record.keyNo };
            const receipt = b64(await signReceipt(route, account.identity, unb64(record.manifestHash, 32), result));
            try {
                await account.call('POST', `/transfers/${id}/receipt`, { result, reason: reason ?? undefined, receipt });
            } catch (err) {
                // The server forgot it, or it had already ended another way.
                if (!['not_found', 'wrong_state', 'conflict', 'invalid_signature'].includes(err.code)) throw err;
            }
        }
        await this.#change(id, (r) => (r && !r.answered ? { ...r, answered: true } : undefined));
    }

    // ─── What the person does ─────────────────────────────────────────────

    /** Leaves something that isn't here yet where it is until the person lets it go on. What came in stays. */
    async setPaused(id, paused) {
        await this.#change(id, (r) => (r?.state === 'receiving' ? { ...r, paused } : undefined));
    }

    /** Turns down something that isn't here yet. */
    async decline(id) {
        await this.#change(id, (r) => (r?.state === 'receiving' ? { ...r, state: 'declined', at: Date.now() } : undefined));
        this.#work(id);
    }

    /** Deletes received things. Only their IDs stay, so they never come back. */
    async delete(ids) {
        for (const id of ids) {
            await this.#change(id, (r) => (r?.state === 'saved' ? remembered(r) : undefined));
            await files.removeFiles(id);
        }
        this.wake(); // something may have waited for the room
    }

    /** Deletes parts of a thing, and the thing once nothing is left of it. Returns false while that can't be, as during a move. */
    async deleteParts({ id, parts }, move = null) {
        let isAllowed = false;
        const left = await this.#change(id, (r) => {
            isAllowed = r?.state === 'saved' && !r.gone && (move ? r.partMove?.id === move : !isMoving(r));
            return isAllowed ? (without(r, parts) ?? remembered(r)) : undefined;
        });
        if (!isAllowed) return false;
        if (left.gone) await files.removeFiles(id);
        else await this.#emptyDeleted(left);
        this.wake();
        return true;
    }

    /** Notes where things, or parts of them, are being moved to, or with undefined that they stay. Returns how many of them are still here. */
    async setMove(items, move) {
        const partsOf = new Map(items.map(({ id, parts }) => [id, parts]));
        const changed = await this.changeSaved([...partsOf.keys()], (r) => {
            const picked = partsOf.get(r.id);
            const parts = picked && present(r, picked); // another tab may have deleted some
            return { ...r, move: picked ? undefined : move, partMove: move && parts ? { ...move, parts } : undefined };
        });
        return changed.filter((r) => r.move || r.partMove).length;
    }

    /** Deletes something once it was moved, unless that was stopped or another move began meanwhile. */
    async release(item, move) {
        if (item.parts) return this.deleteParts(item, move);
        const { id } = item;
        const left = await this.#change(id, (r) => (r?.state === 'saved' && !r.gone && r.move?.id === move ? remembered(r) : undefined));
        if (!left?.gone) return false;
        await files.removeFiles(id);
        this.wake();
        return true;
    }

    /** Something received as the outbox takes it, or null if its files aren't all here. They're read only as they're sent. */
    async contentOf({ id, text, tags, files: list, at }) {
        const isWhole = await Promise.all(
            list.map((f) =>
                files.fileOf(id, f.number).then(
                    (file) => file.size === f.size,
                    () => false,
                ),
            ),
        );
        if (isWhole.includes(false)) return null;
        return {
            text,
            tags,
            files: list.map(({ name, size, type, modifiedAt, number }) => ({
                name,
                size,
                type,
                lastModified: modifiedAt ? modifiedAt * 1000 : at,
                slice: (from, to) => ({ arrayBuffer: async () => (await files.fileOf(id, number)).slice(from, to).arrayBuffer() }),
            })),
        };
    }

    /** Takes a transfer that's over off the list of what happened. What was received stays. */
    async unlist(id) {
        await this.#change(id, (r) => {
            if (!r || r.state === 'receiving') return undefined;
            return r.state === 'saved' ? { ...r, listed: false } : remembered(r);
        });
    }

    async markSeen(ids) {
        if (this.#marking) return;
        this.#marking = true;
        const before = new Set(this.saved.map(({ id }) => id));
        try {
            await this.changeSaved(ids, (r) => ({ ...r, seen: true }));
        } finally {
            this.#marking = false;
        }
        if (this.saved.some((item) => !before.has(item.id))) this.changed(); // something came in meanwhile
    }

    /** Leaves nothing to read here, but remembers what this device had. What isn't here yet comes again later. */
    async clear() {
        this.#stop();
        for (const { id } of await database.allReceived()) {
            await this.#change(id, (r) => (r.state === 'receiving' ? null : remembered(r)));
        }
        await files.removeAllFiles();
    }

    /** Keeps a small picture beside the files it was made from. */
    async keepBeside(id, name, data) {
        await this.#worker.call('write', { id, name, data });
    }
}
