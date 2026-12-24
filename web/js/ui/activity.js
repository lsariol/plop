// The list of what this device sent and received, and how each of them stands.

import { titleOf } from '../engine/summary.js';
import { $, announce, ask, busy, el, icon, refocus, setText, show, updateList } from './dom.js';
import { problem, size } from './words.js';

/** Problems that sending the same again wouldn't solve. */
const LASTING = ['changed', 'unreadable', 'destination_revoked', 'destination_gone'];

const OFFLINE = 'No connection. It goes on by itself.';
const HELD_UP = 'Something is holding it up. Plop keeps trying.';
const OUTDATED = 'Plop on that device is too old. Update it there, then send it again.';

export const FAILED = {
    changed: 'A file changed or moved. Choose it again.',
    unreadable: "A file can't be read any more. Choose it again.",
    closed: 'Plop was closed before everything was sent.',
    content_lost: 'The server lost part of it. Send it again.',
    chunks_lost: 'Part of it was lost on the way. Send it again.',
    storage_full: "This device's storage is full. Free some space, then send it again.",
    quota_full: 'Too much is waiting for your devices already. Try again when some of it has arrived.',
    too_large: 'This is more than your account takes at once.',
    destination_offline: 'That device is offline. Open Plop there first.',
    destination_revoked: 'That device was removed from your account.',
    destination_gone: "That device isn't in your account any more.",
    sender_revoked: 'This device was removed from the account.',
    unsupported_version: OUTDATED,
    unsupported_codec: OUTDATED,
    ...Object.fromEntries(['invalid_signature', 'cannot_open', 'invalid_manifest', 'invalid_chunk', 'wrong_size', 'invalid_trailer', 'digest_mismatch']
        .map((reason) => [reason, 'It arrived damaged and was thrown away. Send it again.'])),
};

const DAMAGED = ['invalid_signature', 'cannot_open', 'invalid_manifest', 'invalid_chunk', 'wrong_size', 'invalid_trailer', 'digest_mismatch'];

const NOT_RECEIVED = {
    chunks_lost: 'Part of it was lost on the way.',
    content_lost: 'The server lost part of it.',
    unsupported_version: 'It was made by a newer Plop. Open Plop here again to update it.',
    unsupported_codec: 'It was made by a newer Plop. Open Plop here again to update it.',
    ...Object.fromEntries(DAMAGED.map((reason) => [reason, 'It arrived damaged and was thrown away.'])),
};

const percent = (part) => `${Math.floor(part * 100)}%`;
const withSize = (route, bytes) => (bytes > 0 ? `${route}, ${size(bytes)}` : route);

/** How a send stands: a word for the edge of its row, what's below its name, and how it looks. */
export function describeSent(send, account, outbox) {
    const { state, reason, destinationName: name, destination } = send.record;
    const route = withSize(`To ${name}`, send.size);
    switch (state) {
        case 'sending':
            if (send.trouble === 'signed_out') return ['Waiting', "It goes on when you're signed in again.", 'sending doubtful'];
            if (send.trouble) return ['Waiting', send.trouble === 'unreachable' ? OFFLINE : HELD_UP, 'sending doubtful'];
            return [percent(send.progress), route, 'sending'];
        case 'ready': {
            const device = account.device(destination);
            if (device?.online) return ['On its way', route];
            return ['Waiting', device?.push ? `${name} was told. It gets this once Plop is open there.` : `${name} gets it when it's back online.`];
        }
        case 'delivered':
            return reason === 'unproven' ? ['Not confirmed', `The server says ${name} has it, but that couldn't be checked.`, 'doubtful'] : ['Delivered', route, 'delivered'];
        case 'canceled':
            if (outbox.isCanceling(send)) return ['Canceling', `This needs a connection. Until then ${name} may still get it.`, 'doubtful'];
            return reason === 'declined' ? ['Turned down', `${name} didn't take it.`] : ['Canceled', route];
        case 'expired':
            if (reason === 'forgotten') return ['Not confirmed', `Whether ${name} has it couldn't be checked.`, 'doubtful'];
            return ["Didn't send", `${name} didn't come online in time.`, 'failed'];
        default:
            return ["Didn't send", FAILED[reason] ?? `Something went wrong on ${name} or on the way.`, 'failed'];
    }
}

/** The same for something received. */
function describeReceived(item, inbox) {
    const { state, reason, senderName: name } = item;
    const route = withSize(`From ${name}`, item.size);
    switch (state) {
        case 'receiving': {
            const { part, trouble, details, waiting } = inbox.progressOf(item);
            if (trouble === 'storage_full') {
                const free = details.free > 0 ? `, and only ${size(details.free)} is free` : '';
                return ['No room', `${details.needed ? `It needs ${size(details.needed)}${free}. ` : ''}Delete something in your Inbox, or free some space on this device. It goes on by itself then.`, 'failed'];
            }
            if (trouble === 'storage_failed') return ['Waiting', "This device's storage doesn't answer. Close Plop and open it again.", 'failed'];
            if (trouble === 'untrusted') return ['Waiting', `This device doesn't trust ${name} any more. Approve it again in Settings, or decline this.`, 'doubtful'];
            if (trouble === 'signed_out') return ['Waiting', "It goes on when you're signed in again.", 'doubtful'];
            if (trouble === 'idle') return ['Waiting', route];
            if (trouble === 'displaced') return ['Waiting', 'Plop is open in another tab, which receives it.'];
            if (trouble) return ['Waiting', trouble === 'unreachable' ? OFFLINE : HELD_UP, 'doubtful'];
            if (waiting) return ['Waiting', `${name} is still sending it.`];
            return [percent(part), route];
        }
        case 'saved': return ['Received', route, 'delivered'];
        case 'declined': return ['Declined', route];
        case 'canceled': return ['Canceled', `${name} stopped sending it.`];
        case 'expired': return ["Didn't arrive", "It wasn't received in time.", 'failed'];
        default: return ["Didn't arrive", `${NOT_RECEIVED[reason] ?? 'Something went wrong here or on the way.'} Send it again from ${name}.`, 'failed'];
    }
}

