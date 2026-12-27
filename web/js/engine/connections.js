// With which devices this one connects directly, and when. One connection sends and one receives at a time.

import { canGoDirectly } from './destinations.js';
import { DirectRoute, canConnect } from './direct.js';

/** After a connection couldn't be opened, or broke, its device is left alone for longer each time: most likely it isn't possible at all. If it was ended there, one is. */
const FIRST_REST = 10_000;
const LONGEST_REST = 10 * 60_000;
/** The longest for what can only go directly. */
const LONGEST_WAITING = 2 * 60_000;
/** One that declined may be able to later: it was busy, paused or full. */
const LONGEST_AFTER_DECLINE = 60_000;
/** One that lasted this long shows that it's possible. */
const LASTING = 60_000;
/** How long a device is reached through the server after that turned out to be faster. */
const SLOW = 10 * 60_000;

/** Dispatches "offer" with {transfer, from} when a device offers a connection. */
export class Connections extends EventTarget {
    #route;
    #sending = null;
    #receiving = null;
    #rests = new Map(); // by device, how long it's left alone and since when
    #slow = new Map(); // by device, until when the server is taken for faster

    constructor(account) {
        super();
        this.account = account;
        this.#route = new DirectRoute({ account, signal: (event) => account.events.send(event) });
        this.#route.addEventListener('offer', ({ detail }) => this.dispatchEvent(new CustomEvent('offer', { detail })));
        account.addEventListener('signal', ({ detail }) => this.#route.take(detail));
        account.addEventListener('change', () => (this.#isAllowed ? this.#route.checkTrust() : this.#route.close()));
        account.addEventListener('connected', () => this.#forget()); // it may be on another network
        account.addEventListener('online', ({ detail }) => this.#forget(detail));
    }

    get #isAllowed() {
        return this.account.allowsDirect && canConnect();
    }

    #isTrusted(device) {
        const { account } = this;
        return account.phase === 'ready' && account.trusted.has(device) && Boolean(account.device(device)?.keysValid);
    }

    #forget(device) {
        for (const known of [this.#rests, this.#slow]) device ? known.delete(device) : known.clear();
    }

    /** Whether a device could be connected to now, or after a rest. */
    canReach(device) {
        const to = this.account.device(device);
        return Boolean(this.account.connected && to?.online && canGoDirectly(this.account, to) && this.#isTrusted(device));
    }

    isSlow(device) {
        return this.#slow.get(device) > Date.now();
    }

    /** The server turned out to be the faster way to a device. */
    wasSlow(device) {
        this.#slow.set(device, Date.now() + SLOW);
    }

    /**
     * Offers a transfer's destination a connection, as an attempt of the direct route. Returns null if there can't be
     * one now. `needsDirect` says that the transfer has no other way.
     */
    offer({ transfer, destination, needsDirect = false, ...options }) {
        const { pause = 0, since: restsSince } = this.#rests.get(destination) ?? {};
        const rests = Date.now() < restsSince + Math.min(pause, needsDirect ? LONGEST_WAITING : Infinity);
        if (this.#sending || rests || this.#route.isBusy(transfer) || !this.canReach(destination)) return null;
        const attempt = this.#route.offer({
            ...options, transfer, destination: this.account.device(destination), stun: this.account.stun, isTrusted: () => this.#isTrusted(destination),
        });
        this.#sending = attempt;
        let since = null;
        attempt.opened.then((isOpen) => { since = isOpen ? Date.now() : null; });
        attempt.over.then(({ why }) => {
            this.#sending = null;
            if (why === 'closed' || attempt.isDone) return;
            const wasPossible = since !== null && (why === 'ended' || Date.now() - since >= LASTING);
            this.#rest(destination, { wasPossible, longest: why === 'declined' ? LONGEST_AFTER_DECLINE : LONGEST_REST });
        });
        return attempt;
    }

    #rest(device, { wasPossible, longest }) {
        const before = wasPossible ? undefined : this.#rests.get(device);
        const pause = before ? Math.min(before.pause * 2, longest) : FIRST_REST;
        this.#rests.set(device, { pause, since: Date.now() });
    }

    /**
     * Answers the offer for a transfer that's being received, as an attempt of the direct route. Returns null if none
     * waits, or if there can't be a connection now, which the sender is told.
     */
    answer({ transfer, sender, claimSession, ...options }) {
        const isTaken = this.#receiving && this.#receiving.ids.transfer !== transfer;
        if (isTaken || !this.#isAllowed) {
            this.decline({ transfer, sender, claimSession });
            return null;
        }
        const checks = this.#checks({ transfer, sender, claimSession });
        if (!checks) return null;
        const attempt = this.#route.answer({ ...options, ...checks, stun: this.account.stun });
        if (!attempt) return null;
        this.#receiving = attempt;
        attempt.over.then(() => { if (this.#receiving === attempt) this.#receiving = null; });
        return attempt;
    }

    /** Tells the sender that there can't be a connection for a transfer now, if its offer waits. */
    decline(options) {
        const checks = this.#checks(options);
        if (checks) this.#route.decline(checks).catch((err) => console.warn("direct: an offer couldn't be declined", err));
    }

    #checks({ transfer, sender, claimSession }) {
        const from = this.account.device(sender);
        return from && { transfer, sender: from, claimSession, isTrusted: () => this.#isTrusted(sender) };
    }
}
