// Everything this device sends, from the first byte to the other device's signed receipt.

import * as database from './database.js';
import { ApiError, putChunk } from './api.js';
import { b64, randomBytes, sha256, unb64 } from './bytes.js';
import {
    CHUNK_SIZE, Sealer, encodePiece, fileDigest, isCompressed, mostSealedBytes, piecesOf, receiptIsValid, sealKey, signTransfer,
    worthCompressing,
} from './content.js';
import { Slots } from './slots.js';
import { titleOf } from './summary.js';

/** Chunks on their way at once, over all sends. Each takes about 12 MB of memory. */
const CHUNKS_AT_ONCE = 4;
const FIRST_WAIT = 1_000;
const LONGEST_WAIT = 30_000;
/** After sleeping, an upload that hasn't moved for this long won't move again. */
const STUCK = 10_000;
const ASK_EVERY = 3 * 60_000;
const JUST_ASKED = 3_000;
const KEEP_FINISHED = 7 * 24 * 3600_000;

const UNFINISHED = ['sending', 'ready'];
const ENDED = ['delivered', 'canceled', 'expired', 'failed'];

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Whether trouble with the server goes away by itself, or once the person signs in again. */
const passes = (err) => err.temporary || err.name === 'AbortError' || ['signed_out', 'client_too_old'].includes(err.code);

const lockName = (key) => `plop-send-${key}`;

const slots = new Slots(CHUNKS_AT_ONCE);

/**
 * One send. `record` is what's stored: its state is 'sending', 'ready' (the server has all of it),
 * 'delivered', 'canceled', 'expired' or 'failed'. The files are only held in memory.
 */
class Send {
    trouble = null; // why it isn't getting on right now
    transfer = null; // its keys, pieces and progress, once prepared
    spoiled = null; // the file that changed or couldn't be read
    #uploaded = 0; // bytes of the pieces the server has
    #underway = new Map(); // how much of the chunks being uploaded has left

    constructor(record, content = null) {
        this.record = record;
        this.content = content;
    }

    get key() { return this.record.key; }
    get state() { return this.record.state; }
    get size() { return this.record.size; }
    get unfinished() { return UNFINISHED.includes(this.state); }

    /** Whether it can be sent again as it is. */
    get canRetry() { return Boolean(this.content); }

