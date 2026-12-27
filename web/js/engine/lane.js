// How many pieces go one way at once, by how the line takes them: the server gives each only a few minutes.

import { Slots } from './slots.js';

const WHOLE = 4 * 1024 * 1024;
/** What's smaller says too little about the line. */
const ENOUGH = 1024 * 1024;
/** How long a whole piece may take for one more to go at once, and from when on it's one less. In between, the line is slow. */
const QUICK = 60_000;
const TOO_LONG = 120_000;
/** A piece that hasn't moved for this long is stuck, as after the phone slept. After trouble it may take longer, up to the most. */
const STALLED = 45_000;
const MOST_STALLED = 5 * 60_000;

export class Lane {
    #step;
    #isSlow = false;
    #patience = STALLED;

    /** `step` is what one piece takes of the room for `count`. */
    constructor(count, { kept = 0, step = 1 } = {}) {
        this.#step = step;
        this.slots = new Slots(count, { kept, least: step });
    }

    /** Whether the line is so slow that several pieces at once might not make it in time. */
    get isSlow() {
        return this.#isSlow;
    }

    /** How long a piece may stand still. On a slow line the browser may have taken in all of it long before it's there. */
    get patience() {
        return this.#patience;
    }

    /** A piece of so many bytes made it in this time. */
    arrived(bytes, ms) {
        if (bytes < ENOUGH) return;
        const whole = (ms * WHOLE) / bytes;
        if (whole < QUICK) {
            this.slots.count += this.#step;
            this.#isSlow = false;
            this.#patience = STALLED;
        } else {
            this.#isSlow = true;
            if (whole > TOO_LONG) this.slots.count -= this.#step;
        }
    }

    /** A piece didn't make it, or wasn't quick enough for the server. */
    failed({ isTooSlow = false } = {}) {
        this.slots.count = Math.floor(this.slots.count / 2);
        this.#isSlow ||= isTooSlow;
        this.#patience = Math.min(this.#patience * 2, MOST_STALLED);
    }
}
