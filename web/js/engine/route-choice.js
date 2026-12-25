// Which way a send's next pieces go while both ways are open. The direct one is preferred, unless it's clearly
// slower than the server.

/** A speed is what moved in this long, while nothing went the other way. */
const WINDOW = 5_000;
/** A direct connection this fast stays, without finding out how fast the server is. In bytes a second. */
const FAST = 10e6;
/** How much of the server's speed the direct way needs. It spares the server, so a bit less will do. */
const ENOUGH = 0.7;
/** Finding out how fast the server is takes about two windows, so there have to be more seconds left. */
const WORTH_IT = 20;
/** How long it's known how fast the server is. */
const TRUE_FOR = 180_000;

/** Which way the pieces of a transfer went so far: "direct", "server" or "both", or null if it has none. */
export function routeOf({ pieces, directBytes, serverBytes, isDirect }) {
    const wentDirectly = isDirect || directBytes > 0;
    const route = pieces.length === 0 ? null : !wentDirectly ? 'server' : serverBytes > 0 ? 'both' : 'direct';
    return { route, directBytes, serverBytes };
}

export class RouteChoice {
    /** Where the next piece goes: "server" or "direct". */
    way = 'server';
    #isOpen = false;
    #isTrial = false; // the server is tried out, to compare the two
    #serverSpeed = null;
    #serverSeen = null; // when the server was last in use
    #directSpeed = null;
    #alone = []; // {at, moved}, since only this way was in use

    /** Whether the open direct connection turned out to be of no use. */
    get gaveUpDirect() {
        return this.#isOpen && this.way === 'server' && !this.#isTrial;
    }

    directOpened() {
        this.#isOpen = true;
        this.#go('direct');
    }

    directClosed() {
        this.#isOpen = false;
        this.#go('server');
    }

    /** Whatever keeps the server from working, the direct way can't be slower. */
    serverFailed() {
        this.#serverSpeed = 0;
        this.#serverSeen = null;
        if (this.#isOpen) this.#go('direct');
    }

    /** It may work again, however fast it is then. */
    serverIsBack() {
        this.#serverSpeed ||= null;
    }

    /** Nothing goes either way for now, which says nothing about their speed. */
    pause() {
        this.#alone = [];
    }

    #go(way) {
        this.way = way;
        this.#isTrial = false;
        this.#alone = [];
    }

    /**
     * Learns how fast each way is, and changes to the other one if that's better. `moved` are the bytes that went each
     * way so far, `isMoving` says whether pieces are still on their way there, and `left` is how much still has to go.
     */
    look({ moved, isMoving, left }, now = Date.now()) {
        if (isMoving[this.way === 'server' ? 'direct' : 'server']) {
            this.#alone = [];
            return;
        }
        this.#alone.push({ at: now, moved: moved[this.way] });
        while (this.#alone.length > 1 && now - this.#alone[1].at >= WINDOW) this.#alone.shift();
        const [first] = this.#alone;
        const time = now - first.at;
        if (time < WINDOW) return;
        const speed = (moved[this.way] - first.moved) / time * 1000;
        if (this.way === 'server') {
            this.#serverSpeed = speed;
            this.#serverSeen = now;
        } else this.#directSpeed = speed;
        this.#compare(left, now);
    }

    #compare(left, now) {
        if (this.#serverSeen !== null && now - this.#serverSeen >= TRUE_FOR) this.#serverSpeed = this.#serverSeen = null;
        const [server, direct] = [this.#serverSpeed, this.#directSpeed];
        if (!this.#isOpen || direct === null) return;
        if (server === null) {
            if (direct >= FAST || left <= direct * WORTH_IT) return;
            this.#go('server');
            this.#isTrial = true;
        } else if (direct < server * ENOUGH) this.#go('server');
        else if (this.way === 'server') this.#go('direct');
    }
}
