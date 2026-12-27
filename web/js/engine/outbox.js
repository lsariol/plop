// Everything this device sends, from the first byte to the other device's signed receipt.

import * as database from './database.js';
import { ApiError, putChunk } from './api.js';
import { b64, randomBytes, sha256, unb64 } from './bytes.js';
import { AGAIN, CHUNKS_AT_ONCE, Carrying } from './carrying.js';
import {
    CHUNK_SIZE,
    Sealer,
    bytesToSend,
    encodePiece,
    fileDigest,
    mostSealed,
    mostSealedBytes,
    piecesOf,
    receiptIsValid,
    sealKey,
    signTransfer,
    worthCompressing,
} from './content.js';
import { needsDirect } from './destinations.js';
import { Lane } from './lane.js';
import { Pace } from './pace.js';
import { routeOf } from './route-choice.js';
import { SMALL } from './slots.js';
import { titleOf } from './summary.js';

/** Of the chunks on their way to the server at once, over all sends, how many more small sends may have. Each takes about 12 MB of memory. */
const MORE_FOR_SMALL = 2;
const FIRST_WAIT = 1_000;
const LONGEST_WAIT = 30_000;
/** After sleeping, an upload that hasn't moved for this long won't move again. */
const STUCK = 10_000;
const ASK_EVERY = 3 * 60_000;
const JUST_ASKED = 3_000;
/** How long the server may not know yet what a destination said it has, and how long it isn't asked meanwhile. */
const NOT_TOLD = 60_000;
const FIRST_LOOK = 250;
const LONGEST_LOOK = 2_000;
const KEEP_FINISHED = 7 * 24 * 3600_000;

const UNFINISHED = ['sending', 'ready'];
const ENDED = ['delivered', 'canceled', 'expired', 'failed'];

/** What of a record a receipt for its transfer is checked against. */
const addressOf = ({ transfer, destination, destinationName, keyNo, destSignPub, manifestHash }) => ({
    transfer,
    destination,
    destinationName,
    keyNo,
    destSignPub,
    manifestHash,
});

/** Whether trouble with the server goes away by itself, or once the person signs in again. */
const passes = (err) => err.temporary || err.name === 'AbortError' || ['signed_out', 'client_too_old'].includes(err.code);
/** The same for a send: once some of it is there, a full server is no reason to give that up. */
const sendPasses = (err, send) => passes(err) || (err.code === 'quota_full' && send.transfer?.done.size + send.transfer?.unsure.size > 0);

const lockName = (key) => `plop-send-${key}`;

const lane = new Lane(CHUNKS_AT_ONCE, { kept: MORE_FOR_SMALL });

/** One send. `record` is what's stored: 'sending', 'ready', 'delivered', 'canceled', 'expired' or 'failed'. Files are only held in memory. */
class Send {
    trouble = null; // why it isn't getting on right now
    holdup = null; // what the server said when it took no more for now
    step = 'preparing'; // what it's at, as long as nothing is in the way
    working = 0; // pieces being read, sealed or sent
    isDirect = false; // whether there's a direct connection for it right now
    moved = { server: 0, direct: 0 }; // bytes that went over the network each way, also in vain
    transfer = null; // its keys, pieces and progress, once prepared
    spoiled = null; // the file that changed or couldn't be read
    #uploaded = 0; // bytes of the pieces that are there
    #underway = new Map(); // by chunk being sent, which way, how much of its piece has left, and how many sealed bytes
    #pace = new Pace();

    constructor(account, record, content = null) {
        Object.assign(this, { account, record, content });
    }

    get key() {
        return this.record.key;
    }
    get state() {
        return this.record.state;
    }
    get size() {
        return this.record.size;
    }
    get unfinished() {
        return UNFINISHED.includes(this.state);
    }

    get isPaused() {
        return this.state === 'sending' && Boolean(this.record.paused);
    }

    /** Whether it can be sent again as it is. */
    get canRetry() {
        return Boolean(this.content);
    }

    /** Whether it can go to another device instead. What's moved can't: it's deleted here once it arrived where it was meant to. */
    get canRedirect() {
        return this.canRetry && !this.record.item && this.state !== 'delivered';
    }

