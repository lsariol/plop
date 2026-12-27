// Direct connections: a transfer's sealed chunks go straight to the account's other device, without the server.
//
// Each attempt is one connection, for one transfer. It never fails with an error: it's over at some point, and
// says why and which chunks arrived. Whatever didn't goes through the server.

import { b64, randomBytes, unb64 } from './bytes.js';
import {
    answerIsSigned, isDescription, isUsableCandidate, offerIsSigned, signAnswer, signOffer, usable,
} from './direct-descriptions.js';
import { LONGEST_MESSAGE, PART_HEADER, PartWriter, Violation, endMessage, gotMessage, haveMessages, readMessage } from './direct-messages.js';
import { Arrivals, Confirmations } from './direct-rules.js';

/** The channel's name, which has the version of what's said on it. */
const CHANNEL = 'plop/1';
/** Bytes handed to the browser that haven't left. More doesn't make it faster, and takes memory. */
const MOST_UNSENT = 4 * 1024 * 1024;
/** Below this, a message would hardly hold more than its header. */
const SHORTEST_MESSAGE = 1024;

const OPENS_WITHIN = 5_000;
/** How long the last messages may take to arrive when a connection is closed. */
const LAST_WORDS = 1_000;
const LOOK_EVERY = 1_000;
/** So many looks in a row at which nothing had moved, though chunks wait to be confirmed, end a connection. */
const MOST_STALLED = 30;
/** And so many when the browser doubts that the other device is still there. A busy connection can look like that for a while. */
const MOST_SILENT = 3;

const MOST_STUN = 4;
const MOST_CANDIDATES = 32;
/** Offers that wait to be answered, over all transfers. */
const MOST_WAITING = 8;

const STUN = /^stuns?:(\[[\da-f:]+\]|[\w.-]+)(:\d{1,5})?$/i;

export const canConnect = () => typeof RTCPeerConnection === 'function';

/** Thrown inside an attempt that's over, to leave whatever it was doing. */
const OVER = new Error('direct: the attempt is over.');

/**
 * One attempt at a connection. `over` tells why it ended:
 *
 * - "closed" by this device, "ended" by the other one, "replaced" by a newer offer, or "untrusted"
 * - "not_opened" in time, or "declined" by the destination
 * - "broken" later, or "stalled" without a confirmation
 * - "refused": a description wasn't signed as it must be, or an offer was used before
 * - "violation" of a rule by the other device, or "failed" in this browser; both have an `error`
 */
class Attempt {
    #over;
    #opened;
    #isOver = false;
    #leaving = null; // why it's being closed
    #deadline;
    #farewell;
    #waiting = []; // what waits for something to change
    #heardEnd = false;
    #mayAddCandidates = false; // once the other device's description was checked and set
    #candidates = [];
    #candidateCount = 0;
    #looking;
    #heard = 0; // messages
    #before = { heard: 0, left: 0 }; // at the last look
    #silent = 0; // looks in a row at which the other device seemed gone
    #stalled = 0; // and at which it seemed to do nothing
    handed = 0; // bytes given to the browser

