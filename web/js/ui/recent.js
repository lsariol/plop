// The list of what this device sent, and how each send stands.

import { $, ask, busy, el, icon, setText, show, updateList } from './dom.js';

const STATES = {
    sending: { icon: 'file', kind: 'sending' },
    ready: { icon: 'clock', kind: 'ready' },
    delivered: { icon: 'check', kind: 'delivered' },
    canceled: { icon: 'stopped', kind: 'canceled' },
    expired: { icon: 'problem', kind: 'failed' },
    failed: { icon: 'problem', kind: 'failed' },
};

/** Problems that sending the same again wouldn't solve. */
const LASTING = ['changed', 'unreadable', 'destination_revoked', 'destination_gone'];

const OUTDATED = 'Plop on that device is too old. Update it there, then send it again.';

const FAILED = {
    changed: 'a file changed or moved. Choose it again.',
    unreadable: "a file can't be read any more. Choose it again.",
    closed: 'Plop was closed before everything was sent.',
    content_lost: 'the server lost part of it. Send it again.',
    chunks_lost: 'part of it was lost on the way. Send it again.',
    quota_full: 'too much is waiting for your devices already. Try again when some of it has arrived.',
    too_large: 'this is more than your account takes at once.',
    destination_offline: 'that device is offline. Open Plop there first.',
    destination_revoked: 'that device was removed from your account.',
    destination_gone: "that device isn't in your account any more.",
    sender_revoked: 'this device was removed from the account.',
    unsupported_version: OUTDATED,
    unsupported_codec: OUTDATED,
    ...Object.fromEntries(['invalid_signature', 'cannot_open', 'invalid_manifest', 'invalid_chunk', 'wrong_size', 'invalid_trailer', 'digest_mismatch']
        .map((reason) => [reason, 'it arrived damaged and was thrown away. Send it again.'])),
};

function words(send, account) {
    const { state, reason, destinationName: name } = send.record;
    switch (state) {
        case 'sending':
            if (send.trouble === 'signed_out') return `Waiting until you're signed in again`;
            if (send.trouble) return `Waiting for a connection. It goes on by itself.`;
            return `Sending to ${name}, ${Math.floor(send.progress * 100)}%`;
        case 'ready':
            return account.device(send.record.destination)?.online ? `On its way to ${name}` : `Waiting for ${name} to come online`;
        case 'delivered':
            return reason === 'unproven' ? `The server says ${name} has it, but that couldn't be checked` : `Delivered to ${name}`;
        case 'canceled':
            return reason === 'declined' ? `${name} turned it down` : 'Canceled';
        case 'expired':
            return `Not delivered: ${name} didn't come online in time`;
        default:
            return `Couldn't send: ${FAILED[reason] ?? `something went wrong on ${name} or on the way.`}`;
    }
}

function actions(send) {
    const { state, reason } = send.record;
    if (state === 'sending' || state === 'ready') return ['cancel'];
    if (state === 'delivered') return [];
    return send.canRetry && !LASTING.includes(reason) ? ['retry', 'edit'] : ['edit'];
}

const ACTIONS = { cancel: 'Cancel', retry: 'Send again', edit: 'Edit' };

export function createRecent({ account, outbox, composer }) {
    async function act(action, send) {
        if (action === 'cancel') return outbox.cancel(send);
        if (action === 'retry') return outbox.retry(send);
        if (!composer.isEmpty && !await ask('Replace what you were writing?', 'Your unsent message and files make room for this one.', 'Replace')) return;
        composer.edit(send);
        await outbox.dismiss(send);
        window.scrollTo({ top: 0 });
    }

    function make(send) {
        const { record } = send;
        const finished = record.state !== 'sending' && record.state !== 'ready';
        const { icon: name, kind } = STATES[record.state];
        const own = record.state !== 'sending' ? name : record.files === 0 ? 'message' : 'file';
        const unproven = record.reason === 'unproven';
        return el('li', { className: `row ${unproven ? 'failed' : kind}` },
            icon(unproven ? 'problem' : own),
            el('div', { className: 'row-main' }, el('p', { className: 'row-title' }, record.title), el('p', { className: 'row-text' })),
            finished && el('button', { type: 'button', className: 'icon-button', 'aria-label': `Remove ${record.title} from the list`, onclick: () => outbox.dismiss(send) }, icon('close')),
            record.state === 'sending' && el('progress', { max: 100, value: 0, 'aria-label': `Sending ${record.title}` }),
            actions(send).length > 0 && el('div', { className: 'buttons' }, ...actions(send).map((action) =>
                el('button', { type: 'button', className: 'button small quiet', onclick: ({ currentTarget }) => busy(currentTarget, () => act(action, send)) }, ACTIONS[action]))));
    }

    function update(row, send) {
        setText(row.querySelector('.row-text'), words(send, account));
        const progress = row.querySelector('progress');
        if (progress) progress.value = send.progress * 100;
    }

    const said = new Map(); // the state of each send a screen reader was told

    function announce() {
        for (const send of outbox.sends) {
            if (said.get(send.key) === send.state) continue;
            if (said.has(send.key) || send.state === 'sending') setText($('recentStatus'), `${send.record.title}: ${words(send, account)}`);
            said.set(send.key, send.state);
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
