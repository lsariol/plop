/** What isn't bigger than this never waits for what is. */
export const SMALL = 8 * 1024 * 1024;

/** The rank of what the person sends or gets: small things go first, and what's moved in the background last. */
export const rankOf = (size, isMove = false) => (isMove ? 2 : size <= SMALL ? 0 : 1);

/**
 * Lets a limited amount of work run at once: by rank, the lowest first, and in the order it was asked for.
 * `kept` is room that only rank 0 may take. However much of that comes, some of the rest always gets on.
 */
export class Slots {
    #most;
    #kept;
    #least;
    #count; // how much may run at once now, besides what's kept
    #running = { small: 0, rest: 0 };
    #isRestDue = false; // rank 0 went before others that waited
    #queue = [];

    /** `least` is what always may run at once, however few it's narrowed to. */
    constructor(count, { kept = 0, least = 1 } = {}) {
        this.#count = this.#most = count;
        this.#kept = kept;
        this.#least = least;
    }

    get count() { return this.#count; }

    /** Changes how much may run at once. What runs already goes on. */
    set count(count) {
        this.#count = Math.min(this.#most, Math.max(this.#least, count));
        this.#admit();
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
            this.#running[rank === 0 ? 'small' : 'rest'] -= count;
            this.#admit();
        };
    }

    #admit() {
        for (let next = this.#next(); next; next = this.#next()) {
            const isSmall = next.rank === 0;
            this.#running[isSmall ? 'small' : 'rest'] += next.count;
            this.#queue = this.#queue.filter((other) => other !== next);
            this.#isRestDue = isSmall && this.#queue.some(({ rank }) => rank > 0);
            next.enter();
        }
    }

    /** Who may begin now, if anyone. */
    #next() {
        const { small, rest } = this.#running;
        const [first, other] = [this.#queue.find(({ rank }) => rank === 0), this.#queue.find(({ rank }) => rank > 0)];
        if (small + rest === 0) return this.#isRestDue && other ? other : first ?? other; // even if it takes more than there is
        const all = this.#count + (this.#count < this.#most ? Math.min(this.#kept, this.#count - this.#least) : this.#kept);
        const isOwed = other && rest === 0 && this.#isRestDue;
        if (first && small + rest + first.count <= all - (isOwed ? other.count : 0)) return first;
        return other && rest + other.count <= this.#count && small + rest + other.count <= all ? other : null;
    }
}
