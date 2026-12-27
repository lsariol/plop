// Brings a send's pieces to where they go: to the server from the start, and straight to the destination while that's the better way.

import { ApiError } from './api.js';
import { mostSealed } from './content.js';
import { RouteChoice } from './route-choice.js';
import { SMALL, rankOf } from './slots.js';

/** Chunks on their way to the server at once, for one send. */
export const CHUNKS_AT_ONCE = 4;
/** Pieces that are read and sealed at once for a direct connection. It sends them one after the other. */
const SEALED_AT_ONCE = 2;
const LOOK_EVERY = 1_000;
const FIRST_WAIT = 1_000;
const LONGEST_WAIT = 30_000;
/** A destination tells the server at least this often what arrived directly. */
const REPORTS = 3_000;
/** For so many seconds nothing of the last pieces may move directly, before they go through the server. */
const LAST_PIECES = 5;

/** Why a round stops though the send goes on: it was paused, goes to another device, or was stuck. */
export const AGAIN = new DOMException('It starts over.', 'AbortError');

/** One chunk has to wait, or go again with fewer others beside it. The rest goes on. */
const FOR_NOW = ['rate_limited', 'buffer_full', 'cut_short'];
/** The account's storage is full, or too small. The person has to do something about it, so it's asked again only much later. */
const FULL = ['quota_full', 'too_large'];
const FULL_WAIT = 5 * 60_000;
/** With these the server takes nothing more, but a direct connection still may. */
const ONLY_SERVER = ['unreachable', 'unavailable', 'internal', 'digest_mismatch', 'quota_full', 'too_large'];

/** One round of bringing what's missing. It ends once every piece is on the server or the destination. */
export class Carrying {
    #missing; // pieces nobody is carrying
    #uploads = new Map(); // by chunk on its way to the server, its piece and what stops it
    #choice = new RouteChoice();
    #opening = null; // a direct connection
    #link = null; // the one that's open
    #carried = 0; // pieces that are being sealed for it or handed to it
    #refusal = null; // why the server takes nothing right now, and until when it isn't asked
    #wait = FIRST_WAIT;
    #restsUntil = 0;
    #problem = new AbortController();
    #stop; // whether the round is over, for whatever reason
    #complete = new AbortController(); // once every piece is there
    #isEnding = false; // the server does the rest, so no other connection is worth it
    #ending = 0; // looks in a row at which only a slow connection still had something to do
    #mayAsk = false; // about pieces that were lost with a connection
    #timers = [];
    #waiting = [];

    /** `rest(ms, signal)` waits, and says whether somebody woke it. */
    constructor({ send, account, connections, lane, signal, rest, onProgress, onChange }) {
        const { transfer } = send;
        Object.assign(this, { send, transfer, account, connections, lane, signal, rest, onProgress, onChange });
        this.rank = rankOf(send.size, Boolean(send.record.item));
        this.destination = send.record.destination;
        this.largest = transfer.pieces.reduce((most, piece) => Math.max(most, mostSealed(piece)), 0);
        this.#missing = transfer.pieces.filter(({ chunk }) => !transfer.done.has(chunk) && !transfer.unsure.has(chunk));
        this.#stop = anyOf(signal, this.#problem.signal);
    }

    /** The first problem stops everything, but not that the server takes no more for now. */
    async run() {
        this.#stop.addEventListener('abort', () => this.#wake());
        if (this.send.size > SMALL) this.#timers.push(setInterval(() => this.#look(), LOOK_EVERY));
        if (this.transfer.unsure.size > 0) this.#askSoon();
        this.#connect();
        try {
            const results = await Promise.allSettled([this.#findOut(), ...Array.from({ length: CHUNKS_AT_ONCE }, () => this.#upload())]);
            this.signal.throwIfAborted();
            this.#problem.signal.throwIfAborted();
            const failed = results.find(({ status }) => status === 'rejected');
            if (failed) throw failed.reason;
        } finally {
            this.#leave();
        }
    }

    get #isComplete() {
        return this.transfer.done.size === this.transfer.pieces.length;
    }

    #wake() {
        this.#waiting.splice(0).forEach((look) => look());
    }

    /** Waits until something is so. Returns false if there's nothing left to do by then. */
    async #until(isSo) {
        while (!this.#stop.aborted && !this.#isComplete && !isSo())
            await new Promise((resolve) => {
                this.#waiting.push(resolve);
            });
        return !this.#stop.aborted && !this.#isComplete;
    }