    /** How much was sent, from 0 to 1. */
    get progress() {
        if (this.state !== 'sending') return 1;
        if (!this.transfer) return 0;
        const underway = [...this.#underway.values()].reduce((sum, bytes) => sum + bytes, 0);
        return this.size === 0 ? 0 : Math.min(1, (this.#uploaded + underway) / this.size);
    }

    /** Seals everything but the files, for one transfer to one device. */
    async prepare(account, destination) {
        const { text, tags, files } = this.content;
        const manifest = { v: 1, created_at: Math.floor(Date.now() / 1000), tags, chunk_size: CHUNK_SIZE };
        if (text) manifest.text = text;
        manifest.files = files.map((f) => ({
            name: f.name, size: f.size, type: f.type || undefined, modified_at: Math.floor(f.lastModified / 1000),
        }));
        const id = b64(randomBytes(16));
        const contentKey = randomBytes(32);
        const route = { account: account.id, transfer: id, sender: account.me, destination: destination.id, keyNo: destination.key_no };
        const sealer = await Sealer.create(id, contentKey);
        const sealedKey = await sealKey(route, unb64(destination.enc_pub, 32), contentKey);
        const sealedManifest = await sealer.sealJSON('manifest', manifest);
        const pieces = piecesOf(manifest);
        this.transfer = {
            id, sealer, pieces, hashes: [], done: new Set(), created: false,
            compress: files.map((f) => worthCompressing(f) && destination.capabilities.codecs.includes('gzip') && 'CompressionStream' in window),
            request: {
                id, destination_id: destination.id, key_no: destination.key_no, sealed_key: b64(sealedKey),
                sealed_manifest: b64(sealedManifest), signature: b64(await signTransfer(route, account.identity, sealedKey, sealedManifest)),
                chunks: pieces.length, bytes: mostSealedBytes(pieces), direct: false,
            },
        };
        this.#count();
        Object.assign(this.record, {
            transfer: id, keyNo: destination.key_no, destSignPub: destination.sign_pub, manifestHash: b64(await sha256(sealedManifest)),
        });
    }

    #count() {
        this.#uploaded = this.transfer.pieces.reduce((sum, p) => sum + (this.transfer.done.has(p.chunk) ? p.length : 0), 0);
    }

    /** Takes over which chunks the server has, from lists of [first, last]. */
    setDone(ranges) {
        this.transfer.done = new Set();
        for (const [first, last] of ranges) {
            for (let n = first; n <= last; n++) this.transfer.done.add(n);
        }
        this.#count();
    }

    setMissing(ranges) {
        for (const [first, last] of ranges) {
            for (let n = first; n <= last; n++) this.transfer.done.delete(n);
        }
        this.#count();
    }

    /** Reads, seals and uploads one piece of a file. */
    async upload(piece, account, signal, onProgress) {
        const { id, sealer, hashes, compress, done } = this.transfer;
        const file = this.content.files[piece.file];
        let data;
        try {
            data = await read(file, piece);
            const hash = await sha256(data);
            if (hashes[piece.chunk] && b64(hashes[piece.chunk]) !== b64(hash)) throw new ApiError('changed', 'A file changed.');
            hashes[piece.chunk] = hash;
        } catch (err) {
            this.spoiled = file;
            throw err;
        }

        const coded = await encodePiece(data, compress[piece.file]);
        if (!isCompressed(coded)) compress[piece.file] = false;
        const sealed = await sealer.seal('chunk', coded, piece);
        signal.throwIfAborted();
        try {
            await account.watch(putChunk(id, piece.chunk, sealed, await sha256(sealed), {
                signal,
                onProgress: (part) => {
                    this.#underway.set(piece.chunk, part * piece.length);
                    onProgress();
                },
            }));
            if (!done.has(piece.chunk)) {
                done.add(piece.chunk);
                this.#uploaded += piece.length;
            }
        } finally {
            this.#underway.delete(piece.chunk);
        }
    }

    /** Splits its files into those that can still be read and those that have to be chosen again. */
    async sortFiles() {
        const readable = [];
        const lost = [];
        for (const file of this.content?.files ?? []) {
            const works = file !== this.spoiled && await file.slice(0, 1).arrayBuffer().then(() => true, () => false);
            (works ? readable : lost).push(file);
        }
        return { readable, lost };
    }

    async trailer() {
        const { sealer, pieces, hashes } = this.transfer;
        const digests = await Promise.all(this.content.files.map((file, i) =>
            fileDigest(file.size, pieces.filter((p) => p.file === i).map((p) => hashes[p.chunk]))));
        return b64(await sealer.sealJSON('trailer', { v: 1, digests }));
    }
}

async function read(file, { offset, length }) {
    let data;
    try {
        data = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    } catch {
        throw new ApiError('unreadable', "A file couldn't be read.");
    }
    if (data.length !== length) throw new ApiError('changed', 'A file changed.');
    return data;
}

/** Dispatches "change" when a send was added, removed or changed state, and "progress" while one uploads. */
export class Outbox extends EventTarget {
    sends = []; // newest first
    #cancels = new Map(); // by transfer, the records of those the server must still be told to cancel
    #telling = new Map(); // the server what to cancel, by transfer
    #tellAgain; // a timer
    #wakers = new Set();
    #loading = Promise.resolve();
    #asked = 0; // when it last asked how everything stands

    constructor(account) {
        super();
        this.account = account;
        account.addEventListener('connected', () => this.#catchUp());
        account.addEventListener('transfer', ({ detail }) => this.#onEvent(detail));
        account.addEventListener('change', () => this.#checkDestinations());
        account.addEventListener('forgotten', () => {
            this.sends.forEach((send) => send.attempt?.abort());
            this.sends = [];
            this.#cancels.clear();
            this.changed();
        });
        setInterval(() => this.askAll(), ASK_EVERY);
    }

    changed() {
        this.dispatchEvent(new Event('change'));
    }

    /** Whether closing the app now would interrupt an upload. */
    get busy() {
        return this.sends.some((s) => s.content && s.state === 'sending');
    }

    /** Whether files of a failed send are only held here. */
    get holdsFiles() {
        return this.sends.some((s) => s.content?.files.length > 0 && !s.unfinished);
    }

    /** Whether a send was canceled, but the server doesn't know yet. */
    isCanceling(send) {
        return send.state === 'canceled' && this.#cancels.has(send.record.transfer);
    }

    // ─── Starting ─────────────────────────────────────────────────────────

    async start() {
        await this.load();
        if (this.account.connected) this.#catchUp();
    }

    /** Takes over what's stored, also what another tab left. */
    load() {
        this.#loading = this.#loading.catch(() => {}).then(() => this.#load());
        return this.#loading;
    }

    async #load() {
        for (const record of await database.cancels()) this.#cancels.set(record.transfer, record);
        for (const record of await database.allSends()) {
            const mine = this.sends.find((s) => s.key === record.key);
            if (mine && (mine.state === 'sending' || (record.saves ?? 0) <= (mine.record.saves ?? 0))) continue; // this tab knows better
            if (ENDED.includes(record.state) && Date.now() - record.at > KEEP_FINISHED) {
                await database.removeSend(record.key);
                continue;
            }
            // Either another tab is sending it, or Plop was closed and its files are gone.
            if (record.state === 'sending' && !await isAbandoned(record.key)) continue;
            const send = mine ?? new Send(record);
            if (mine) mine.record = record;
            else this.sends.push(send);
            if (record.state === 'sending') {
                await this.#noteCancel(send, { cutShort: true });
                await this.#finish(send, 'failed', 'closed');
            }
        }
        this.sends.sort((a, b) => b.record.at - a.record.at);
        this.changed();
    }

    /** After connecting: cancels what was given up meanwhile, and asks how the others stand. */
    #catchUp() {
        if (this.account.phase !== 'ready') return;
        this.#tellCancels();
        this.#asked = 0;
        this.wake();
    }

    /** Asks about everything that waits to be delivered: the event that says so can get lost. */
    async askAll() {
        if (this.account.phase !== 'ready' || Date.now() - this.#asked < JUST_ASKED) return;
        this.#asked = Date.now();
        for (const send of this.sends) {
            if (send.state === 'ready') await this.#ask(send);
        }
    }

    // ─── Sending ──────────────────────────────────────────────────────────

    /** Sends a message and files to a device. The draft is kept with it, in case it fails. Without room for that it isn't sent. `more` is noted with it. Returns its key. */
    async send(destination, content, more = {}) {
        const record = {
            key: b64(randomBytes(9)), at: Date.now(), state: 'sending', reason: null, destination: destination.id,
            destinationName: destination.name, title: titleOf(content), files: content.files.length,
            size: content.files.reduce((sum, f) => sum + f.size, 0), text: content.text, tags: content.tags, ...more,
        };
        const send = new Send(record, content);
        this.sends.unshift(send);
        this.changed();
        try {
            await database.saveSend(record);
        } catch (err) {
            this.sends = this.sends.filter((s) => s !== send);
            this.changed();
            throw err;
        }
        this.#start(send);
        return record.key;
    }

    /** Notes which of the account's tags a send has. Another tab may be sending it, so nothing else of it is stored. */
    async setTags(send, tagIds) {
        send.record.tagIds = tagIds;
        await database.noteInSend(send.key, { tagIds });
    }

    /** Sends a failed one again, as a new transfer, with these names of its tags. */
    async retry(send, tags = send.content?.tags) {
        if (!send.canRetry || send.state === 'sending') return;
        send.transfer = null;
        send.renewed = false;
        send.content = { ...send.content, tags };
        Object.assign(send.record, { tags, state: 'sending', reason: null, at: Date.now(), transfer: undefined });
        this.changed();
        this.#start(send);
    }

    #start(send) {
        const { key } = send;
        const run = () => this.#run(send).catch((err) => {
            if (!(err instanceof ApiError)) console.error(err);
            return this.#fail(send, err.code ?? 'internal');
        });
        if (navigator.locks) navigator.locks.request(lockName(key), run);
        else run();
    }

    /** Tries until everything is on the server, for as long as the trouble is one that passes. */
    async #run(send) {
        const { account } = this;
        await this.#save(send);
        let wait = FIRST_WAIT;
        while (send.state === 'sending') {
            const before = send.transfer?.done.size ?? 0;
            send.attempt = new AbortController();
            try {
                await this.#attempt(send, send.attempt.signal);
                return;
            } catch (err) {
                if (send.state !== 'sending') return;
                if (err.code === 'stale_key' && !send.renewed) {
                    send.renewed = true;
                    send.transfer = null;
                    await account.refresh();
                    continue;
                }
                if (err.code === 'wrong_state' && send.transfer?.created) {
                    await this.#ask(send); // it ended on the server, which knows why
                    if (send.state !== 'sending') return;
                }
                if (!passes(err)) {
                    if (!(err instanceof ApiError)) console.error(err);
                    return this.#fail(send, err.code ?? 'internal');
                }
                if (send.transfer && send.transfer.done.size > before) wait = FIRST_WAIT;
                send.trouble = err.code ?? 'unreachable';
                this.changed();
                if (err.retryAfter) await sleep(err.retryAfter);
                const woken = await this.#pause(Math.max(0, wait - (err.retryAfter ?? 0)));
                wait = woken ? FIRST_WAIT : Math.min(wait * 2, LONGEST_WAIT);
            }
        }
    }

