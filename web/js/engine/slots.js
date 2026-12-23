/** Lets a limited amount of work run at once, in the order it was asked for. */
export class Slots {
    #free;
    #queue = [];

    constructor(count) {
        this.#free = count;
    }

    take(count = 1) {
        return new Promise((resolve) => {
            this.#queue.push({ count, resolve });
            this.#admit();
        });
    }

    give(count = 1) {
        this.#free += count;
        this.#admit();
    }

    #admit() {
        while (this.#queue[0]?.count <= this.#free) {
            const { count, resolve } = this.#queue.shift();
            this.#free -= count;
            resolve();
        }
    }
}