    /** The devices that turned out to have it besides the one it went to last. */
    get alsoReceivedBy() {
        return (this.record.alsoReceivedBy ?? []).filter(({ id }) => id !== this.record.destination).map(({ name }) => name);
    }

    /** What it's at: "preparing", "waiting", "connecting", "moving", "finishing", "waiting_for_device" or "paused", or null once it's over. */
    get stage() {
        if (this.state === 'ready') return 'waiting_for_device';
        if (this.state !== 'sending') return null;
        if (this.isPaused) return 'paused';
        if (this.trouble || (this.step === 'moving' && this.working === 0 && !this.isDirect)) return 'waiting';
        return this.step;
    }

    /** Bytes a second over the network, and the seconds that are left. Null while nobody knows. */
    get pace() {
        return this.stage === 'moving' ? this.#pace.look(this.size - this.#there) : { speed: null, secondsLeft: null };
    }

    /** Whether it's more than the server keeps, so that it can only go directly. */
    get needsDirect() {
        return Boolean(this.content) && needsDirect(this.account, this.transfer?.request.bytes ?? bytesToSend(this.content.files));
    }

    /** Whether it's stuck until there's a direct connection. */
    get waitsForDirect() {
        return this.stage === 'waiting' && !this.trouble && this.step === 'moving' && this.needsDirect;
    }

    /** Why there's no use in waiting for a direct connection any longer, if so. It may take as long as things wait on the server. */
    get hopeless() {
        const { account, record } = this;
        const device = account.device(record.destination);
        if (device && !device.capabilities?.direct) return 'direct_off';
        const holds = account.info?.policy.hold_seconds;
        return holds && Date.now() - record.at >= holds * 1000 ? 'no_direct' : null;
    }

    /** Whether it moves on a line so slow that its pieces barely make it. */
    get isSlow() {
        return this.stage === 'moving' && !this.isDirect && lane.isSlow;
    }

