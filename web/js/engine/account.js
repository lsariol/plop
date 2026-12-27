// This device's place in its account: its keys, its sign-in, and which other devices it trusts.

import * as database from './database.js';
import { ApiError, request } from './api.js';
import { b64, randomBytes, unb64 } from './bytes.js';
import { capabilities, sameCapabilities } from './capabilities.js';
import { CLOSED_REVOKED, CLOSED_TOO_OLD, EventStream } from './events.js';
import { removeAllFiles, removeFiles } from './files.js';
import { keysAreValid, makeKeys, openKeys } from './keys.js';
import { joinToken } from './pairing.js';
import { platform } from './platform.js';
import { withoutList } from './tag-list.js';
import { lostWithout, makeStatement, statementIsValid, statementKey, trustedBy } from './trust.js';

const KEYS_LOCK = 'plop-keys';
/** Tells the other tabs whether direct connections are allowed. */
const DIRECT_CHANNEL = 'plop-direct';
/** Under this it's kept that the person turned direct connections off. */
const NO_DIRECT = 'noDirect';

const SIGN_IN_PATHS = { password: '/auth/login', invite: '/auth/register', reset: '/auth/reset', code: '/auth/join', link: '/auth/join' };

/** Runs something that makes, erases or checks this device's keys, in one tab at a time. */
const inTurn = (act) => (navigator.locks ? navigator.locks.request(KEYS_LOCK, act) : act());

