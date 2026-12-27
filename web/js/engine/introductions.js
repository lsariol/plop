// How two devices come to trust each other: by a QR code, or by comparing six digits.

import * as database from './database.js';
import { ApiError } from './api.js';
import { b64, equal, randomBytes, sha256, unb64 } from './bytes.js';
import { commitment, comparisonDigits, joinToken, newPairing, pairingLink, pairingMac, pairingMacIsValid } from './pairing.js';
import { makeStatement, statementIsValid } from './trust.js';

const LIFETIME = 10 * 60_000;
/** More tries would let a dishonest server go on until the digits happen to agree. */
const MAX_TRIES = 3;
const REQUEST_TRIES = 4;

const pause = (ms) =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

/** Dispatches "change" whenever the invitation or the comparison changed. */
export class Introductions extends EventTarget {
    /** The QR code and short code this device shows: {link, code, until, joined}. */
    invitation = null;
    /** The comparison under way: {device, peer, digits, agreed, ended}. `device` is the one being added. */
    comparison = null;
    /** How joining with a scanned QR code goes: null, 'going', 'failed' or 'misled'. */
    scan = null;

    #queue = Promise.resolve();
    #seen = new Set();

    constructor(account) {
        super();
        this.account = account;
        account.addEventListener('pairing', ({ detail }) => this.#inTurn(() => this.#take(detail.device_id, detail)));
        account.addEventListener('connected', () => {
            // Once this device is let in, there's nothing left to compare.
            if (account.phase === 'ready' && this.comparison?.joining) this.closeComparison();
            this.#inTurn(() => this.#catchUp());
        });
        account.addEventListener('forgotten', () => {
            this.invitation = this.comparison = null;
            this.scan = null;
            this.changed();
        });
    }

    changed() {
        this.dispatchEvent(new Event('change'));
    }

    /** Whether two devices are getting to know each other right now. */
    get busy() {
        return Boolean(this.invitation || (this.scan === 'going' && this.account.phase === 'waiting') || (this.comparison && !this.comparison.ended));
    }

    /** One step at a time, in the order they came. */
    #inTurn(act) {
        const result = this.#queue.then(act);
        this.#queue = result.catch((err) => {
            if (!(err instanceof ApiError)) console.error(err);
        });
        return result;
    }

    /** Sends one step. Repeating one the server already has changes nothing. */
    async #send(device, step) {
        for (let tries = 1; ; tries++) {
            try {
                return await this.account.call('POST', `/pairings/requests/${device}/messages`, step);
            } catch (err) {
                if (!err.temporary || tries === REQUEST_TRIES) throw err;
                await pause(err.retryAfter || tries * 1000);
            }
        }
    }

    async #messages(device) {
        return (await this.account.call('GET', `/pairings/requests/${device}/messages`)).messages;
    }

    /** Takes the steps that passed by while there was no connection. */
    async #catchUp() {
        const { account } = this;
        if (account.phase !== 'waiting' && account.phase !== 'ready') return;
        const messages = await this.#messages(account.me);
        const answered = messages.find((m) => m.step === 'nonce_b');
        // A comparison from before this page was loaded can't go on: its number is gone.
        if (!answered || answered.nonce === this.comparison?.nonceB) {
            for (const message of messages) await this.#take(account.me, message);
        }
        if (account.phase === 'waiting') await this.#showScan(messages);
        else if (this.invitation || this.comparison) await this.#catchUpOnOthers();
    }

    async #catchUpOnOthers() {
        const { account } = this;
        await account.refresh();
        const devices = new Set(this.invitation ? account.devices.filter((d) => d.state === 'pending').map((d) => d.id) : []);
        if (this.comparison && this.comparison.device !== account.me) devices.add(this.comparison.device);
        for (const device of devices) {
            try {
                for (const message of await this.#messages(device)) await this.#take(device, message);
            } catch (err) {
                if (!(err instanceof ApiError) || err.temporary) throw err; // else another device is approving it, or it's gone
            }
        }
    }

    async #take(device, message) {
        const { account } = this;
        if (message.from === account.me || (account.phase !== 'waiting' && account.phase !== 'ready')) return;
        const joining = device === account.me;
        const key = [device, message.from, message.step, message.commit ?? message.nonce ?? message.mac ?? message.approval?.sig].join(' ');
        if (this.#seen.has(key) && message.step !== 'reject') return;
        this.#seen.add(key);
        try {
            if (message.step === 'qr' && !joining) await this.#takeScan(device, message);
            else if (message.step === 'commit' && joining) await this.#answer(message);
            else if (message.step === 'nonce_b' && !joining) await this.#reveal(device, message);
            else if (message.step === 'nonce_a' && joining) await this.#check(message);
            else if (message.step === 'approve') await account.refresh();
            else if (message.step === 'reject' && this.comparison?.device === device) this.#end('refused'); // by any trusted device
        } catch (err) {
            this.#seen.delete(key);
            throw err;
        }
    }

    // ─── With a QR code ───────────────────────────────────────────────────

    /** Makes a QR code and a short code, with which one device can join. */
    async invite() {
        const pairing = newPairing();
        const { code } = await this.account.call('POST', '/pairings', {
            pairing_id: pairing.id,
            join_token_hash: b64(await sha256(await joinToken(pairing))),
        });
        this.invitation = {
            ...pairing,
            code,
            link: pairingLink(location.origin, pairing, this.account.me),
            until: Date.now() + LIFETIME,
            joined: null,
        };
        this.changed();
    }

    endInvitation() {
        const { invitation } = this;
        this.invitation = null;
        if (invitation && !invitation.joined) this.account.call('DELETE', `/pairings/${invitation.id}`).catch(() => {});
    }

    /** A device scanned this one's code. Only the first is let in. */
    async #takeScan(device, message) {
        const { account, invitation } = this;
        if (!invitation || invitation.id !== message.pairing_id || Date.now() > invitation.until) return;
        if (invitation.joined && invitation.joined !== device) return;
        await account.refresh();
        const { approval } = message;
        const isRight =
            account.device(device)?.keysValid &&
            approval.kind === 'approval' &&
            approval.by === device &&
            approval.subject === account.me &&
            (await statementIsValid(account.id, approval)) &&
            (await pairingMacIsValid(account.id, invitation, account.me, device, message.mac));
        if (!isRight) return;
        invitation.joined = device;
        await this.#approve(device, device);
        this.changed();
    }

    /** Shows the device whose code was scanned that this one has the code's secret. */
    async #showScan(messages) {
        const { account } = this;
        const joining = await database.get('joining');
        if (!joining) return;
        this.#setScan('going');
        if (messages.length > 0) return;
        await account.refresh();
        if (account.phase !== 'waiting') return;
        const maker = account.devices.find((d) => d.id !== account.me);
        if (maker?.id !== joining.a || !maker.keysValid) {
            this.#setScan(maker ? 'misled' : 'failed');
            return database.remove('joining');
        }
        const mac = b64(await pairingMac(account.id, joining, joining.a, account.me));
        const approval = await makeStatement(account.identity, account.id, 'approval', joining.a);
        try {
            await this.#send(account.me, { step: 'qr', pairing_id: joining.id, mac, approval });
        } catch (err) {
            if (err.temporary) throw err;
            this.#setScan('failed'); // such as a code that ran out meanwhile
            return database.remove('joining');
        }
        await account.addStatements([approval]);
    }

    #setScan(scan) {
        this.scan = scan;
        this.changed();
    }

    // ─── By comparing six digits ──────────────────────────────────────────

    /** Starts comparing numbers with a device that wants in. */
    compare(device) {
        return this.#inTurn(async () => {
            const { account } = this;
            await account.refresh();
            if (!account.device(device)?.keysValid) throw new ApiError('not_found', "That device isn't waiting any more.");
            await this.#countTry(device);
            const nonceA = randomBytes(32);
            this.comparison = { device, peer: device, nonceA, digits: null, agreed: false, ended: null };
            this.changed();
            try {
                const commit = b64(await commitment(account.id, account.me, device, nonceA));
                await this.#send(device, { step: 'commit', from: account.me, commit });
            } catch (err) {
                this.#end('failed');
                throw err;
            }
        });
    }

    /** Counts a try with a device, and refuses one too many. */
    async #countTry(peer) {
        const tries = (await database.get('attempts')) ?? {};
        if ((tries[peer] ?? 0) >= MAX_TRIES) {
            throw new ApiError('too_many_tries', `The numbers were compared ${MAX_TRIES} times already.`);
        }
        await database.set('attempts', { ...tries, [peer]: (tries[peer] ?? 0) + 1 });
    }

    async #forgetTries(peer) {
        const { [peer]: _, ...others } = (await database.get('attempts')) ?? {};
        await database.set('attempts', others);
    }

    /** The waiting device answers a commitment with its own number. */
    async #answer({ from, commit }) {
        const { account } = this;
        this.comparison = null;
        this.changed();
        await account.refresh();
        if (!account.device(from)?.keysValid) return;
        try {
            await this.#countTry(account.phase === 'waiting' ? account.me : from);
        } catch {
            if (account.phase === 'waiting') await account.leave('tries');
            return;
        }
        const nonceB = b64(randomBytes(32));
        this.comparison = {
            device: account.me,
            peer: from,
            joining: account.phase === 'waiting',
            commit,
            nonceB,
            digits: null,
            agreed: false,
            ended: null,
        };
        this.changed();
        await this.#send(account.me, { step: 'nonce_b', nonce: nonceB });
    }

    /** The approving device shows its number, now that the other can't change its own. */
    async #reveal(device, { nonce }) {
        const { account, comparison } = this;
        if (comparison?.device !== device || comparison.ended || comparison.nonceB) return;
        comparison.nonceB = nonce;
        await this.#send(device, { step: 'nonce_a', nonce: b64(comparison.nonceA) });
        comparison.digits = await comparisonDigits(account.id, account.me, device, comparison.nonceA, unb64(nonce, 32));
        this.changed();
    }

    async #check({ from, nonce }) {
        const { account, comparison } = this;
        if (comparison?.device !== account.me || comparison.peer !== from || comparison.ended || comparison.digits) return;
        const nonceA = unb64(nonce, 32);
        if (!equal(await commitment(account.id, from, account.me, nonceA), unb64(comparison.commit, 32))) return this.#end('failed');
        comparison.digits = await comparisonDigits(account.id, from, account.me, nonceA, unb64(comparison.nonceB, 32));
        this.changed();
    }

    /** The person said that both devices show the same digits. */
    agree() {
        return this.#inTurn(async () => {
            const { comparison } = this;
            if (!comparison?.digits || comparison.ended) return;
            await this.#approve(comparison.device, comparison.peer);
            comparison.agreed = true;
            await this.#forgetTries(comparison.peer);
            this.changed();
        });
    }

    async #approve(device, peer) {
        const { account } = this;
        const approval = await makeStatement(account.identity, account.id, 'approval', peer);
        await this.#send(device, { step: 'approve', approval });
        await account.approved(approval);
    }

    /** The digits differ, or a device isn't wanted: it's sent away. */
    refuse(device) {
        return this.#inTurn(async () => {
            await this.#send(device, { step: 'reject' });
            await this.#forgetTries(device);
            if (this.comparison?.device === device) this.#end('refused');
            await this.account.refresh();
        });
    }

    #end(why) {
        if (!this.comparison) return;
        this.comparison.ended = why;
        this.changed();
    }

    /** Stops showing a comparison. The other device may start or be asked again. */
    closeComparison() {
        this.comparison = null;
        this.changed();
    }
}