function actionsOf({ send, item }) {
    if (item) return item.state === 'receiving' ? ['decline'] : [];
    const { state, reason } = send.record;
    if (send.unfinished) return ['cancel'];
    if ((state === 'delivered' && !reason) || send.record.item) return []; // a move is tried again in the Inbox
    return send.canRetry && !LASTING.includes(reason) ? ['retry', 'edit'] : ['edit'];
}

const ACTIONS = { cancel: 'Cancel', retry: 'Send again', edit: 'Edit', decline: 'Decline' };

export function createActivity({ account, outbox, inbox, tags, composer, panes }) {
    /** Everything that happened here, newest first. */
    const entries = () => [
        ...outbox.sends.map((send) => ({ key: send.key, at: send.record.at, title: send.record.title, send, isOver: !send.unfinished })),
        ...inbox.listed.map((item) => ({ key: item.id, at: item.at, title: titleOf(item) || 'Something', item, isOver: item.state !== 'receiving' })),
    ].sort((a, b) => b.at - a.at);

    const describe = ({ send, item }) => (send ? describeSent(send, account, outbox) : describeReceived(item, inbox));

    const DO = {
        cancel: ({ send }) => outbox.cancel(send),
        retry: ({ send }) => outbox.retry(send, tags.namesOf(send.record)),
        decline: ({ item }) => inbox.decline(item.id),
        async edit({ send }) {
            if (!composer.isEmpty && !await ask('Replace what you were writing?', 'Your unsent message and files make room for this one.', 'Replace')) return;
            await composer.edit(send);
            await outbox.dismiss(send);
            panes.go('send');
        },
    };

    async function remove(entry) {
        const place = entries().findIndex((e) => e.key === entry.key);
        await (entry.send ? outbox.dismiss(entry.send) : inbox.unlist(entry.item.id));
        render();
        const rows = $('activityList').children;
        refocus(rows[Math.min(place, rows.length - 1)]?.querySelector('button') ?? $('activityTitle'));
    }

    function make(entry) {
        const { title, send, isOver } = entry;
        const underway = send ? send.state === 'sending' : !isOver;
        const actions = actionsOf(entry);
        const act = (action) => ({ currentTarget }) => busy(currentTarget, async () => {
            try {
                await DO[action](entry);
            } catch (err) {
                setText(currentTarget.closest('.row').querySelector('.row-text'), problem(err));
            }
        });
        return el('li', {},
            icon(send ? 'sent' : 'received'),
            el('div', { className: 'row-main' }, el('p', { className: 'row-title', dir: 'auto' }, title), el('p', { className: 'row-text' })),
            el('span', { className: 'state' }),
            isOver && el('button', { type: 'button', className: 'icon-button', 'aria-label': `Remove ${title} from the list`, onclick: () => remove(entry) }, icon('close')),
            underway && el('progress', { max: 100, value: 0, 'aria-label': `${send ? 'Sending' : 'Receiving'} ${title}` }),
            actions.length > 0 && el('div', { className: 'buttons' }, ...actions.map((action) =>
                el('button', { type: 'button', className: 'button small quiet', onclick: act(action) }, ACTIONS[action]))));
    }

    function update(row, entry) {
        const [state, details, kind = ''] = describe(entry);
        row.className = `row ${kind}`;
        setText(row.querySelector('.state'), state);
        setText(row.querySelector('.row-text'), details);
        const progress = row.querySelector('progress');
        if (progress) progress.value = (entry.send ? entry.send.progress : inbox.progressOf(entry.item).part) * 100;
    }

    const said = new Map(); // what a screen reader was told about each of them

    function tell(all) {
        for (const entry of all) {
            const now = entry.send ? `${entry.send.state} ${outbox.isCanceling(entry.send)}` : entry.item.state;
            if (said.get(entry.key) === now) continue;
            if (said.has(entry.key) || !entry.isOver) announce(`${entry.title}: ${describe(entry).slice(0, 2).join('. ')}`);
            said.set(entry.key, now);
        }
    }

    /** How the newest of what was sent just now stands, for the pane it was sent from. */
    function renderLast() {
        const last = outbox.sends[0];
        const isRecent = last && last.key === composer.lastSent;
        show($('lastSent'), Boolean(isRecent));
        if (isRecent) setText($('lastSent').firstChild, `${last.record.title}: ${describeSent(last, account, outbox)[0]}`);
    }

    function render() {
        if (account.phase !== 'ready') return;
        const all = entries();
        updateList($('activityList'), all,
            ({ key, send, item }) => (send ? `${key} ${send.state} ${send.record.reason} ${send.canRetry}` : `${key} ${item.state}`), make, update);
        show($('activityEmpty'), all.length === 0);
        show($('activityHint'), outbox.busy || inbox.busy);
        setText($('activityHint'), outbox.busy ? 'Keep Plop open until everything is sent.' : 'Keep Plop open until everything is here.');
        panes.setCount('activity', all.filter(({ send, isOver }) => (send ? send.state === 'sending' : !isOver)).length);
        renderLast();
        tell(all);
    }

    let drawing = false;
    const draw = () => {
        if (drawing) return;
        drawing = true;
        requestAnimationFrame(() => {
            drawing = false;
            render();
        });
    };
    outbox.addEventListener('progress', draw);
    inbox.addEventListener('progress', draw);
    $('showActivity').addEventListener('click', () => panes.go('activity'));

    return { render };
}