    constructor({ ids, device, stun = [], isTrusted, signal, onOver, opensWithin = OPENS_WITHIN, onProgress = () => {} }) {
        Object.assign(this, { ids, device, stun, isTrusted, signal, onOver, onProgress });
        this.isOpen = false;
        this.isKnown = false; // to the other device
        /** Whether it opened: settled as soon as that's known. */
        this.opened = new Promise((resolve) => { this.#opened = resolve; });
        /** How it ended: {why, error, opened, confirmed}, with the chunks the destination confirmed on this connection. */
        this.over = new Promise((resolve) => { this.#over = resolve; });
        this.#deadline = setTimeout(() => this.finish('not_opened'), opensWithin);
    }

    get isOver() { return this.#isOver; }
    get isLeaving() { return this.#leaving !== null; }

    // ─── Ending ───────────────────────────────────────────────────────────

    /** Ends it once what was said has arrived, which takes a second at most. Returns `over`. */
    close(why = 'closed') {
        if (this.#isOver || this.isLeaving) return this.over;
        if (!this.isOpen) return this.drop(why);
        this.#leaving = why;
        this.wake();
        this.#farewell = setTimeout(() => this.finish(why), LAST_WORDS);
        try {
            this.channel.send(endMessage());
            this.channel.close(); // it sends what's waiting first
        } catch {
            this.finish(why); // it had just broken
        }
        return this.over;
    }

    /** Ends it at once, as when the other device isn't trusted any more. Returns `over`. */
    drop(why = 'closed') {
        this.finish(why);
        return this.over;
    }

    finish(why, error) {
        if (this.#isOver) return;
        this.#isOver = true;
        clearTimeout(this.#deadline);
        clearTimeout(this.#farewell);
        clearInterval(this.#looking);
        // Else the other device would wait for the time limit.
        if (!this.isOpen && this.isKnown && !this.#heardEnd && this.isTrusted()) this.signal({ kind: 'end', data: null });
        this.connection?.close();
        const opened = this.isOpen;
        this.isOpen = false;
        this.#candidates = [];
        this.wake();
        this.#opened(opened);
        this.onOver();
        this.#over({ why: this.#leaving ?? why, error, opened, confirmed: [...this.rules.confirmed] });
    }

    /** Runs a part of it. A rule that was broken ends it, and so does whatever else goes wrong. */
    async run(act) {
        try {
            return await act();
        } catch (err) {
            this.#fail(err);
            return false;
        }
    }

    #fail(err) {
        if (err !== OVER) this.finish(err instanceof Violation ? 'violation' : 'failed', err);
    }

    /** Waits for something, and leaves if the attempt is over by then. */
    async step(promise) {
        const value = await promise;
        if (this.#isOver) throw OVER;
        return value;
    }

    /** Nothing is told to a device that isn't trusted at that moment. */
    checkTrust() {
        if (this.isTrusted()) return true;
        this.drop('untrusted');
        return false;
    }

    // ─── Finding each other ───────────────────────────────────────────────

    connect() {
        const urls = this.stun.filter((url) => STUN.test(url)).slice(0, MOST_STUN);
        const connection = new RTCPeerConnection({ iceServers: urls.length > 0 ? [{ urls }] : [] });
        this.connection = connection;
        connection.onicecandidate = ({ candidate }) => {
            if (isUsableCandidate(candidate)) this.tell('candidate', candidate.toJSON());
        };
        connection.onconnectionstatechange = () => {
            const state = connection.connectionState;
            if (state === 'failed' || state === 'closed') this.#lose();
        };
        return connection;
    }

    #lose() {
        this.finish(this.isOpen ? 'broken' : 'not_opened');
    }

    /** Every signal goes through here, since each may tell where this device is. */
    tell(kind, data, sig) {
        if (this.#isOver || !this.checkTrust()) return;
        this.isKnown = true;
        this.signal({ kind, data, sig });
    }

    /** Takes a signal from the other device, or from a server that pretends. */
    take({ kind, data, sig }) {
        if (this.#isOver || this.isOpen) return;
        if (kind === 'end') {
            this.#heardEnd = true;
            this.finish(this.whenTurnedAway);
        } else if (kind === 'answer') this.takeAnswer(data, sig);
        else if (kind === 'candidate' && isUsableCandidate(data) && this.#candidateCount < MOST_CANDIDATES) {
            this.#candidateCount++;
            if (this.#mayAddCandidates) this.#add(data);
            else this.#candidates.push(data);
        }
    }

    takeAnswer() {} // only the sender gets one
    whenTurnedAway = 'not_opened';

    /** From here on, the other device's candidates are looked at. */
    addCandidates() {
        this.#mayAddCandidates = true;
        this.#candidates.splice(0).forEach((candidate) => this.#add(candidate));
    }

    #add({ candidate, sdpMid = null, sdpMLineIndex = null, usernameFragment = null }) {
        const place = sdpMid === null && sdpMLineIndex === null ? 0 : sdpMLineIndex;
        this.connection.addIceCandidate({ candidate, sdpMid, sdpMLineIndex: place, usernameFragment })
            .catch((err) => { if (!this.#isOver) console.debug("direct: an address can't be used", err); });
    }

    // ─── The channel ──────────────────────────────────────────────────────

    useChannel(channel) {
        this.channel = channel;
        channel.binaryType = 'arraybuffer';
        channel.bufferedAmountLowThreshold = MOST_UNSENT / 2;
        channel.onbufferedamountlow = () => this.wake();
        channel.onmessage = ({ data }) => {
            if (this.#isOver) return;
            this.#heard++;
            try {
                const message = readMessage(data);
                if (message.kind === 'end') this.finish('ended');
                else this.hear(message);
            } catch (err) {
                this.#fail(err);
            }
        };
        channel.onclose = () => this.#lose();
        const begin = () => this.run(async () => {
            const most = Math.min(this.connection.sctp?.maxMessageSize ?? LONGEST_MESSAGE, LONGEST_MESSAGE);
            if (most < SHORTEST_MESSAGE) throw new Violation('a limit too small for any chunk');
            this.longest = most;
            this.onChannel();
        });
        if (channel.readyState === 'open') begin();
        else channel.onopen = begin;
    }

    open() {
        if (this.isOpen || this.#isOver) return;
        this.isOpen = true;
        clearTimeout(this.#deadline);
        this.#looking = setInterval(() => this.#look(), LOOK_EVERY);
        this.#opened(true);
        this.wake();
    }

    /** Whether the other device has something to do. */
    get waits() { return false; }

    /** Looks in a row, one a second, at which nothing moved though the other device has something to do. */
    get stalled() { return this.#stalled; }

    /** Bytes that left. */
    get left() { return this.handed - (this.channel?.bufferedAmount ?? 0); }

    /** Ends it if nothing moves for too long. It counts looks instead of time, since a phone that slept missed nothing. */
    #look() {
        const now = { heard: this.#heard, left: this.left };
        const moved = now.heard > this.#before.heard || now.left > this.#before.left;
        this.#before = now;
        this.#silent = !moved && this.connection.connectionState === 'disconnected' ? this.#silent + 1 : 0;
        this.#stalled = !moved && this.waits ? this.#stalled + 1 : 0;
        if (this.#silent >= MOST_SILENT) this.#lose();
        else if (this.#stalled >= MOST_STALLED) this.close('stalled');
        else this.wake(); // in case the browser forgot to say that there's room
    }

    /** Has everything that waits look again. */
    wake() {
        this.#waiting.splice(0).forEach((look) => look());
    }

    /** Waits until something is so, and returns false if the attempt ends before. */
    async until(isSo) {
        while (!this.#isOver && !this.isLeaving && !isSo()) await new Promise((resolve) => { this.#waiting.push(resolve); });
        return !this.#isOver && !this.isLeaving;
    }
}

/** The sender's end. */
class Sending extends Attempt {
    whenTurnedAway = 'declined';
    #offer;
    #isAnswered = false;
    #turn = Promise.resolve();
    #writer;

    constructor({ identity, chunks, onConfirmed = () => {}, ...more }) {
        super(more);
        Object.assign(this, { identity, onConfirmed, rules: new Confirmations(chunks) });
        this.run(() => this.#begin());
    }

    /** Whether the destination has a chunk, as far as it said. */
    has(chunk) {
        return this.rules.has.has(chunk);
    }

    /** Whether the destination has all of them. */
    get isDone() {
        return this.rules.has.size === this.rules.chunks;
    }

    async #begin() {
        await null; // whoever began this gets to know it first
        if (this.isOver || !this.checkTrust()) return;
        const connection = this.connect();
        connection.ondatachannel = () => this.finish('violation', new Violation('another channel'));
        this.useChannel(connection.createDataChannel(CHANNEL));
        const { sdp } = await this.step(connection.createOffer());
        const sig = await this.step(signOffer(this.identity, this.ids, sdp));
        this.#offer = sdp;
        this.tell('offer', sdp, sig); // the candidates follow, since the browser looks for them only now
        await this.step(connection.setLocalDescription({ type: 'offer', sdp }));
    }

    /** Only the first answer counts. */
    takeAnswer(sdp, sig) {
        if (!this.#offer || this.#isAnswered) return;
        this.#isAnswered = true;
        this.run(async () => {
            const isSigned = isDescription(sdp) && await this.step(answerIsSigned(this.device.sign_pub, this.ids, this.#offer, sdp, sig));
            const description = isSigned && usable(sdp);
            if (!description) return this.finish('refused');
            await this.step(this.connection.setRemoteDescription({ type: 'answer', sdp: description }));
            this.addCandidates();
        });
    }

    onChannel() {
        this.#writer = new PartWriter(this.longest);
        if (this.rules.isTold) this.open(); // else once it said what it has
    }

    hear(message) {
        const { confirmed } = this.rules;
        const before = confirmed.length;
        this.rules.hear(message);
        if (this.#writer) this.open();
        this.wake();
        if (confirmed.length > before) this.onConfirmed(message.chunk);
    }

    get waits() {
        return this.rules.unconfirmed.size > 0 || this.channel.bufferedAmount > 0;
    }

    /**
     * Sends a sealed chunk, after those before it and once there's room. Returns true when all of it was handed
     * to the browser or the destination had it already, and false if the connection was over before that.
     */
    send(chunk, sealed) {
        this.#turn = this.#turn.then(() => this.run(() => this.#send(chunk, sealed)));
        return this.#turn;
    }

    /** Waits until a chunk of so many sealed bytes can be sent, so that it needn't be read before. Returns false if it's over. */
    room(size) {
        return this.until(() => this.isOpen && this.rules.unconfirmed.hasRoom(size));
    }

    /** Waits until everything that was sent is confirmed. Returns false if it's over before that. */
    allConfirmed() {
        return this.until(() => this.isOpen && this.rules.unconfirmed.size === 0);
    }

    async #send(chunk, sealed) {
        if (!await this.room(sealed.length) || !this.checkTrust()) return false;
        if (this.has(chunk)) return true;
        const { channel } = this;
        const { most } = this.#writer;
        for (let offset = 0; offset < sealed.length; offset += most) {
            const bytes = sealed.subarray(offset, offset + most);
            const hasRoom = () => channel.bufferedAmount + PART_HEADER + bytes.length <= MOST_UNSENT;
            if (!hasRoom() && !await this.until(hasRoom)) return false;
            const sent = offset + bytes.length;
            if (sent === sealed.length) this.rules.sent(chunk, sealed.length);
            try {
                channel.send(this.#writer.write(chunk, offset, sealed.length, bytes));
            } catch {
                this.finish('broken'); // the browser hasn't said so yet
                return false;
            }
            this.handed += PART_HEADER + bytes.length;
            this.onProgress(chunk, sent, sealed.length);
        }
        return true;
    }
}

/** The destination's end. */
class Receiving extends Attempt {
    constructor({ identity, offer, claimSession, pieces, have, onVerified, onChunk, ...more }) {
        super(more);
        Object.assign(this, { identity, onChunk, rules: new Arrivals(pieces, have) });
        this.run(() => this.#begin(offer, claimSession, onVerified));
    }

    async #begin({ data: offer, sig, candidates }, claimSession, onVerified) {
        await null; // whoever began this gets to know it first
        candidates.forEach((data) => this.take({ kind: 'candidate', data }));
        const description = await this.step(checkedOffer(this.device, this.ids, offer, sig, claimSession));
        if (!description) return this.finish('refused');
        this.isKnown = true;
        onVerified();
        if (!this.checkTrust()) return;

        const connection = this.connect();
        connection.ondatachannel = ({ channel }) => {
            const { label, ordered, maxRetransmits, maxPacketLifeTime } = channel;
            const isRight = !this.channel && label === CHANNEL && ordered && maxRetransmits === null && maxPacketLifeTime === null;
            if (isRight) this.useChannel(channel);
            else this.finish('violation', new Violation('another channel'));
        };
        await this.step(connection.setRemoteDescription({ type: 'offer', sdp: description }));
        const { sdp } = await this.step(connection.createAnswer());
        this.tell('answer', sdp, await this.step(signAnswer(this.identity, this.ids, offer, sdp)));
        await this.step(connection.setLocalDescription({ type: 'answer', sdp }));
        this.addCandidates();
    }

    onChannel() {
        if (!this.checkTrust()) return;
        haveMessages(this.rules.ranges, this.longest).forEach((message) => this.channel.send(message));
        this.open();
    }

    hear(message) {
        if (this.isLeaving) return;
        if (!this.isOpen) throw new Violation('a chunk before it could know what is here');
        const { chunk, received, total, sealed, again } = this.rules.hear(message);
        this.onProgress(chunk, received, total);
        if (again) this.#confirm(chunk);
        else if (sealed) this.onChunk(chunk, sealed);
    }

    /** Says that a chunk is safely stored here, whichever way it came. Until then the sender may only send a few more. */
    got(chunk) {
        const isAwaited = this.rules.store(chunk);
        if (!isAwaited || !this.isOpen || this.isLeaving || !this.checkTrust()) return;
        this.rules.confirmed.push(chunk);
        this.#confirm(chunk);
    }

    #confirm(chunk) {
        try {
            this.channel.send(gotMessage(chunk));
        } catch {
            this.finish('broken'); // the browser hasn't said so yet
        }
    }
}

/** What an offer may be used as, or false. A session is claimed only once it's signed, so a server can't use one up, nor fill the list of them. */
async function checkedOffer(sender, ids, offer, sig, claimSession) {
    const isSigned = isDescription(offer) && await offerIsSigned(sender.sign_pub, ids, offer, sig);
    const description = isSigned && usable(offer);
    return description && await claimSession(ids.session) && description;
}

/**
 * Makes and answers offers, and passes the signals on to where they belong. `account` has this account's `id` and
 * this device's `identity`, and `signal` sends a message to the server. Dispatches "offer" with {transfer, from}
 * when a device offers a connection. Nothing of that offer has been checked.
 */
export class DirectRoute extends EventTarget {
    #attempts = new Map(); // by session
    #waiting = new Map(); // offers and candidates nobody has taken yet, by transfer and session

    constructor({ account, signal }) {
        super();
        Object.assign(this, { account, signal });
    }

    /** Whether an attempt for a transfer is going on. */
    isBusy(transfer) {
        return this.#of(transfer).length > 0;
    }

    #of(transfer) {
        return [...this.#attempts.values()].filter(({ ids }) => ids.transfer === transfer);
    }

    /** Takes a `signal` event from the server. */
    take({ from, to, transfer_id: transfer, session, kind, data, sig }) {
        if (to !== this.account.identity.id || ![from, transfer, session].every((id) => isId(id))) return;
        const attempt = this.#attempts.get(session);
        if (attempt) {
            if (attempt.ids.transfer === transfer && attempt.device.id === from) attempt.take({ kind, data, sig });
            return;
        }
        const key = `${transfer} ${session} ${from}`;
        if (kind === 'end') return this.#waiting.delete(key);
        if (!(kind === 'offer' && isDescription(data)) && !(kind === 'candidate' && isUsableCandidate(data))) return;
        const waiting = this.#waiting.get(key) ?? { transfer, session, from, offer: null, candidates: [] };
        if (kind === 'candidate' && waiting.candidates.length < MOST_CANDIDATES) waiting.candidates.push(data);
        const isNew = kind === 'offer' && !waiting.offer;
        if (isNew) waiting.offer = { data, sig };
        // The sender doesn't wait for longer either.
        if (!this.#waiting.has(key)) setTimeout(() => this.#waiting.delete(key), OPENS_WITHIN);
        this.#waiting.set(key, waiting);
        if (this.#waiting.size > MOST_WAITING) this.#waiting.delete(this.#waiting.keys().next().value);
        if (isNew) this.dispatchEvent(new CustomEvent('offer', { detail: { transfer, from } }));
    }

    /**
     * Offers a transfer's destination a connection. `destination` is a trusted device whose keys were checked, and
     * `isTrusted` says whether it still is. `chunks` is how many the transfer has. `onConfirmed(chunk)` is called for
     * each chunk that's safely there, and `onProgress(chunk, bytes, total)` as one leaves.
     */
    offer({ transfer, destination, ...options }) {
        if (this.isBusy(transfer)) throw new Error('direct: this transfer has an attempt already.');
        const ids = this.#ids(transfer, b64(randomBytes(16)), this.account.identity.id, destination.id);
        return this.#start(Sending, ids, destination, options);
    }

    /**
     * Answers the last offer for a transfer, or returns null if there's none. That tells the sender this device's
     * addresses, so the transfer must have been opened before, which checks its signature, and `sender` must be the
     * trusted device it's from. `isTrusted` says whether it still is. `claimSession(session)` notes for good that
     * this transfer has used a session, and says whether it was new: a server could repeat an old offer.
     * `pieces` are the transfer's, and `have` the chunks that are stored here. `onChunk(chunk, sealed)` gets each
     * one that arrives whole. Call `got` once it's safely stored.
     */
    answer({ transfer, sender, ...options }) {
        const waiting = this.#takeOffer(transfer, sender);
        if (!waiting) return null;
        const { ids, offer, candidates } = waiting;
        // The sender has at most one, so it gave up what it began before.
        const onVerified = () => this.#of(transfer).filter((other) => other.ids !== ids).forEach((other) => other.drop('replaced'));
        return this.#start(Receiving, ids, sender, { ...options, offer: { ...offer, candidates }, onVerified });
    }

    /** Tells the sender that this device won't connect, so it needn't wait. The rest is as for `answer`. */
    async decline({ transfer, sender, isTrusted, claimSession }) {
        const waiting = this.#takeOffer(transfer, sender);
        if (!waiting) return;
        const { ids, offer } = waiting;
        const isValid = await checkedOffer(sender, ids, offer.data, offer.sig, claimSession);
        if (isValid && isTrusted()) this.#signal(ids, sender, { kind: 'end', data: null });
    }

    /** The last offer of a device for a transfer. It's no longer waiting then. */
    #takeOffer(transfer, sender) {
        const waiting = [...this.#waiting].findLast(([, w]) => w.offer && w.transfer === transfer && w.from === sender.id);
        if (!waiting) return null;
        const [key, { session, offer, candidates }] = waiting;
        this.#waiting.delete(key);
        return { ids: this.#ids(transfer, session, sender.id, this.account.identity.id), offer, candidates };
    }

    /** Ends every attempt with a device that isn't trusted any more. */
    checkTrust() {
        [...this.#attempts.values()].forEach((attempt) => attempt.checkTrust());
    }

    /** Ends every attempt, and forgets the offers. */
    close() {
        this.#waiting.clear();
        [...this.#attempts.values()].forEach((attempt) => attempt.close());
    }

    #ids(transfer, session, sender, destination) {
        return { account: this.account.id, transfer, session, sender, destination };
    }

    #start(Side, ids, device, options) {
        const attempt = new Side({
            ...options, ids, device, identity: this.account.identity,
            signal: (what) => this.#signal(ids, device, what),
            onOver: () => this.#attempts.delete(ids.session),
        });
        this.#attempts.set(ids.session, attempt);
        return attempt;
    }

    #signal({ transfer, session }, device, what) {
        this.signal({ type: 'signal', to: device.id, from: this.account.identity.id, transfer_id: transfer, session, ...what });
    }
}

function isId(text) {
    try {
        return unb64(text, 16).length === 16;
    } catch {
        return false;
    }
}