    /** How it got there: by which route, what compression saved, how many pieces had to be sent again, and the last problem on the way. */
    get how() {
        if (!this.transfer) return this.record.how;
        const { pieces, tried, done, confirmed, repeated, problem } = this.transfer;
        const saved = [...tried].reduce((sum, [chunk, less]) => sum + (done.has(chunk) ? less : 0), 0);
        const directBytes = [...confirmed].reduce((sum, chunk) => sum + pieces[chunk].length, 0);
        return { ...routeOf({ pieces, directBytes, serverBytes: this.#uploaded - directBytes, isDirect: this.isDirect }), saved, repeated, problem };
    }

    /** Bytes of its files that are there, or have left at least. */
    get #there() {
        return [...this.#underway.values()].reduce((sum, { done }) => sum + done, this.#uploaded);
    }

    /** How much of each file is there, in bytes. */
    get filesDone() {
        const done = this.content.files.map((file) => (this.state === 'sending' ? 0 : file.size));
        if (this.state !== 'sending') return done;
        for (const { chunk, file, length } of this.transfer?.pieces ?? []) {
            done[file] += this.transfer.done.has(chunk) ? length : Math.min(this.#underway.get(chunk)?.done ?? 0, length - 1); // it's done only once it's known to be there
        }
        return done;
    }

    /** How much was sent, from 0 to 1. */
    get progress() {
        if (this.state !== 'sending') return 1;
        if (!this.transfer) return 0;
        return this.size === 0 ? 0 : Math.min(1, this.#there / this.size);
    }

    /** Seals everything but the files, for one transfer to one device. If it's stopped meanwhile, nothing of that counts. */
    async prepare(destination, { mayBeDirect, signal }) {
        const { account } = this;
        const { text, tags, files } = this.content;
        const manifest = { v: 1, created_at: Math.floor(Date.now() / 1000), tags, chunk_size: CHUNK_SIZE };
        if (text) manifest.text = text;
        manifest.files = files.map((f) => ({
            name: f.name,
            size: f.size,
            type: f.type || undefined,
            modified_at: Math.floor(f.lastModified / 1000),
        }));
        const id = b64(randomBytes(16));
        const contentKey = randomBytes(32);
        const route = { account: account.id, transfer: id, sender: account.me, destination: destination.id, keyNo: destination.key_no };
        const sealer = await Sealer.create(id, contentKey);
        const sealedKey = await sealKey(route, unb64(destination.enc_pub, 32), contentKey);
        const sealedManifest = await sealer.sealJSON('manifest', manifest);
        const pieces = piecesOf(manifest);
        const signature = b64(await signTransfer(route, account.identity, sealedKey, sealedManifest));
        const manifestHash = b64(await sha256(sealedManifest));
        signal.throwIfAborted();
        this.transfer = {
            id,
            sealer,
            pieces,
            hashes: [],
            created: false,
            done: new Set(), // chunks that are there: on the server, or safely on the destination
            confirmed: new Set(), // those of them the destination said it has. The server may not know yet
            unsure: new Map(), // pieces by chunk that were lost with a direct connection, or arrived just before
            tried: new Map(),
            repeated: 0,
            problem: null,
            compress: files.map((f) => worthCompressing(f) && destination.capabilities.codecs.includes('gzip') && 'CompressionStream' in window),
            request: {
                id,
                destination_id: destination.id,
                key_no: destination.key_no,
                sealed_key: b64(sealedKey),
                sealed_manifest: b64(sealedManifest),
                signature,
                chunks: pieces.length,
                bytes: mostSealedBytes(pieces),
                direct: mayBeDirect,
            },
        };
        this.#count();
        Object.assign(this.record, {
            transfer: id,
            keyNo: destination.key_no,
            destSignPub: destination.sign_pub,
            manifestHash,
        });
        this.transfer.address = addressOf(this.record);
    }

    #count() {
        this.#uploaded = this.transfer.pieces.reduce((sum, p) => sum + (this.transfer.done.has(p.chunk) ? p.length : 0), 0);
    }

    /** Takes over which chunks the server knows of. */
    setDone(chunks) {
        const { transfer } = this;
        transfer.done = new Set([...chunks, ...transfer.confirmed]);
        for (const chunk of transfer.done) if (transfer.unsure.delete(chunk)) transfer.confirmed.add(chunk);
        this.#count();
    }

    setMissing(chunks) {
        for (const chunk of chunks) [this.transfer.done, this.transfer.confirmed].forEach((there) => there.delete(chunk));
        this.#count();
    }

    /** Reads and seals one piece of a file. */
    async seal(piece, signal) {
        const { transfer } = this;
        const { sealer, hashes, compress, tried } = transfer;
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
        const sealed = await sealer.seal('chunk', await encodePiece(data, compress[piece.file]), piece);
        signal.throwIfAborted();
        if (tried.has(piece.chunk)) transfer.repeated++;
        tried.set(piece.chunk, mostSealed(piece) - sealed.length);
        return sealed;
    }

    /** Has the server take a piece. */
    async upload(piece, signal, onProgress) {
        const { chunk } = piece;
        const sealed = await this.seal(piece, signal);
        const digest = await sha256(sealed);
        signal.throwIfAborted();
        const onSent = (part) => {
            this.note(piece, 'server', part * sealed.length, sealed.length);
            onProgress();
        };
        try {
            const since = Date.now();
            await this.account.watch(putChunk(this.transfer.id, chunk, sealed, digest, { signal, onProgress: onSent, patience: lane.patience }));
            signal.throwIfAborted();
            lane.arrived(sealed.length, Date.now() - since);
            onSent(1);
        } finally {
            this.stopped(chunk, 'server');
        }
    }

    /** Takes note of how many sealed bytes of a piece left, and which way. */
    note(piece, way, sent, total) {
        const before = this.#underway.get(piece.chunk);
        this.moved[way] += sent - (before?.way === way ? before.sent : 0);
        this.#underway.set(piece.chunk, { way, sent, done: (sent / total) * piece.length });
        this.#pace.note(this.moved.server + this.moved.direct, this.#there);
    }

    /** A piece no longer goes this way. */
    stopped(chunk, way) {
        if (this.#underway.get(chunk)?.way === way) this.#underway.delete(chunk);
    }

    /** A piece is there. */
    arrived({ chunk, length }, way) {
        const { done, confirmed } = this.transfer;
        this.#underway.delete(chunk);
        if (done.has(chunk)) return;
        done.add(chunk);
        if (way === 'direct') confirmed.add(chunk);
        this.#uploaded += length;
    }

    /** Its speed is measured anew, as after a pause. */
    startMeasuring() {
        this.#pace.reset();
        this.#pace.note(this.moved.server + this.moved.direct, this.#there);
    }

    /** Splits its files into those that can still be read and those that have to be chosen again. */
    async sortFiles() {
        const readable = [];
        const lost = [];
        for (const file of this.content?.files ?? []) {
            const works =
                file !== this.spoiled &&
                (await file
                    .slice(0, 1)
                    .arrayBuffer()
                    .then(
                        () => true,
                        () => false,
                    ));
            (works ? readable : lost).push(file);
        }
        return { readable, lost };
    }

    async trailer() {
        const { sealer, pieces, hashes } = this.transfer;
        const digests = await Promise.all(
            this.content.files.map((file, i) =>
                fileDigest(
                    file.size,
                    pieces.filter((p) => p.file === i).map((p) => hashes[p.chunk]),
                ),
            ),
        );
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

    constructor(account, connections) {
        super();
        Object.assign(this, { account, connections });
        account.addEventListener('connected', () => this.#catchUp());
        account.addEventListener('transfer', ({ detail }) => this.#onEvent(detail));
        account.addEventListener('change', () => this.#checkDestinations());
        account.addEventListener('forgotten', () => {
            this.#cancels.clear();
            this.#letGo();
        });
        setInterval(() => this.askAll(), ASK_EVERY);
    }

    changed() {
        this.dispatchEvent(new Event('change'));
    }

    /** Whether closing the app now would interrupt a send, also one that's paused: its files are only held here. */
    get busy() {
        return this.sends.some((s) => s.content && s.state === 'sending');
    }

    /** Whether anything is being sent right now. */
    get moving() {
        return this.sends.some((s) => s.content && s.state === 'sending' && !s.isPaused);
    }

    /** Whether files of a failed send are only held here. */
    get holdsFiles() {
        return this.sends.some((s) => s.content?.files.length > 0 && !s.unfinished);
    }

    /** Whether a send was canceled, but the server doesn't know yet. */
    isCanceling(send) {
        return send.state === 'canceled' && [...this.#cancels.values()].some(({ key }) => key === send.key);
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
            if (record.state === 'sending' && !(await isAbandoned(record.key))) continue;
            const send = mine ?? new Send(this.account, record);
            if (mine) mine.record = record;
            else this.sends.push(send);
            if (record.state === 'sending') {
                if (this.#isGivenUp(record.transfer)) {
                    // Plop was closed just as the person canceled it
                    await this.#finish(send, 'canceled', null);
                    continue;
                }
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
        this.#askTakenBack().catch((err) => console.error(err));
        this.#asked = 0;
        this.wake();
    }

    /** Asks about everything that only waits: the event that says it's over can get lost. The rest finds out with its next piece. */
    async askAll() {
        if (this.account.phase !== 'ready' || Date.now() - this.#asked < JUST_ASKED) return;
        this.#asked = Date.now();
        for (const send of this.sends) {
            if (send.state === 'ready' || send.waitsForDirect) await this.#ask(send);
        }
    }

    // ─── Sending ──────────────────────────────────────────────────────────

    /** Sends a message and files to a device. The draft is kept with it, in case it fails. Without room for that it isn't sent. `more` is noted with it. Returns its key. */
    async send(destination, content, more = {}) {
        const record = {
            key: b64(randomBytes(9)),
            at: Date.now(),
            state: 'sending',
            reason: null,
            destination: destination.id,
            destinationName: destination.name,
            title: titleOf(content),
            files: content.files.length,
            size: content.files.reduce((sum, f) => sum + f.size, 0),
            text: content.text,
            tags: content.tags,
            ...more,
        };
        const send = new Send(this.account, record, content);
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
        Object.assign(send.record, { tags, state: 'sending', reason: null, at: Date.now(), ...takenBack(send.record), notSentTo: undefined });
        this.changed();
        this.#start(send);
    }

    /** Sends something to another device instead, only once the server canceled the old transfer, so nothing is sent twice. */
    async redirect(send, { id, name }, tags = send.content?.tags) {
        if (!send.canRedirect) return;
        const cancel = this.#cancelOf(send);
        const isRunning = send.state === 'sending';
        send.transfer = null;
        send.renewed = false;
        send.content = { ...send.content, tags };
        Object.assign(send.record, {
            tags,
            ...takenBack(send.record),
            destination: id,
            destinationName: name,
            state: 'sending',
            reason: null,
            notSentTo: undefined,
            changedAt: Date.now(),
        });
        send.attempt?.abort(AGAIN);
        await this.#save(send, cancel).catch((err) => console.warn("Where a send goes now couldn't be kept", err));
        if (send.isPaused) this.#tellCancels(); // else it does that before it goes on
        if (isRunning) this.wake();
        else this.#start(send);
    }

    /** Leaves a send where it is until the person lets it go on. */
    async pause(send) {
        if (send.state !== 'sending' || send.isPaused || send.record.item) return;
        send.record.paused = true;
        send.attempt?.abort(AGAIN);
        this.wake(); // it may be waiting for a connection
        await this.#save(send);
    }

    async resume(send) {
        if (!send.isPaused) return;
        send.record.paused = false;
        send.goOn?.();
        await this.#save(send);
    }

    #start(send) {
        const { key } = send;
        const run = () =>
            this.#run(send).catch((err) => {
                if (!(err instanceof ApiError)) console.error(err);
                return this.#fail(send, err instanceof ApiError ? err.code : 'fault');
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
            if (send.isPaused) {
                send.trouble = null;
                await new Promise((resolve) => {
                    send.goOn = resolve;
                });
                continue;
            }
            const before = send.transfer?.done.size ?? 0;
            send.attempt = new AbortController();
            const { signal } = send.attempt;
            try {
                await this.#attempt(send, signal);
                return;
            } catch (err) {
                if (send.state !== 'sending') return;
                if (signal.reason === AGAIN) continue;
                if (err.code === 'stale_key' && !send.renewed) {
                    send.renewed = true;
                    send.transfer = null;
                    await account.refresh();
                    continue;
                }
                if (['wrong_state', 'not_found'].includes(err.code) && send.transfer?.created) {
                    await this.#ask(send); // it ended on the server, which knows why
                    if (send.state !== 'sending') return;
                    if (!send.transfer) continue;
                }
                if (!sendPasses(err, send)) {
                    if (!(err instanceof ApiError)) console.error(err);
                    return this.#fail(send, err instanceof ApiError ? err.code : 'fault');
                }
                if (send.transfer && send.transfer.done.size > before) wait = FIRST_WAIT;
                send.trouble = err instanceof ApiError ? err.code : 'unreachable';
                if (send.transfer) send.transfer.problem = send.trouble;
                this.changed();
                const woken = await this.#rest(Math.max(wait, err.retryAfter ?? 0), signal);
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
        signal.throwIfAborted();
        if (!send.transfer) {
            send.step = 'preparing';
            if (!account.canSendTo(record.destination)) throw new ApiError('destination_gone', "That device isn't there any more.");
            const mayBeDirect = send.needsDirect || (send.size > SMALL && this.connections.canReach(record.destination));
            await send.prepare(account.device(record.destination), { mayBeDirect, signal });
            await this.#save(send);
            signal.throwIfAborted();
        }
        send.step = 'connecting';
        const { transfer } = send;
        const path = `/transfers/${transfer.id}`;
        if (transfer.created) {
            const { stored, received } = await account.call('GET', `${path}/chunks`);
            signal.throwIfAborted();
            send.setDone(chunksIn([...stored, ...received]));
            if (send.needsDirect) {
                // nothing else would tell that it's over
                await this.#ask(send);
                signal.throwIfAborted();
                if (send.state !== 'sending') return;
            }
        } else {
            await account.call('POST', '/transfers', transfer.request);
            transfer.created = true;
            // Canceled before the server knew of it, so it has to be told now.
            if (send.state !== 'sending' || send.transfer !== transfer) {
                await this.#noteCancel(send, transfer.address);
                await this.#tellCancels();
            }
        }
        signal.throwIfAborted();
        send.trouble = null;
        this.changed();

        for (;;) {
            send.step = 'moving';
            send.startMeasuring();
            await this.#carry(send, signal);
            send.step = 'finishing';
            this.changed();
            const answer = await this.#complete(send, signal);
            if (!answer) continue;
            if (send.transfer !== transfer) throw signal.reason; // it goes to another device now
            return await this.#apply(send, answer);
        }
    }

    #carry(send, signal) {
        const onProgress = () => {
            send.lastMoved = Date.now();
            this.dispatchEvent(new CustomEvent('progress', { detail: send }));
        };
        const { account, connections } = this;
        return new Carrying({
            send,
            account,
            connections,
            lane,
            signal,
            onProgress,
            onChange: () => this.changed(),
            rest: (ms, stop) => this.#rest(ms, stop),
        }).run();
    }

    /** Tells the server that all of it is there. Returns its answer, or null if something is missing after all. */
    async #complete(send, signal) {
        const { transfer } = send;
        const end = Date.now() + NOT_TOLD;
        for (let wait = FIRST_LOOK; ; wait = Math.min(wait * 2, LONGEST_LOOK)) {
            try {
                return await this.account.call('POST', `/transfers/${transfer.id}/complete`, { sealed_trailer: await send.trailer() });
            } catch (err) {
                if (err.code !== 'missing_chunks') throw err;
                signal.throwIfAborted();
                // The destination has these, but the server hears that from it a moment later.
                const missing = chunksIn(err.missing);
                const isOnlyUntold = missing.every((chunk) => transfer.confirmed.has(chunk));
                if (!isOnlyUntold || Date.now() >= end) {
                    send.setMissing(isOnlyUntold ? missing : missing.filter((chunk) => !transfer.confirmed.has(chunk)));
                    return null;
                }
            }
            await this.#rest(wait, signal);
            signal.throwIfAborted();
        }
    }

    /** Waits, or until the signal says stop, or somebody or something wakes it. Returns whether it was woken. */
    #rest(ms, signal) {
        return new Promise((resolve) => {
            const end = (isWoken) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', stop);
                this.#wakers.delete(wake);
                resolve(isWoken);
            };
            const stop = () => end(false);
            const wake = () => end(true);
            const timer = setTimeout(stop, ms);
            this.#wakers.add(wake);
            signal.addEventListener('abort', stop);
            if (signal.aborted) stop();
        });
    }

    /** The person or the network is back: goes on at once. */
    wake() {
        [...this.#wakers].forEach((wake) => wake());
        const stuck = lane.isSlow ? lane.patience : STUCK;
        for (const send of this.sends) {
            if ((send.working > 0 || send.isDirect) && Date.now() - send.lastMoved > stuck) send.attempt.abort(AGAIN);
        }
        this.askAll();
    }

    // ─── Ending ───────────────────────────────────────────────────────────

    async cancel(send) {
        if (!send.unfinished && !this.#cancels.get(send.record.transfer)?.cutShort) return;
        await this.#finish(send, 'canceled', null, this.#cancelOf(send));
        this.wake(); // if it was waiting for a connection, it's over now
        await this.#tellCancels();
    }

    async #fail(send, reason) {
        await this.#finish(send, 'failed', reason, send.transfer?.created ? this.#cancelOf(send) : null);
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
        this.#letGo();
        await database.clearSends();
    }

    /** Whatever is still at work for a send stops, since nobody sees it any more. */
    #letGo() {
        const { sends } = this;
        this.sends = [];
        for (const send of sends) {
            if (send.state === 'sending') send.record.state = 'canceled';
            send.attempt?.abort();
            send.goOn?.();
        }
        this.changed();
    }

    /** Remembers that the server has to cancel a send's transfer, whatever becomes of the send. `cutShort` if only closing Plop ended it. */
    async #noteCancel(send, more = {}) {
        const record = this.#cancelOf(send, more);
        if (record) await database.saveCancel(record).catch((err) => console.warn('A cancel could not be kept', err));
    }

    /** The same, but leaves it to the caller to store what's returned. */
    #cancelOf(send, more = {}) {
        const record = { ...send.record, ...more, text: '' };
        if (!record.transfer) return null;
        this.#cancels.set(record.transfer, record);
        return record;
    }

    /** Whether the person took a transfer back, and not only closing Plop ended it. */
    #isGivenUp(transfer) {
        const cancel = this.#cancels.get(transfer);
        return Boolean(cancel) && !cancel.cutShort;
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
        if (!this.#telling.has(transfer))
            this.#telling.set(
                transfer,
                this.#tell(transfer).finally(() => this.#telling.delete(transfer)),
            );
        return this.#telling.get(transfer);
    }

    async #tell(transfer) {
        const { account } = this;
        if (!this.#cancels.has(transfer)) return; // told or forgotten meanwhile
        try {
            // The person may have canceled it while it was being asked about.
            const goesOn = (await this.#goesOn(transfer)) && this.#cancels.get(transfer)?.cutShort;
            if (!goesOn) await account.call('POST', `/transfers/${transfer}/cancel`);
        } catch (err) {
            if (passes(err) || !(err instanceof ApiError)) throw err;
            if (err.code === 'wrong_state') await this.#takeEnd(transfer);
        }
        if (this.#cancels.delete(transfer)) await database.removeCancel(transfer);
        this.changed();
    }

    /** Goes on with a send that was all on the server when Plop was closed, instead of canceling it just as the other device takes it. */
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

    /** Has a send stand for an earlier transfer of it again, perhaps to the device it went to before. */
    #takeOver({ record }, { transfer, keyNo, destSignPub, manifestHash, destination, destinationName }) {
        if (destination !== record.destination) record.notSentTo = record.destinationName;
        const earlier = record.takenBack?.filter((address) => address.transfer !== transfer);
        Object.assign(record, { transfer, keyNo, destSignPub, manifestHash, destination, destinationName, takenBack: earlier });
    }

    /** A transfer had ended before it could be canceled. If it was delivered, its row says so, even one taken off the list. */
    async #takeEnd(transfer) {
        const answer = await this.account.call('GET', `/transfers/${transfer}`);
        const record = this.#cancels.get(transfer);
        if (answer.state !== 'delivered' || !record) return;
        let send = this.sends.find((s) => s.key === record.key);
        if (!send) {
            send = new Send(this.account, record);
            this.sends = [...this.sends, send].sort((a, b) => b.record.at - a.record.at);
        }
        this.#takeOver(send, record);
        await this.#apply(send, answer);
    }

    /** Asks about what was taken back from a device: it may have had it all already, and its receipt came later. */
    async #askTakenBack() {
        try {
            for (const send of this.sends) {
                const { state, reason, transfer } = send.record;
                const isUnsure = (['canceled', 'expired'].includes(state) && !['declined', 'forgotten'].includes(reason)) || reason === 'closed';
                if (isUnsure && transfer && !this.#cancels.has(transfer)) await this.#ask(send);
                for (const address of send.record.takenBack ?? []) {
                    if (!this.#cancels.has(address.transfer)) await this.#askWhetherReceived(send, address);
                }
            }
        } catch (err) {
            if (!passes(err)) throw err; // else it asks again once it's connected
        }
    }

    /** Looks whether a device received something that was taken back from it, and then notes that with the send. */
    async #askWhetherReceived(send, address) {
        let hasIt = false;
        try {
            const { state, receipt } = await this.account.call('GET', `/transfers/${address.transfer}`);
            if (state !== 'delivered') return;
            hasIt = await this.#isProven(address, receipt);
        } catch (err) {
            if (err.code !== 'not_found') throw err;
        }
        const { record } = send;
        if (!record.takenBack?.some(({ transfer }) => transfer === address.transfer)) return; // told or taken over meanwhile
        record.takenBack = record.takenBack.filter(({ transfer }) => transfer !== address.transfer);
        if (hasIt) record.alsoReceivedBy = [...(record.alsoReceivedBy ?? []), { id: address.destination, name: address.destinationName }];
        await this.#save(send);
    }

    async #onEvent({ id, state }) {
        for (const send of state === 'delivered' ? this.sends : []) {
            const address = send.record.takenBack?.find(({ transfer }) => transfer === id);
            if (address)
                return this.#askWhetherReceived(send, address).catch((err) => {
                    if (!passes(err)) throw err;
                });
        }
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
            if (err.code !== 'not_found' || send.record.transfer !== transfer) return;
            if (!send.unfinished) {
                send.record.transfer = undefined; // the server knows no more of it, so there's nothing to ask about
                return this.#save(send);
            }
            if (send.state === 'sending') this.#startOver(send);
            else await this.#finish(send, 'expired', 'forgotten');
        }
    }

    /** The server gave up waiting for the rest. All of it is still here, so it becomes a new transfer: now, or when the person lets it go on. */
    #startOver(send) {
        send.transfer = null;
        send.record.transfer = undefined;
        send.attempt?.abort(AGAIN);
        this.changed();
    }