/** The start of a device's ID, as "3F9A 02C7". The server chooses a device's name, but can't choose this. */
export function shortId(id) {
    const hex = Array.from(unb64(id).subarray(0, 4), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    return `${hex.slice(0, 4)} ${hex.slice(4)}`;
}

/**
 * Dispatches "change" whenever something shown may have changed, "connected" each time it's in touch
 * with the server again, "displaced" when another tab took over the connection, "forgotten" when its
 * data was erased, "replaced" when another tab changed its keys, "online" when another device connected, and
 * "transfer", "pairing", "tags" and "signal" for those events.
 */
export class Account extends EventTarget {
    phase = 'starting'; // then 'signed-out', 'waiting' or 'ready'
    signedOutWhy = null; // 'expired', 'removed', 'again', 'refused', 'tries' or 'unusable'
    outdated = false; // the server no longer accepts this version of the app
    connected = false;
    storageFull = false; // what this device learned last couldn't be kept

    id = null;
    username = '';
    identity = null;
    info = null; // the account's policy and how much of it is used
    devices = [];
    trusted = new Set();
    statements = new Map();
    notices = [];
    features = []; // what the server can do beyond the basics
    stun = []; // servers that tell a device its own address
    allowsDirect = true; // whether files may go straight between this device and others
    kept = null; // whose Inbox stayed here ({id, username}) after this device was removed, until it's trusted again
    mayErase = async () => false; // asks before another account's sign-in erases what's in the Inbox

    #seenKeys = {}; // the newest encryption key of each device, so an old one can't come back
    #known; // names of the devices trusted the last time, or undefined before the first
    #mayErase = false; // the person agreed during this sign-in
    #session = 0; // counts sign-ins, so a late answer to an earlier one changes nothing
    #askFeatures = true;
    #loading = null;
    #loadAgain = false;
    #others = 'BroadcastChannel' in globalThis ? new BroadcastChannel(DIRECT_CHANNEL) : null;

    constructor() {
        super();
        this.#others?.addEventListener('message', ({ data }) => this.#setDirect(data));
        this.events = new EventStream({
            onConnected: () => {
                this.#askFeatures = true; // it may be a newer server, or an older one
                this.connected = true;
                this.refresh();
                this.dispatchEvent(new Event('connected'));
            },
            onLost: () => {
                this.connected = false;
                this.changed();
            },
            onReplaced: () => this.dispatchEvent(new Event('displaced')),
            onMessage: (message) => this.#receive(message),
            onRefused: (code) => (code === CLOSED_REVOKED ? this.#askWhy() : this.#refused(code === CLOSED_TOO_OLD ? 'client_too_old' : 'signed_out')),
        });
    }

    get me() {
        return this.identity?.id;
    }

    get own() {
        return this.device(this.me);
    }

    /** The account whose things the Inbox holds. */
    get inboxOwner() {
        return this.kept?.id ?? this.id;
    }

    device(id) {
        return this.devices.find((d) => d.id === id);
    }

    /** Whether something may be sent to a device: it must be trusted here, not only by the server. */
    canSendTo(id) {
        const d = this.device(id);
        return Boolean(d && id !== this.me && this.trusted.has(id) && d.state === 'trusted' && d.keysValid && d.capabilities?.receive);
    }

    get destinations() {
        return this.devices.filter((d) => this.canSendTo(d.id));
    }

    changed() {
        this.dispatchEvent(new Event('change'));
    }

    // ─── Starting ─────────────────────────────────────────────────────────

    async start() {
        const [keys, saved, kept] = await Promise.all(['keys', 'account', 'kept'].map((key) => database.get(key)));
        this.kept = (!saved?.trusted && kept) || null;
        this.allowsDirect = !await database.get(NO_DIRECT);
        if (keys) {
            try {
                this.identity = await openKeys(keys).catch(async () => openKeys(await database.get('keys')));
            } catch (err) {
                console.warn("This device's keys can't be used", err);
                Object.assign(this, { id: saved?.id, username: saved?.username });
                await this.#forget(Boolean(saved));
                this.signedOutWhy = 'unusable';
            }
        }
        if (!this.identity && this.kept) this.askAboutKept();
        else if (!this.identity) {
            // A session without keys is of no use. Usually there is none.
            inTurn(async () => {
                if (!await database.get('keys')) await request('POST', '/auth/logout');
            }).catch(() => {});
        }
        if (!this.identity || !saved) return this.#enter('signed-out');
        await this.#open(saved);
    }

    async #open(saved) {
        Object.assign(this, { id: saved.id, username: saved.username });
        const [statements, seenKeys, known, notices, devices, info] = await Promise.all(
            ['statements', 'seenKeys', 'known', 'notices', 'devices', 'info'].map((key) => database.get(key)));
        this.statements = new Map((statements ?? []).map((s) => [statementKey(s), s]));
        this.#seenKeys = seenKeys ?? {};
        this.#known = known;
        this.notices = notices ?? [];
        this.info = info ?? null;
        this.devices = (devices ?? []).map((d) => ({ ...d, online: false }));
        this.trusted = trustedBy(this.me, [...this.statements.values()]);
        this.#enter(saved.trusted ? 'ready' : 'waiting');
    }

    #enter(phase) {
        this.phase = phase;
        if (phase === 'signed-out') {
            this.#session++;
            this.events.stop();
        } else {
            this.signedOutWhy = null;
            this.events.start();
        }
        this.changed();
    }

    // ─── Several tabs ─────────────────────────────────────────────────────

    /** Changes this device's keys, unless another tab did so first: then this one has to start over. */
    #alone(act) {
        return inTurn(async () => {
            if (!await this.#keysChanged()) return act();
            this.dispatchEvent(new Event('replaced'));
            throw new ApiError('other_tab', 'Plop was set up again in another tab.');
        });
    }

    async #keysChanged() {
        if (this.phase === 'starting') return false;
        const keys = await database.get('keys');
        const kept = keys && b64(keys.signPub);
        return kept !== (this.identity ? b64(this.identity.signPub) : undefined);
    }

    /** Looks whether another tab changed this device's keys. */
    async checkTabs() {
        if (await inTurn(() => this.#keysChanged())) this.dispatchEvent(new Event('replaced'));
    }

    // ─── Signing in ───────────────────────────────────────────────────────

    /**
     * Signs in and registers this device. The fields depend on the way: "password" (username, password),
     * "invite" (and invite), "reset" (and code), "code" (code) or "link" (id and secret of a QR code).
     */
    signIn(way, fields, name) {
        return this.#alone(() => this.#signIn(way, fields, name));
    }

    async #signIn(way, fields, name) {
        this.#mayErase = false;
        // With these it's clear at once whose account it is. The others tell after the sign-in.
        const holder = await this.#holder();
        if (way === 'invite' || (holder?.username && fields.username && fields.username !== holder.username)) await this.#askToErase(holder);
        let username = await this.#startSession(way, fields);
        // After an operator's reset, this device mustn't go on trusting the lost ones.
        if (way === 'reset') await this.#forget();
        let device = await this.#register(name);
        if (await this.#mustStartOver(device)) {
            // One sign-in registers one device, so becoming a new one takes a second sign-in.
            await request('DELETE', '/devices/self');
            this.username = username;
            await this.#forget(true); // it's the same account
            if (!fields.password) throw new ApiError('start_over', 'This device has to be added again.');
            username = await this.#startSession('password', { username: fields.username, password: fields.password });
            device = await this.#register(name);
        }
        if (way === 'link') await database.set('joining', fields); // its secret is needed until this device is trusted
        await database.set('account', { id: this.id, username, trusted: device.state === 'trusted' });
        if (device.state === 'trusted') await this.#keptIsBack();
        await this.#open(await database.get('account'));
    }

    /**
     * Whether this device was trusted before, but the account has lost or removed it since. It mustn't
     * go on trusting the devices it knew then, nor be shown old approvals it signed.
     */
    async #mustStartOver(device) {
        const saved = await database.get('account');
        if (!saved?.trusted) return false;
        if (device.state === 'pending') return true;
        const known = await database.get('statements') ?? [];
        return known.length > 0 && (await request('GET', '/devices')).statements.length === 0;
    }

    async #startSession(way, fields) {
        const body = way === 'link' ? { pairing_id: fields.id, join_token: b64(await joinToken(fields)) } : fields;
        return (await request('POST', SIGN_IN_PATHS[way], { ...body, transport: 'cookie' })).username;
    }

    /** Registers this device's keys, or signs a device the account knows in again. */
    async #register(name) {
        for (let tries = 1; ; tries++) {
            try {
                const { challenge, account_id: account } = await request('POST', '/auth/challenge');
                const holder = await this.#holder();
                if (holder && holder.id !== account) { // someone else signs in here
                    await this.#askToErase(holder);
                    this.kept = null;
                    await this.#forget();
                    continue; // the challenge may have run out while the person was asked
                }
                this.identity ??= await this.#newIdentity();
                this.id = account;
                const { device } = await request('POST', '/devices', {
                    kind: 'web', platform: platform(), name, capabilities: await capabilities(this),
                    ...await this.identity.statement(account), challenge, proof: await this.identity.proof(account, challenge),
                });
                return device;
            } catch (err) {
                if (err.code === 'device_revoked') await this.#forget(err.keepsReceived);
                else if (!err.temporary) throw err;
                if (tries === 3) throw err;
            }
        }
    }

    /** Makes keys, and returns them as read back from storage, so they're known to have been kept. */
    async #newIdentity() {
        for (const wrapped of [false, true]) {
            try {
                await database.set('keys', await makeKeys({ wrapped }));
                const identity = await openKeys(await database.get('keys'));
                navigator.storage?.persist?.().catch(() => {});
                return identity;
            } catch (err) {
                await database.remove('keys').catch(() => {});
                if (err.code === 'storage_full') throw err;
                if (wrapped) console.warn("This browser can't keep a device's keys", err);
            }
        }
        throw new ApiError('no_keys', "This browser can't keep this device's keys.");
    }

    /** The account whose things are here, if any. An earlier version may have forgotten whose they are. */
    async #holder() {
        const known = this.kept ?? await database.get('account');
        if (known) return known;
        const left = (await database.allReceived()).find((r) => r.state === 'saved' && !r.gone);
        return left && { id: left.account };
    }

    /** Before the Inbox makes room for another account's. Backing out ends the sign-in. */
    async #askToErase(holder) {
        if (!holder || this.#mayErase) return;
        const count = (await database.allReceived()).filter((r) => r.state === 'saved' && !r.gone).length;
        if (count > 0 && !await this.mayErase({ count, username: holder.username })) {
            await request('POST', '/auth/logout').catch(() => {});
            throw new ApiError('backed_out', "You're not signed in, and nothing was erased.");
        }
        this.#mayErase = true;
    }

    /** Leaves only what arrived whole. The IDs of the rest aren't needed: a removed device comes back as another. */
    async #dropUnfinished() {
        const list = await database.get('tags'); // it's about to be erased
        const tagsOf = list ? withoutList(list) : () => ({});
        for (const { id } of await database.allReceived()) {
            const left = await database.changeReceived(id, (r) => r && (r.state === 'receiving' ? null : { ...r, answered: true, move: undefined, partMove: undefined, ...tagsOf(r) }));
            if (!left) await removeFiles(id);
        }
    }

    /** What had stayed here belongs to a trusted device again, and goes with it the next time. */
    async #keptIsBack() {
        this.kept = null;
        await database.remove('kept');
    }

    /** Erases what this device received. It's a step of its own: nothing else here needs it to happen. */
    async #eraseReceived() {
        await database.clearReceived();
        await removeAllFiles().catch((err) => console.warn('Received files are left for the next cleanup', err));
    }

    /**
     * Erases everything this device keeps, its keys last, so that an erasing cut short is done again. What
     * it received stays if whoever removed it asked for that, or if it had stayed before.
     */
    async #forget(keepsReceived = false) {
        if (keepsReceived) this.kept ??= { id: this.id, username: this.username };
        if (this.kept) await this.#dropUnfinished();
        else await this.#eraseReceived();
        await database.clear(this.kept ? { kept: this.kept } : {});
        this.identity = this.id = this.info = null;
        this.username = '';
        this.storageFull = false;
        this.allowsDirect = true;
        this.devices = [];
        this.trusted = new Set();
        this.statements = new Map();
        this.notices = [];
        this.#seenKeys = {};
        this.#known = undefined;
        this.dispatchEvent(new Event('forgotten'));
    }

    // ─── Requests ─────────────────────────────────────────────────────────

    /** Makes a request as this device, and signs out if the server says it's no longer welcome. */
    call(method, path, body) {
        return this.watch(request(method, path, body));
    }

    async watch(answer) {
        const session = this.#session;
        try {
            return await answer;
        } catch (err) {
            if (session === this.#session) await this.#refused(err.code, err.keepsReceived);
            throw err;
        }
    }

    /** The event stream says that this device was removed, but not whether its Inbox stays. */
    async #askWhy() {
        const session = this.#session;
        await this.call('GET', '/devices').catch((err) => {
            if (!(err instanceof ApiError)) throw err;
        });
        if (session === this.#session) this.events.tryAgain(); // it couldn't be asked
    }

    /** Asks whether what stayed here still may: whoever removed this device can change their mind. */
    async askAboutKept() {
        await inTurn(async () => {
            if (!this.kept || await database.get('keys')) return;
            const answer = await request('GET', '/devices').catch((err) => err);
            if (answer.code !== 'device_revoked' || answer.keepsReceived) return;
            const { features = [] } = await request('GET', '/server');
            if (!features.includes('keep_received')) return; // it couldn't have said so
            this.kept = null;
            await this.#forget();
            this.signedOutWhy = 'removed';
            this.changed();
            await request('DELETE', '/devices/self').catch(() => {});
        }).catch((err) => console.warn("Whether the Inbox may stay couldn't be asked", err));
    }

    async #refused(code, keepsReceived = false) {
        if (code === 'client_too_old') {
            this.outdated = true;
            return this.changed();
        }
        const wasReady = this.phase === 'ready';
        if (!wasReady && this.phase !== 'waiting') return;
        if (code === 'device_revoked' || (code === 'not_trusted' && wasReady)) {
            // An account that lost this device didn't ask for its Inbox to be erased.
            return code === 'device_revoked' ? this.#wasRemoved('removed', keepsReceived) : this.#wasRemoved('again', true);
        }
        if (code === 'signed_out') {
            this.#enter('signed-out');
            this.signedOutWhy = wasReady ? 'expired' : 'refused';
            if (!wasReady) {
                this.statements = new Map();
                this.trusted = new Set();
                await database.remove('account', 'joining', 'attempts', 'statements');
            }
        }
        this.changed();
    }

    async #wasRemoved(why, keepsReceived) {
        const session = this.#session;
        try {
            await this.#alone(async () => {
                if (session !== this.#session) return;
                if (keepsReceived) this.signedOutWhy = why; // else it says that all was erased, which takes a moment
                this.#enter('signed-out');
                await this.#forget(keepsReceived);
                this.signedOutWhy = why;
                this.changed();
                // Its cookie is all with which a device that keeps its Inbox can ask about that again.
                if (why === 'again' || !keepsReceived) await request('DELETE', '/devices/self').catch(() => {});
            });
        } catch (err) {
            if (err.code !== 'other_tab') throw err;
        }
    }

    #receive(message) {
        switch (message.type) {
            case 'devices':
            case 'account':
            case 'pairing_request':
                this.refresh();
                break;
            case 'presence': {
                const d = this.device(message.device_id);
                if (d) d.online = message.online;
                this.changed();
                if (message.online) this.dispatchEvent(new CustomEvent('online', { detail: message.device_id }));
                if (this.#loading) this.refresh(); // the list on its way may be from before this
                break;
            }
            case 'transfer':
            case 'pairing':
            case 'tags':
            case 'signal':
                this.dispatchEvent(new CustomEvent(message.type, { detail: message }));
                break;
        }
    }

    // ─── Devices ──────────────────────────────────────────────────────────

    /** Asks the server how everything stands. Calls made meanwhile share one more round. */
    refresh() {
        this.#loadAgain = true;
        this.#loading ??= this.#loadUntilCurrent().finally(() => { this.#loading = null; });
        return this.#loading;
    }

    async #loadUntilCurrent() {
        while (this.#loadAgain) {
            this.#loadAgain = false;
            try {
                if (this.phase === 'waiting') await this.#loadWaiting();
                else if (this.phase === 'ready') await this.#load();
            } catch (err) {
                if (!(err instanceof ApiError)) throw err;
            }
        }
    }

    async #loadWaiting() {
        const { devices } = await this.call('GET', '/devices');
        this.devices = await this.#checkKeys(devices);
        if (this.own?.state !== 'trusted') return this.changed();
        await database.set('account', { id: this.id, username: this.username, trusted: true });
        await database.remove('joining', 'attempts');
        await this.#keptIsBack();
        this.phase = 'ready';
        this.dispatchEvent(new Event('connected'));
        await this.#load();
    }

    async #load() {
        const [info, { devices, statements }] = await Promise.all([this.call('GET', '/account'), this.call('GET', '/devices')]);
        if (devices.some((d) => d.id === this.me && d.state === 'pending')) return this.#refused('not_trusted');

        if (this.#askFeatures) {
            const { features = [], stun = [] } = await this.call('GET', '/server');
            Object.assign(this, { features, stun });
            this.#askFeatures = false;
        }
        await this.addStatements(statements);
        this.devices = await this.#checkKeys(devices);
        this.info = info;
        await this.#noticeDevices();
        await this.#noticePassword(info);
        await this.#keep({ devices: this.devices, info });
        this.changed();
        this.#tellCapabilities();
    }

    /** A new version of this app, or of the browser, can do other things than the one that registered. */
    async #tellCapabilities() {
        const now = await capabilities(this);
        if (this.phase !== 'ready' || !this.own || sameCapabilities(this.own.capabilities, now)) return;
        this.own.capabilities = now; // so that changing it back meanwhile is told too
        await this.call('PUT', '/devices/self/capabilities', now).catch((err) => {
            if (!(err instanceof ApiError)) throw err; // else the next look tries again
        });
    }

    /** Takes over the newest statements, or fails without a connection. */
    async renewTrust() {
        await this.addStatements((await this.call('GET', '/devices')).statements);
    }

    /** Keeps values for the next start. Without room for them, this device goes on with what it knows. */
    async #keep(values) {
        try {
            for (const [key, value] of Object.entries(values)) await database.set(key, value);
        } catch (err) {
            if (err.code !== 'storage_full') throw err;
            this.storageFull = true;
        }
    }

    /** Marks the devices whose keys they signed themselves and are no older than those seen before. */
    async #checkKeys(devices) {
        let news = false;
        const checked = await Promise.all(devices.map(async (d) => {
            const seen = this.#seenKeys[d.id];
            const goesBack = seen && (d.key_no < seen.keyNo || (d.key_no === seen.keyNo && d.enc_pub !== seen.encPub));
            const keysValid = !goesBack && await keysAreValid(this.id, d);
            if (keysValid && seen?.keyNo !== d.key_no) {
                this.#seenKeys[d.id] = { keyNo: d.key_no, encPub: d.enc_pub };
                news = true;
            }
            return { ...d, keysValid };
        }));
        if (news) await this.#keep({ seenKeys: this.#seenKeys });
        return checked;
    }

    /** Keeps every valid statement for good, so the server can't make this device forget one. */
    async addStatements(statements) {
        let news = false;
        for (const s of statements) {
            if (this.statements.has(statementKey(s)) || !await statementIsValid(this.id, s)) continue;
            this.statements.set(statementKey(s), s);
            news = true;
        }
        if (!news) return;
        const all = [...this.statements.values()];
        this.trusted = trustedBy(this.me, all);
        await this.#keep({ statements: all });
    }

    /** Signs and shares [kind, device ID] pairs. */
    async #declare(pairs, more = {}) {
        const statements = await Promise.all(pairs.map(([kind, id]) => makeStatement(this.identity, this.id, kind, id)));
        await this.call('POST', '/devices/statements', { statements, ...more });
        await this.addStatements(statements);
    }

    /** Takes over an approval this device just gave, about which its person needs no notice. */
    async approved(statement) {
        await this.addStatements([statement]);
        if (this.#known) this.#known[statement.subject] = this.nameOf(statement.subject);
        await this.refresh();
    }

    nameOf(id) {
        if (id === this.me) return 'this device';
        return this.device(id)?.name ?? this.#known?.[id] ?? `a removed device (code ${shortId(id)})`;
    }

    #signersAbout(kind, id) {
        return [...this.statements.values()].filter((s) => s.kind === kind && s.subject === id).map((s) => s.by);
    }

    /** The names of the trusted devices that approved a device. */
    approversOf(id) {
        return this.#signersAbout('approval', id).filter((by) => this.trusted.has(by)).map((by) => this.nameOf(by));
    }

    // ─── Notices ──────────────────────────────────────────────────────────

    /** Tells about devices that others added or removed since the last look. */
    async #noticeDevices() {
        const before = this.#known;
        const now = {};
        for (const d of this.devices) {
            if (d.id !== this.me && this.trusted.has(d.id)) now[d.id] = d.name;
        }
        for (const id of Object.keys(before ? now : {})) {
            const isNews = !(id in before) && !this.#signersAbout('approval', id).includes(this.me);
            if (isNews) this.#notice({ kind: 'added', device: id, name: now[id], by: this.approversOf(id) });
        }
        for (const [id, name] of Object.entries(before ?? {})) {
            if (this.trusted.has(id)) continue;
            const by = this.#signersAbout('revocation', id);
            if (by.length === 0) this.#notice({ kind: 'lost', device: id, name });
            else if (!by.includes(this.me) && !by.includes(id)) this.#notice({ kind: 'removed', device: id, name, by: by.map((b) => this.nameOf(b)) });
        }
        this.#known = now;
        await this.#keep({ known: now, notices: this.notices });
    }

    async #noticePassword({ password_changed_at: at, password_changed_by: by }) {
        const last = await database.get('passwordChangedAt');
        if (last !== undefined && last !== at && by !== this.me) {
            this.#notice({ kind: 'password', at, by: by && this.nameOf(by) });
            await this.#keep({ notices: this.notices });
        }
        if (last !== at) await this.#keep({ passwordChangedAt: at });
    }

    /** Adds a notice in place of an earlier one about the same device, or the password. */
    #notice(notice) {
        this.notices = [...this.notices.filter((n) => n.device !== notice.device), { ...notice, key: b64(randomBytes(6)) }];
    }

    async dismiss(notice) {
        this.notices = this.notices.filter((n) => n.key !== notice.key);
        await this.#keep({ notices: this.notices });
        this.changed();
    }

    // ─── Changes from Settings ────────────────────────────────────────────

    async rename(id, name) {
        await this.call('PATCH', `/devices/${id}`, { name });
        await this.refresh();
    }

    /** Chooses where a device's new sends go unless something else is picked. Null means the account's default. */
    async setDefaultDestination(id, destination) {
        await this.call('PATCH', `/devices/${id}`, { default_destination: destination });
        await this.refresh();
    }

    /** Chooses where every device without a default of its own sends to, or null for nowhere. */
    async setCommonDestination(destination) {
        await this.call('PATCH', '/account', { default_destination: destination });
        await this.refresh();
    }

    /** The devices that would go with a removed one, because only it approved them. */
    lostWith(id) {
        return lostWithout(this.me, [...this.statements.values()], id)
            .map((lost) => this.device(lost)).filter((d) => d && d.state !== 'revoked');
    }

    /**
     * Removes a device, those in `others`, and what else is lost with it but isn't in `keep`. All of them
     * keep or erase their Inbox. After a lost answer they may be gone already, but still get the last choice.
     */
    async removeDevice(id, { keep, others, keepsReceived }) {
        const lost = this.lostWith(id).map((d) => d.id);
        const gone = new Set([...lost.filter((l) => !keep.has(l)), ...others, id]);
        await this.#declare([...lost.filter((l) => keep.has(l)).map((l) => ['approval', l]), ...[...gone].map((g) => ['revocation', g])],
            keepsReceived ? { keep_received: true } : {});
        await this.refresh();
    }

    /** The other devices that know each other only through this one. */
    dependents() {
        const statements = [...this.statements.values()];
        const others = this.devices.filter((d) => d.id !== this.me && this.trusted.has(d.id) && d.state === 'trusted');
        return others.filter((d) => lostWithout(d.id, statements, this.me).some((id) => others.some((o) => o.id === id)));
    }

    /** Removes this device from the account for good. */
    async leave(why = null) {
        await this.#alone(async () => {
            await this.#lastly(async () => {
                if (this.phase === 'ready') {
                    const statements = [await makeStatement(this.identity, this.id, 'revocation', this.me)];
                    await request('POST', '/devices/statements', { statements });
                }
                await request('DELETE', '/devices/self');
            });
            await this.#forget();
        });
        this.signedOutWhy = why;
        this.changed();
    }

    /** Ends this sign-in. The device keeps its keys and its place in the account. */
    async signOut() {
        await this.#lastly(() => request('POST', '/auth/logout'));
    }

    async deleteAccount(password) {
        await this.#alone(async () => {
            await this.#lastly(() => request('DELETE', '/account', { password }));
            await this.#forget();
        });
        this.changed();
    }

    /** Does something that ends the session, and isn't surprised when the server closes the connection. */
    async #lastly(act) {
        this.events.stop();
        try {
            await act();
        } catch (err) {
            if (err.code !== 'signed_out' && err.code !== 'device_revoked') {
                this.events.start();
                throw err;
            }
        }
        this.#enter('signed-out');
    }

    /** Whether files may go straight between this device and others. */
    async allowDirect(allows) {
        this.#setDirect(allows);
        this.#others?.postMessage(allows);
        if (allows) await database.remove(NO_DIRECT);
        else await database.set(NO_DIRECT, true);
        await this.#tellCapabilities();
    }

    #setDirect(allows) {
        this.allowsDirect = allows;
        this.changed();
    }

    async changePassword(password) {
        await this.call('PUT', '/auth/password', { new: password });
        await this.refresh();
    }
}