    async #attempt(send, signal) {
        const { account } = this;
        const { record } = send;
        if (account.phase !== 'ready') throw new ApiError('signed_out', "You're signed out.");
        // What was canceled mustn't arrive as well. Perhaps it did already, and then this one is done.
        for (const transfer of [...this.#cancels.keys()]) await this.#tellCancel(transfer);
        if (send.state !== 'sending') return;
        if (!send.transfer) {
            if (!account.canSendTo(record.destination)) throw new ApiError('destination_gone', "That device isn't there any more.");
            await send.prepare(account, account.device(record.destination));
            await this.#save(send);
            signal.throwIfAborted();
        }
        const { transfer } = send;
        const path = `/transfers/${transfer.id}`;
        if (transfer.created) {
            const { stored, received } = await account.call('GET', `${path}/chunks`);
            send.setDone([...stored, ...received]);
        } else {
            await account.call('POST', '/transfers', transfer.request);
            transfer.created = true;
            // Canceled before the server knew of it, so it has to be told now.
            if (send.state !== 'sending' || send.transfer !== transfer) {
                await this.#noteCancel(send, { transfer: transfer.id });
                await this.#tellCancels();
            }
        }
        signal.throwIfAborted();
        send.trouble = null;
        this.changed();

        for (;;) {
            await this.#uploadMissing(send, signal);
            try {
                const answer = await account.call('POST', `${path}/complete`, { sealed_trailer: await send.trailer() });
                return await this.#apply(send, answer);
            } catch (err) {
                if (err.code !== 'missing_chunks') throw err;
                send.setMissing(err.missing);
            }
        }
    }

    /** Uploads several chunks at a time. The first problem stops them all. */
    async #uploadMissing(send, signal) {
        const { pieces, done } = send.transfer;
        const missing = pieces.filter((p) => !done.has(p.chunk));
        const problem = new AbortController();
        const stop = AbortSignal.any ? AbortSignal.any([signal, problem.signal]) : either(signal, problem.signal);
        send.lastMoved = Date.now();
        const work = async () => {
            while (missing.length > 0) {
                await slots.take();
                let piece;
                let tooMany = 0;
                try {
                    stop.throwIfAborted();
                    piece = missing.shift();
                    if (!piece) return;
                    await send.upload(piece, this.account, stop, () => {
                        send.lastMoved = Date.now();
                        this.dispatchEvent(new CustomEvent('progress', { detail: send }));
                    });
                } catch (err) {
                    if (err.code !== 'rate_limited') {
                        problem.abort(err);
                        throw err;
                    }
                    // Uploads that died while the phone slept still count for a few minutes.
                    missing.unshift(piece);
                    tooMany = Math.max(err.retryAfter, FIRST_WAIT);
                } finally {
                    slots.give();
                }
                if (tooMany) await sleep(tooMany);
            }
        };
        const results = await Promise.allSettled(Array.from({ length: CHUNKS_AT_ONCE }, work));
        signal.throwIfAborted();
        if (problem.signal.aborted) throw problem.signal.reason;
        if (results.some((r) => r.status === 'rejected')) throw new ApiError('internal', 'An upload stopped.');
    }