    /** Takes over what the server says about a transfer. A delivery counts only with the device's own receipt. */
    async #apply(send, transfer) {
        const { record } = send;
        if (transfer.state === 'delivered') {
            if (record.state === 'delivered' && !record.reason) return;
            return this.#finish(send, 'delivered', (await this.#isProven(record, transfer.receipt)) ? null : 'unproven');
        }
        if (transfer.state === 'ready' && record.state === 'sending') {
            Object.assign(record, { state: 'ready', paused: false });
            send.goOn?.(); // nothing is left to send, so it doesn't stay in the way of other tabs
            return this.#save(send);
        }
        if (!send.unfinished || !ENDED.includes(transfer.state)) return;
        if (transfer.state === 'expired' && record.state === 'sending' && send.content) return this.#startOver(send);
        await this.#finish(send, transfer.state, transfer.result === 'declined' ? 'declined' : transfer.reason);
    }

    /** Whether a receipt was signed by the device a send went to, for exactly what was sent. */
    async #isProven(record, receipt) {
        const route = {
            account: this.account.id,
            transfer: record.transfer,
            sender: this.account.me,
            destination: record.destination,
            keyNo: record.keyNo,
        };
        try {
            return await receiptIsValid(route, unb64(record.destSignPub, 32), unb64(record.manifestHash, 32), 'delivered', unb64(receipt, 64));
        } catch {
            return false; // it's missing, or isn't even base64
        }
    }

    /** With `cancel`, that the server must be told is stored in the same step. */
    async #finish(send, state, reason, cancel = null) {
        Object.assign(send.record, { state, reason, paused: false, changedAt: Date.now() });
        if (state === 'delivered' && !reason) {
            send.content = null;
            send.record.text = '';
        }
        send.trouble = null;
        send.attempt?.abort();
        send.goOn?.();
        await this.#save(send, cancel).catch((err) => console.warn("How a send ended couldn't be kept", err));
    }

    async #save(send, cancel = null) {
        this.changed();
        send.record.how = send.how;
        send.record.saves = (send.record.saves ?? 0) + 1; // tells which of two tabs' copies is newer
        const isListed = this.sends.includes(send);
        if (isListed && cancel) await database.saveSendAndCancel({ ...send.record }, cancel);
        else if (isListed) await database.saveSend({ ...send.record });
        else if (cancel) await database.saveCancel(cancel);
    }

    /** Stops sending to a device this one no longer trusts. */
    #checkDestinations() {
        const { account } = this;
        if (account.phase !== 'ready' || account.devices.length === 0) return;
        for (const send of this.sends) {
            if (!send.unfinished || account.trusted.has(send.record.destination)) continue;
            this.#finish(send, 'failed', 'destination_revoked', this.#cancelOf(send)).then(() => this.#tellCancels());
        }
    }
}

/** The numbers in lists of [first, last]. */
const chunksIn = (ranges) => ranges.flatMap(([first, last]) => Array.from({ length: last - first + 1 }, (_, i) => first + i));

/** What a record keeps of a transfer that another takes the place of, for as long as its device may still say that it has it. */
function takenBack(record) {
    const { transfer, takenBack: earlier = [] } = record;
    return { transfer: undefined, takenBack: transfer ? [...earlier, addressOf(record)] : earlier };
}

/** Whether no tab is sending this any more. */
async function isAbandoned(key) {
    if (!navigator.locks) return true;
    return navigator.locks.request(lockName(key), { ifAvailable: true }, (lock) => lock !== null);
}
