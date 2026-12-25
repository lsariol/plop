// What each of two devices may say on a direct connection, and when. Whatever breaks a rule is a Violation.

import { mostSealed } from './content.js';
import { Violation } from './direct-messages.js';

/** Chunks that may be sent without the other device having confirmed them, and their bytes: 64 MiB before they're sealed. */
const MOST_UNCONFIRMED = 16;
const MOST_BYTES = MOST_UNCONFIRMED * (4 * 1024 * 1024 + 29);

/**
 * Chunks that wait to be confirmed, by how long each is. A browser can't make the sender wait, so they may all be in
 * the destination's memory.
 */
class Unconfirmed extends Map {
    #bytes = 0;

    /** Whether there's room for one more of this size. One always may wait, however large it is. */
    hasRoom(size) {
        return this.size === 0 || (this.size < MOST_UNCONFIRMED && this.#bytes + size <= MOST_BYTES);
    }

    set(chunk, size) {
        this.#bytes += size;
        return super.set(chunk, size);
    }

    delete(chunk) {
        this.#bytes -= this.get(chunk) ?? 0;
        return super.delete(chunk);
    }
}

/** What the sender hears: which chunks the destination has. */
export class Confirmations {
    has = new Set(); // chunks the destination has, by whatever route
    unconfirmed = new Unconfirmed(); // chunks that were sent whole
    confirmed = []; // chunks it got this way, in the order it said so
    isTold = false; // whether it said what it had at the start
    #ranges = 0;

    constructor(chunks) {
        this.chunks = chunks;
    }

    sent(chunk, size) {
        this.unconfirmed.set(chunk, size);
    }

    /** Takes a "have" or a "got". */
    hear({ kind, ranges, chunk }) {
        if (kind === 'have') return this.#hearHave(ranges);
        if (kind !== 'got') throw new Violation('a message only the sender may send');
        if (!this.unconfirmed.delete(chunk)) throw new Violation("a confirmation of a chunk it wasn't sent");
        this.confirmed.push(chunk);
        this.has.add(chunk);
    }

    #hearHave(ranges) {
        if (this.confirmed.length > 0) throw new Violation('what it has, long after the start');
        if (this.isTold && ranges.length === 0) throw new Violation('an empty list after another');
        this.#ranges += ranges.length;
        if (this.#ranges > this.chunks) throw new Violation('more ranges than the transfer has chunks');
        let before = -2;
        for (const [first, last] of ranges) {
            if (first > last || last >= this.chunks) throw new Violation("chunks the transfer doesn't have");
            if (first <= before + 1) throw new Violation("ranges that don't rise");
            before = last;
        }
        for (const [first, last] of ranges) {
            for (let n = first; n <= last; n++) this.has.add(n);
        }
        this.isTold = true;
    }
}

/** What the destination hears: chunks, part by part. */
export class Arrivals {
    unconfirmed = new Unconfirmed(); // chunks that arrived whole
    confirmed = []; // chunks the sender was told are stored here
    #had; // chunks that are stored here, by whatever route
    #current = null; // the chunk that's arriving

    constructor(pieces, have) {
        this.pieces = pieces;
        this.#had = new Set(have);
    }

    /** What's stored here, as lists of [first, last]. */
    get ranges() {
        const ranges = [];
        for (const n of [...this.#had].sort((a, b) => a - b)) {
            if (ranges.at(-1)?.[1] === n - 1) ranges.at(-1)[1] = n;
            else ranges.push([n, n]);
        }
        return ranges;
    }

    /** Takes a part. Returns how far its chunk is, with `sealed` once that's whole, or `again` if it was stored here before. */
    hear({ kind, chunk, offset, total, bytes }) {
        if (kind !== 'part') throw new Violation('a message only the destination may send');
        const current = this.#current ??= this.#begin(chunk, total);
        if (current.chunk !== chunk || current.total !== total || current.received !== offset) throw new Violation("a part that doesn't follow the last one");
        if (bytes.length > total - offset) throw new Violation('more of a chunk than it has');
        current.sealed?.set(bytes, offset);
        current.received += bytes.length;
        const arrived = { chunk, received: current.received, total };
        if (current.received < total) return arrived;
        this.#current = null;
        if (this.#had.has(chunk)) return { ...arrived, again: true };
        this.unconfirmed.set(chunk, total);
        return { ...arrived, sealed: current.sealed };
    }

    #begin(chunk, total) {
        const piece = this.pieces[chunk];
        if (!piece) throw new Violation("a chunk the transfer doesn't have");
        if (total > mostSealed(piece)) throw new Violation("a chunk that's too large");
        if (this.unconfirmed.has(chunk)) throw new Violation('a chunk it had just sent');
        const isHere = this.#had.has(chunk);
        if (!isHere && !this.unconfirmed.hasRoom(total)) throw new Violation('more chunks than may wait to be confirmed');
        return { chunk, total, received: 0, sealed: isHere ? null : new Uint8Array(total) };
    }

    /** Takes note that a chunk is stored here. Returns whether the sender waits to hear that. */
    store(chunk) {
        this.#had.add(chunk);
        return this.unconfirmed.delete(chunk);
    }
}
