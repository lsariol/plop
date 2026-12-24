/** What isn't bigger than this never waits for what is. */
const SMALL = 8 * 1024 * 1024;

/** The rank of what the person sends or gets: small things go first, and what's moved in the background last. */
export const rankOf = (size, isMove = false) => (isMove ? 2 : size <= SMALL ? 0 : 1);

/**
 * Lets a limited amount of work run at once: by rank, the lowest first, and in the order it was asked for.
 * `kept` is room that only rank 0 may take, and while any of that runs, nothing else begins.
 */
export class Slots {
    #free;
    #kept;
    #first = 0; // how many of rank 0 run
    #queue = [];

    constructor(count, { kept = 0 } = {}) {
        this.#free = count + kept;
        this.#kept = kept;
    }

    /** Waits for its turn, unless the signal ends that. Returns what gives the room back. */
    take(count = 1, { rank = 0, signal } = {}) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason);
            const waiting = { count, rank };
            const leave = () => {
                this.#queue = this.#queue.filter((other) => other !== waiting);
                reject(signal.reason);
                this.#admit();
            };
            waiting.enter = () => {
                signal?.removeEventListener('abort', leave);
                resolve(this.#give(waiting));
            };
            signal?.addEventListener('abort', leave, { once: true });
            this.#queue.push(waiting);
            this.#queue.sort((a, b) => a.rank - b.rank);
            this.#admit();
        });
    }

    /** Only once, however often it's called. */
    #give({ count, rank }) {
        let isHeld = true;
        return () => {
            if (!isHeld) return;
            isHeld = false;
            this.#free += count;
            if (rank === 0) this.#first--;
            this.#admit();
        };
    }

    #admit() {
        while (this.#queue.length > 0) {
            const [{ count, rank }] = this.#queue;
            if (rank > 0 ? this.#first > 0 || count > this.#free - this.#kept : count > this.#free) return;
            this.#free -= count;
            if (rank === 0) this.#first++;
            this.#queue.shift().enter();
        }
    }
}