    #putBack(piece) {
        if (!this.transfer.done.has(piece.chunk)) this.#missing.unshift(piece);
        this.#wake();
    }

    /** That may come just after this round was stopped, and the send became another transfer. */
    #arrived(piece, way) {
        if (this.send.transfer !== this.transfer) return;
        this.transfer.unsure.delete(piece.chunk);
        this.send.arrived(piece, way);
        this.onProgress();
        if (this.#isComplete) this.#complete.abort();
        this.#wake();
    }

    // ─── Through the server ───────────────────────────────────────────────

    get #mayUpload() {
        return !this.send.needsDirect && this.#choice.way === 'server' && !this.#refusal && this.#missing.length > 0;
    }

    async #upload() {
        const { send, lane, rank } = this;
        const over = anyOf(this.#stop, this.#complete.signal);
        while (await this.#until(() => this.#mayUpload)) {
            const give = await lane.slots.take(1, { rank, signal: over }).catch(() => null);
            if (!give) return;
            const piece = this.#mayUpload ? this.#missing.shift() : null;
            const stop = new AbortController();
            send.working++;
            try {
                if (!piece) continue;
                send.lastMoved = Date.now();
                this.#uploads.set(piece.chunk, { piece, stop });
                await send.upload(piece, anyOf(this.#stop, stop.signal), this.onProgress);
                this.#arrived(piece, 'server');
                send.holdup = null;
                this.#wait = FIRST_WAIT;
            } catch (err) {
                if (this.#stop.aborted || !stop.signal.aborted) this.#failed(piece, err); // else its piece goes directly
            } finally {
                if (this.#uploads.get(piece?.chunk)?.stop === stop) this.#uploads.delete(piece.chunk);
                send.working--;
                give();
            }
            if (this.#restsUntil <= Date.now()) continue;
            this.onChange();
            if (await this.rest(this.#restsUntil - Date.now(), over)) this.#restsUntil = 0;
        }
    }

    #failed(piece, err) {
        const isFirst = !this.#stop.aborted; // the first problem ends the others
        if (isFirst && ['unreachable', 'cut_short'].includes(err.code)) this.lane.failed({ isTooSlow: err.code === 'cut_short' });
        if (FOR_NOW.includes(err.code)) {
            // Uploads that died while the phone slept still count for a few minutes.
            this.send.holdup = this.transfer.problem = err.code;
            this.#restsUntil = Math.max(this.#restsUntil, Date.now() + Math.max(err.retryAfter, FIRST_WAIT));
        } else if (isFirst && (this.#opening || this.#link) && ONLY_SERVER.includes(err.code)) {
            this.#refusal = { err, until: Date.now() + Math.max(err.retryAfter, FULL.includes(err.code) ? FULL_WAIT : this.#wait) };
            this.#wait = Math.min(this.#wait * 2, LONGEST_WAIT);
            this.#choice.serverFailed();
        } else {
            this.#problem.abort(err);
            throw err;
        }
        this.#putBack(piece);
    }

    // ─── Straight to the destination ──────────────────────────────────────

    /** Offers a connection if there may be one and it's worth it. It always is while the server takes nothing, or was full before. */
    #connect() {
        const { send, transfer, connections, destination } = this;
        const left = send.size * (1 - send.progress);
        const isWorthIt =
            send.needsDirect || this.#refusal || transfer.problem === 'quota_full' || (left > SMALL && !this.#isEnding && !connections.isSlow(destination));
        if (send.size <= SMALL || this.#opening || this.#link || !isWorthIt || this.#isComplete || this.#stop.aborted) return;
        const link = connections.offer({
            transfer: transfer.id,
            destination,
            chunks: transfer.pieces.length,
            needsDirect: send.needsDirect,
            onConfirmed: (chunk) => this.#arrived(transfer.pieces[chunk], 'direct'),
            onProgress: (chunk, bytes, total) => {
                if (this.#link !== link) return;
                send.note(transfer.pieces[chunk], 'direct', bytes, total);
                this.onProgress();
            },
        });
        if (!link) return;
        this.#opening = link;
        link.opened.then((isOpen) => {
            if (isOpen && this.#opening === link) this.#opened(link);
        });
        link.over.then(() => this.#ended(link));
    }

    #opened(link) {
        const { transfer } = this;
        this.#opening = null;
        this.#link = link;
        this.send.isDirect = true;
        // What came over an earlier connection is told now, so the server needn't be asked.
        for (const piece of [...transfer.unsure.values()]) {
            transfer.unsure.delete(piece.chunk);
            if (link.has(piece.chunk)) this.#arrived(piece, 'direct');
            else this.#putBack(piece);
        }
        this.#choice.directOpened();
        this.onChange();
        this.#wake();
        for (let i = 0; i < SEALED_AT_ONCE; i++) this.#carry(link).catch((err) => this.#problem.abort(err));
    }

    async #carry(link) {
        const isGone = () => link.isOver || link.isLeaving;
        const hasMore = () => this.#choice.way === 'direct' && (this.#missing.length > 0 || this.#uploads.size > 0);
        while ((await link.room(this.largest)) && (await this.#until(() => isGone() || hasMore()))) {
            if (isGone()) return;
            if (!hasMore()) continue; // the other one took the last piece just now
            const piece = this.#missing.shift() ?? this.#takeBack();
            const { chunk } = piece;
            this.#carried++;
            this.send.working++;
            try {
                const wasSent = await link.send(chunk, await this.send.seal(piece, this.#stop));
                if (link.has(chunk)) this.#arrived(piece, 'direct');
                else if (!wasSent && !link.rules.unconfirmed.has(chunk)) {
                    // else it may have arrived
                    this.send.stopped(chunk, 'direct');
                    this.#putBack(piece);
                }
            } finally {
                this.#carried--;
                this.send.working--;
            }
        }
    }

    /** The last pieces are taken back from the server, which may need much longer for them. */
    #takeBack() {
        const { piece, stop } = [...this.#uploads.values()].at(-1);
        this.#uploads.delete(piece.chunk);
        this.transfer.tried.delete(piece.chunk); // it isn't sent again because something went wrong
        stop.abort();
        return piece;
    }

    /** Goes on through the server alone. */
    #ended(link) {
        if (this.#opening === link) this.#opening = null;
        else if (this.#link === link) this.#lose(link);
        else return;
        if (this.#refusal) this.#problem.abort(this.#refusal.err);
        this.onChange();
        this.#wake();
    }

    #lose(link) {
        const { transfer, send } = this;
        this.#link = null;
        send.isDirect = false;
        this.#choice.directClosed();
        for (const chunk of link.rules.unconfirmed.keys()) {
            send.stopped(chunk, 'direct');
            if (!transfer.done.has(chunk)) transfer.unsure.set(chunk, transfer.pieces[chunk]);
        }
        this.#askSoon();
    }

    #askSoon() {
        this.#mayAsk = false;
        this.#timers.push(
            setTimeout(() => {
                this.#mayAsk = true;
                this.#wake();
            }, REPORTS),
        );
    }

    /** Asks which of the pieces that were on their way arrived before a connection ended. The others go again. */
    async #findOut() {
        const { unsure, id } = this.transfer;
        while (await this.#until(() => this.#mayAsk && !this.#link && unsure.size > 0)) {
            this.#mayAsk = false;
            // If it can't be asked, sending them again tells what's wrong.
            const { stored = [], received = [] } = await this.account.call('GET', `/transfers/${id}/chunks`).catch(() => ({}));
            const has = (chunk) => [...stored, ...received].some(([first, last]) => first <= chunk && chunk <= last);
            for (const piece of [...unsure.values()].reverse()) {
                unsure.delete(piece.chunk);
                if (has(piece.chunk)) this.#arrived(piece, 'direct');
                else this.#putBack(piece);
            }
        }
    }

    // ─── Now and then ─────────────────────────────────────────────────────

    /** Compares the two ways, and tries again what didn't work before. */
    #look() {
        const { send } = this;
        if (!send.needsDirect) this.#compare();
        else if (send.hopeless && !this.#link) return this.#problem.abort(new ApiError(send.hopeless, "There's no direct connection."));
        if (this.#refusal?.until <= Date.now()) {
            this.#refusal = null;
            this.#choice.serverIsBack();
        }
        this.#connect();
        this.#wake();
    }

    #compare() {
        const { send, connections, destination } = this;
        const link = this.#link;
        const hasMore = this.#missing.length > 0 || this.#uploads.size > 0;
        const isMoving = { server: this.#uploads.size > 0, direct: this.#carried > 0 || (link?.rules.unconfirmed.size ?? 0) > 0 };
        if (this.#choice.way === 'direct' && !hasMore && this.#carried === 0)
            this.#choice.pause(); // confirmations may take a while
        else this.#choice.look({ moved: { server: send.moved.server, direct: link?.left ?? 0 }, isMoving, left: send.size * (1 - send.progress) });
        if (!link) return;
        if (!hasMore && link.stalled >= LAST_PIECES && !this.#refusal) return this.#finishThroughServer();
        // The slower way isn't waited for: the server takes the pieces that are still with it.
        this.#ending = this.#choice.way === 'server' && !hasMore ? this.#ending + 1 : 0;
        const isLeft = this.#choice.gaveUpDirect && !isMoving.direct;
        if (this.#choice.gaveUpDirect && (isLeft || this.#ending > 0)) connections.wasSlow(destination);
        else if (this.#ending < 2) return;
        this.#finishThroughServer();
    }

    #finishThroughServer() {
        this.#isEnding = true;
        this.#link.close();
    }

    #leave() {
        const link = this.#link ?? this.#opening;
        this.#opening = null;
        if (this.#link) this.#lose(link);
        this.#timers.forEach((timer) => clearInterval(timer));
        const isGivenUp = this.signal.aborted && this.signal.reason !== AGAIN;
        if (isGivenUp) link?.drop();
        else link?.close(); // what's on its way may still arrive
    }
}

/** AbortSignal.any, for browsers without it. */
function anyOf(...signals) {
    if (AbortSignal.any) return AbortSignal.any(signals);
    const any = new AbortController();
    for (const signal of signals) {
        if (signal.aborted) any.abort(signal.reason);
        signal.addEventListener('abort', () => any.abort(signal.reason), { once: true });
    }
    return any.signal;
}
