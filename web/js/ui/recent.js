// The list of what this device sent, and how each send stands.

import { $, ask, busy, el, icon, refocus, setText, show, updateList } from './dom.js';
import { size } from './words.js';

/** Problems that sending the same again wouldn't solve. */
const LASTING = ['changed', 'unreadable', 'destination_revoked', 'destination_gone'];

const OUTDATED = 'Plop on that device is too old. Update it there, then send it again.';

const FAILED = {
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

/** How a send stands: a word for the edge of its row, what's below its name, and how it looks. */
function describe(send, account, outbox) {
    const { state, reason, destinationName: name, destination } = send.record;
    const route = `To ${name}${send.size > 0 ? `, ${size(send.size)}` : ''}`;
    switch (state) {
        case 'sending':
            if (send.trouble === 'signed_out') return ['Waiting', "It goes on when you're signed in again.", 'sending doubtful'];
            if (send.trouble) return ['Waiting', 'No connection. It goes on by itself.', 'sending doubtful'];
            return [`${Math.floor(send.progress * 100)}%`, route, 'sending'];
        case 'ready':
            return account.device(destination)?.online ? ['On its way', route] : ['Waiting', `${name} gets it when it's back online.`];
        case 'delivered':
            return reason === 'unproven' ? ['Not confirmed', `The server says ${name} has it, but that couldn't be checked.`, 'doubtful'] : ['Delivered', route, 'delivered'];
        case 'canceled':
            if (outbox.isCanceling(send)) return ['Canceling', `This needs a connection. Until then ${name} may still get it.`, 'doubtful'];
            return reason === 'declined' ? ['Turned down', `${name} didn't take it.`] : ['Canceled', route];
        case 'expired':
            return ["Didn't send", `${name} didn't come online in time.`, 'failed'];
        default:
            return ["Didn't send", FAILED[reason] ?? `Something went wrong on ${name} or on the way.`, 'failed'];
    }
}

function actions(send) {
    const { state, reason } = send.record;
    if (state === 'sending' || state === 'ready') return ['cancel'];
    if (state === 'delivered' && !reason) return [];
    return send.canRetry && !LASTING.includes(reason) ? ['retry', 'edit'] : ['edit'];
}

const ACTIONS = { cancel: 'Cancel', retry: 'Send again', edit: 'Edit' };

export function createRecent({ account, outbox, composer }) {
    async function act(action, send) {
        if (action === 'cancel') return outbox.cancel(send);
        if (action === 'retry') return outbox.retry(send);
        if (!composer.isEmpty && !await ask('Replace what you were writing?', 'Your unsent message and files make room for this one.', 'Replace')) return;
        await composer.edit(send);
        await outbox.dismiss(send);
        window.scrollTo({ top: 0 });
    }

    async function remove(send) {
        const place = outbox.sends.indexOf(send);
        await outbox.dismiss(send);
        const rows = $('recentList').children;
        refocus(rows[Math.min(place, rows.length - 1)]?.querySelector('button') ?? $('recentTitle'));
    }

    function make(send) {
        const { record } = send;
        const finished = record.state !== 'sending' && record.state !== 'ready';
        return el('li', {},
            el('div', { className: 'row-main' }, el('p', { className: 'row-title' }, record.title), el('p', { className: 'row-text' })),
            el('span', { className: 'state' }),
            finished && el('button', { type: 'button', className: 'icon-button', 'aria-label': `Remove ${record.title} from the list`, onclick: () => remove(send) }, icon('close')),
            record.state === 'sending' && el('progress', { max: 100, value: 0, 'aria-label': `Sending ${record.title}` }),
            actions(send).length > 0 && el('div', { className: 'buttons' }, ...actions(send).map((action) =>
                el('button', { type: 'button', className: 'button small quiet', onclick: ({ currentTarget }) => busy(currentTarget, () => act(action, send)) }, ACTIONS[action]))));
    }

    function update(row, send) {
        const [state, details, kind = ''] = describe(send, account, outbox);
        row.className = `row ${kind}`;
        setText(row.querySelector('.state'), state);
        setText(row.querySelector('.row-text'), details);
        const progress = row.querySelector('progress');
        if (progress) progress.value = send.progress * 100;
    }

    const said = new Map(); // what a screen reader was told about each send

    function announce() {
        for (const send of outbox.sends) {
            const now = `${send.state} ${outbox.isCanceling(send)}`;
            if (said.get(send.key) === now) continue;
            if (said.has(send.key) || send.state === 'sending') setText($('recentStatus'), `${send.record.title}: ${describe(send, account, outbox).slice(0, 2).join('. ')}`);
            said.set(send.key, now);
        }
    }

    function render() {
        if (account.phase !== 'ready') return;
        updateList($('recentList'), outbox.sends, (s) => `${s.key} ${s.state} ${s.record.reason} ${s.canRetry}`, make, update);
        show($('recentEmpty'), outbox.sends.length === 0);
        show($('recentHint'), outbox.busy);
        announce();
    }

    let drawing = false;
    outbox.addEventListener('progress', () => {
        if (drawing) return;
        drawing = true;
        requestAnimationFrame(() => {
            drawing = false;
            render();
        });
    });

    return { render };
}
