// Orders that SEED decides, so that one that failed can be tried again.
export const seeds = process.env.SEED ? process.env.SEED.split(',').map(Number) : [7, 1];

/** Numbers below n that only look random, the same for each seed. */
export function shuffled(seed) {
    let state = seed;
    return (n) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return Math.floor(state / 65536) % n;
    };
}