    #pause(ms) {
        return new Promise((resolve) => {
            const wake = () => {
                clearTimeout(timer);
                this.#wakers.delete(wake);
                resolve(true);
            };
            const timer = setTimeout(() => {
                this.#wakers.delete(wake);
                resolve(false);
            }, ms);
            this.#wakers.add(wake);
        });
    }

    /** The person or the network is back: goes on at once. */
    wake() {
        [...this.#wakers].forEach((wake) => wake());
        for (const send of this.sends) {
            if (send.state === 'sending' && send.lastMoved && Date.now() - send.lastMoved > STUCK) send.attempt?.abort();
        }
        this.askAll();
    }

    // ─── Ending ───────────────────────────────────────────────────────────

    async cancel(send) {
        if (!send.unfinished && !this.#cancels.get(send.record.transfer)?.cutShort) return;
        await this.#noteCancel(send);
        await this.#finish(send, 'canceled', null);
        this.wake(); // if it was waiting for a connection, it's over now
        await this.#tellCancels();
    }

    async #fail(send, reason) {
        if (send.transfer?.created) await this.#noteCancel(send);
        await this.#finish(send, 'failed', reason);
        this.#tellCancels();
    }

    /** Takes a send off the list, and with it what it kept. */
    async dismiss(send) {
        this.sends = this.sends.filter((s) => s !== send);
        this.changed();
        await database.removeSend(send.key);
    }

    /** Takes everything off the list and out of the browser. What the server has still arrives. */
    async clear() {
        this.sends = [];
        this.changed();
        await database.clearSends();
    }

    /** Remembers that the server has to cancel a send's transfer, whatever becomes of the send. `cutShort` if only closing Plop ended it. */
    async #noteCancel(send, more = {}) {
        const record = { ...send.record, ...more, text: '' };
        if (!record.transfer) return;
        this.#cancels.set(record.transfer, record);
        await database.saveCancel(record).catch((err) => console.warn('A cancel could not be kept', err));
    }

    /** Tells the server what to cancel. What can't be told now is tried again later. */
    async #tellCancels() {
        clearTimeout(this.#tellAgain);
        if (this.account.phase !== 'ready') return;
        try {
            for (const transfer of [...this.#cancels.keys()]) await this.#tellCancel(transfer);
        } catch (err) {
            if (!passes(err)) throw err;
            this.#tellAgain = setTimeout(() => this.#tellCancels(), LONGEST_WAIT);
        }
    }

    /** Calls made meanwhile for the same transfer share the answer. */
    #tellCancel(transfer) {
        if (!this.#telling.has(transfer)) this.#telling.set(transfer, this.#tell(transfer).finally(() => this.#telling.delete(transfer)));
        return this.#telling.get(transfer);
    }

    async #tell(transfer) {
        const { account } = this;
        if (!this.#cancels.has(transfer)) return; // told or forgotten meanwhile
        try {
            // The person may have canceled it while it was being asked about.
            const goesOn = await this.#goesOn(transfer) && this.#cancels.get(transfer)?.cutShort;
            if (!goesOn) await account.call('POST', `/transfers/${transfer}/cancel`);
        } catch (err) {
            if (passes(err) || !(err instanceof ApiError)) throw err;
            if (err.code === 'wrong_state') await this.#takeEnd(transfer);
        }
        if (this.#cancels.delete(transfer)) await database.removeCancel(transfer);
        this.changed();
    }

    /**
     * Perhaps all of a send was on the server when Plop was closed. Then it goes on, instead of being canceled
     * just as the other device takes it, and sent a second time.
     */
    async #goesOn(transfer) {
        const record = this.#cancels.get(transfer);
        const send = this.sends.find((s) => s.key === record.key);
        const isCutShort = () => record.cutShort && send && !send.transfer && (send.state === 'sending' || send.record.reason === 'closed');
        if (!isCutShort()) return false;
        try {
            const { state } = await this.account.call('GET', `/transfers/${transfer}`);
            if (state !== 'ready' || !isCutShort()) return false;
            this.#takeOver(send, record);
            await this.#finish(send, 'ready', null);
        } catch (err) {
            // The server may have forgotten how it ended, or else it never knew of it.
            if (err.code !== 'not_found' || Date.now() - record.at < KEEP_FINISHED || !isCutShort()) throw err;
            await this.#finish(send, 'expired', 'forgotten');
        }
        return true;
    }

    /** Has a send stand for an earlier transfer of it again. */
    #takeOver(send, { transfer, keyNo, destSignPub, manifestHash }) {
        Object.assign(send.record, { transfer, keyNo, destSignPub, manifestHash });
    }

    /** A transfer had ended before it could be canceled. If it was delivered, its row says so, even one taken off the list. */
    async #takeEnd(transfer) {
        const answer = await this.account.call('GET', `/transfers/${transfer}`);
        const record = this.#cancels.get(transfer);
        if (answer.state !== 'delivered' || !record) return;
        let send = this.sends.find((s) => s.key === record.key);
        if (!send) {
            send = new Send(record);
            this.sends = [...this.sends, send].sort((a, b) => b.record.at - a.record.at);
        }
        this.#takeOver(send, record);
        await this.#apply(send, answer);
    }

    async #onEvent({ id, state }) {
        const send = this.sends.find((s) => s.record.transfer === id);
        if (!send || state === send.state || !(ENDED.includes(state) || state === 'ready')) return;
        await this.#ask(send);
    }

    async #ask(send) {
        const { transfer } = send.record;
        try {
            const answer = await this.account.call('GET', `/transfers/${transfer}`);
            if (send.record.transfer === transfer) await this.#apply(send, answer);
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            if (err.code === 'not_found' && send.unfinished) await this.#finish(send, 'expired', 'forgotten');
        }
    }

    /** Takes over what the server says about a transfer. A delivery counts only with the device's own receipt. */
    async #apply(send, transfer) {
        const { record } = send;
        if (transfer.state === 'delivered') {
            if (record.state === 'delivered' && !record.reason) return;
            return this.#finish(send, 'delivered', await this.#isProven(record, transfer.receipt) ? null : 'unproven');
        }
        if (transfer.state === 'ready' && record.state === 'sending') {
            record.state = 'ready';
            return this.#save(send);
        }
        if (!send.unfinished || !ENDED.includes(transfer.state)) return;
        await this.#finish(send, transfer.state, transfer.result === 'declined' ? 'declined' : transfer.reason);
    }

    /** Whether a receipt was signed by the device a send went to, for exactly what was sent. */
    async #isProven(record, receipt) {
        const route = {
            account: this.account.id, transfer: record.transfer, sender: this.account.me, destination: record.destination, keyNo: record.keyNo,
        };
        try {
            return await receiptIsValid(route, unb64(record.destSignPub, 32), unb64(record.manifestHash, 32), 'delivered', unb64(receipt, 64));
        } catch {
            return false; // it's missing, or isn't even base64
        }
    }

    async #finish(send, state, reason) {
        Object.assign(send.record, { state, reason, changedAt: Date.now() });
        if (state === 'delivered' && !reason) {
            send.content = null;
            send.record.text = '';
        }
        send.trouble = null;
        send.attempt?.abort();
        await this.#save(send).catch((err) => console.warn("How a send ended couldn't be kept", err));
    }

    async #save(send) {
        this.changed();
        send.record.saves = (send.record.saves ?? 0) + 1; // tells which of two tabs' copies is newer
        if (this.sends.includes(send)) await database.saveSend({ ...send.record });
    }

    /** Stops sending to a device this one no longer trusts. */
    #checkDestinations() {
        const { account } = this;
        if (account.phase !== 'ready' || account.devices.length === 0) return;
        for (const send of this.sends) {
            if (!send.unfinished || account.trusted.has(send.record.destination)) continue;
            this.#noteCancel(send);
            this.#finish(send, 'failed', 'destination_revoked').then(() => this.#tellCancels());
        }
    }
}

/** Whether no tab is sending this any more. */
async function isAbandoned(key) {
    if (!navigator.locks) return true;
    return navigator.locks.request(lockName(key), { ifAvailable: true }, (lock) => lock !== null);
}

/** AbortSignal.any, for browsers without it. */
function either(...signals) {
    const both = new AbortController();
    for (const signal of signals) {
        if (signal.aborted) both.abort(signal.reason);
        signal.addEventListener('abort', () => both.abort(signal.reason), { once: true });
    }
    return both.signal;
}
