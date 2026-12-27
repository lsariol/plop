/** How far back it looks. */
const WINDOW = 6_000;
/** Before this long, a speed says nothing. */
const ENOUGH = 2_000;
const BETWEEN_SAMPLES = 250;
/** Numbers that change more often can't be read. */
const BETWEEN_ANSWERS = 500;

/** How fast something moves, smoothed over a few seconds, and when the rest of it will be there. */
export class Pace {
    #samples = []; // {at, moved, done}, oldest first
    #answer = null;

    /** Takes note of how many bytes went over the network so far, and how many of the content's that makes. */
    note(moved, done, now = Date.now()) {
        const last = this.#samples.at(-1);
        if (last && now - last.at < BETWEEN_SAMPLES) return;
        this.#samples.push({ at: now, moved, done });
        while (this.#samples.length > 2 && this.#samples[1].at <= now - WINDOW) this.#samples.shift();
    }

    /** Starts over, as after a pause. */
    reset() {
        this.#samples = [];
        this.#answer = null;
    }

    /** Bytes a second, and the seconds until `left` more bytes of the content are there. Null as long as they say nothing. */
    look(left, now = Date.now()) {
        if (this.#answer && now - this.#answer.at < BETWEEN_ANSWERS) return this.#answer;
        const [first, last] = [this.#samples[0], this.#samples.at(-1)];
        const took = first ? now - first.at : 0;
        const perSecond = (what) => Math.max(0, ((last[what] - first[what]) / took) * 1000);
        const isKnown = took >= ENOUGH && last !== first;
        const speed = isKnown ? perSecond('moved') : null;
        const done = isKnown ? perSecond('done') : 0;
        this.#answer = { at: now, speed: speed || null, secondsLeft: done > 0 ? left / done : null };
        return this.#answer;
    }
}
