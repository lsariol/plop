// The list of what this device sent and received, and how each of them stands.

import { titleOf } from '../engine/summary.js';
import { $, announce, ask, busy, el, icon, refocus, setText, show, updateList } from './dom.js';
import { count, moment, names, problem, size, speed, timeLeft, when } from './words.js';

/** Problems that sending the same files again wouldn't solve, and those that another device solves. */
const LASTING = ['changed', 'unreadable'];
const NOT_THERE = ['destination_revoked', 'destination_gone'];
/** What the person sees of how far each file is, in one thing with a great many. */
const FILES_SHOWN = 100;
const AGAIN_AFTER = 1_000;

const OFFLINE = 'No connection. It goes on by itself.';
const HELD_UP = 'Something is holding it up. Plop keeps trying.';
const SLOW = 'The connection is slow.';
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
    fault: 'Something went wrong on this device. Send it again.',
    ...Object.fromEntries(
        ['invalid_signature', 'cannot_open', 'invalid_manifest', 'invalid_chunk', 'wrong_size', 'invalid_trailer', 'digest_mismatch'].map((reason) => [
            reason,
            'It arrived damaged and was thrown away. Send it again.',
        ]),
    ),
};

/** Why something didn't get to a device, and what to do about it. */
export function failedWords(reason, name) {
    if (reason === 'no_direct')
        return `There was no direct connection to ${name} in time, and your server can't keep this much. Send it again once both devices are connected.`;
    if (reason === 'direct_off')
        return `${name} takes no direct connections any more, and your server can't keep this much. Allow them there, or send it in parts.`;
    return FAILED[reason] ?? `Something went wrong on ${name} or on the way.`;
}

const DAMAGED = ['invalid_signature', 'cannot_open', 'invalid_manifest', 'invalid_chunk', 'wrong_size', 'invalid_trailer', 'digest_mismatch'];

const NOT_RECEIVED = {
    chunks_lost: 'Part of it was lost on the way.',
    content_lost: 'The server lost part of it.',
    unsupported_version: 'It was made by a newer Plop. Open Plop here again to update it.',
    unsupported_codec: 'It was made by a newer Plop. Open Plop here again to update it.',
    ...Object.fromEntries(DAMAGED.map((reason) => [reason, 'It arrived damaged and was thrown away.'])),
};

const STAGES = { preparing: 'Preparing', waiting: 'Waiting', connecting: 'Connecting', moving: 'Moving', finishing: 'Finishing', paused: 'Paused' };
/** What held something up, for its details. */
const HELD = {
    unreachable: 'No connection',
    cut_short: 'The connection was too slow',
    signed_out: 'Signed out',
    storage_full: 'No room on this device',
    storage_failed: "This device's storage didn't answer",
    digest_mismatch: 'A part arrived damaged',
    untrusted: "The sender wasn't trusted",
    rate_limited: 'Too many requests at once',
    buffer_full: 'The server had no room for more',
    quota_full: 'The server was full',
    unavailable: "The server wasn't available",
    internal: 'Something went wrong on the server',
};
/** What's in the way of something that waits. */
const obstacle = (trouble) =>
    ({ unreachable: OFFLINE, cut_short: `${SLOW} Plop keeps trying.`, quota_full: 'The server is full. Plop keeps trying.' })[trouble] ?? HELD_UP;
const NEXT = 'It waits for its turn.';
/** About something that's more than the server keeps. */
function waitsForDirect(name, account) {
    if (!account.allowsDirect) return `This is too large for your server. Turn on direct connections in Settings, or send it in smaller parts.`;
    return `Waits for a direct connection to ${name}. Keep Plop open on both devices.`;
}

const percent = (part) => `${Math.floor(part * 100)}%`;
const withSize = (route, bytes) => (bytes > 0 ? `${route}, ${size(bytes)}` : route);

export const onceResumed = (name) => `It goes to ${name} once you resume it.`;
/** Which way something went or goes. */
function routeWords({ route, directBytes, serverBytes }, name, isSent) {
    if (route === 'direct') return `Directly ${isSent ? 'to' : 'from'} ${name}`;
    if (route === 'both') return `${size(directBytes)} directly, ${size(serverBytes)} through your server`;
    return 'Through your server';
}
/** Whether nothing of a send went to the device that was chosen instead of another. */
const isNotBegun = ({ progress, record }) => progress === 0 && record.takenBack?.length > 0;

/** How a send stands: a word for the edge of its row, what's below its name, and how it looks. */
export function describeSent(send, account, outbox) {
    const [state, details, kind] = describeWhereItWent(send, account, outbox);
    const others = send.alsoReceivedBy;
    return [state, others.length > 0 ? `${details.replace(/\.?$/, '.')} ${names(others)} received it too.` : details, kind];
}

function describeWhereItWent(send, account, outbox) {
    const { state, reason, destinationName: name, destination } = send.record;
    const route = withSize(`To ${name}`, send.size);
    switch (state) {
        case 'sending':
            if (send.trouble === 'signed_out') return ['Waiting', "It goes on when you're signed in again.", 'sending doubtful'];
            if (send.trouble) return ['Waiting', obstacle(send.trouble), 'sending doubtful'];
            if (send.stage === 'paused') return ['Paused', isNotBegun(send) ? onceResumed(name) : `${route}. ${percent(send.progress)} is sent.`, 'sending'];
            if (send.waitsForDirect) return ['Waiting', waitsForDirect(name, account), 'sending'];
            if (send.stage === 'waiting')
                return [
                    'Waiting',
                    send.holdup === 'buffer_full' ? `${name} has to get some of it first. It goes on by itself.` : send.holdup ? obstacle(send.holdup) : NEXT,
                    'sending',
                ];
            return [percent(send.progress), send.isSlow ? `${route}. ${SLOW}` : route, 'sending'];
        case 'ready': {
            const device = account.device(destination);
            if (device?.online) return ['On its way', route];
            return ['Waiting', device?.push ? `${name} was told. It gets this once Plop is open there.` : `${name} gets it when it's back online.`];
        }
        case 'delivered':
            if (send.record.notSentTo && !reason)
                return ['Delivered', `${name} received it already, so it didn't go to ${send.record.notSentTo}.`, 'delivered'];
            return reason === 'unproven'
                ? ['Not confirmed', `The server says ${name} has it, but that couldn't be checked.`, 'doubtful']
                : ['Delivered', route, 'delivered'];
        case 'canceled':
            if (outbox.isCanceling(send)) return ['Canceling', `This needs a connection. Until then ${name} may still get it.`, 'doubtful'];
            return reason === 'declined' ? ['Turned down', `${name} didn't take it.`] : ['Canceled', route];
        case 'expired':
            if (reason === 'forgotten') return ['Not confirmed', `Whether ${name} has it couldn't be checked.`, 'doubtful'];
            return ["Didn't send", `${name} didn't come online in time.`, 'failed'];
        default:
            return ["Didn't send", failedWords(reason, name), 'failed'];
    }
}

/** The same for something received. */
function describeReceived(item, account, inbox) {
    const { state, reason, senderName: name } = item;
    const route = withSize(`From ${name}`, item.size);
    switch (state) {
        case 'receiving': {
            const { part, trouble, details, stage, isSlow, keptUntil, needsDirect } = inbox.progressOf(item);
            if (stage === 'paused')
                return ['Paused', `${route}. ${percent(part)} is here.${keptUntil ? ` Your server keeps the rest until ${moment(keptUntil)}.` : ''}`];
            if (trouble === 'storage_full') {
                const free = details.free > 0 ? `, and only ${size(details.free)} is free` : '';
                return [
                    'No room',
                    `${details.needed ? `It needs ${size(details.needed)}${free}. ` : ''}Delete something in your Inbox, or free some space on this device. It goes on by itself then.`,
                    'failed',
                ];
            }
            if (trouble === 'storage_failed') return ['Waiting', "This device's storage doesn't answer. Close Plop and open it again.", 'failed'];
            if (trouble === 'untrusted')
                return ['Waiting', `This device doesn't trust ${name} any more. Approve it again in Settings, or decline this.`, 'doubtful'];
            if (trouble === 'signed_out') return ['Waiting', "It goes on when you're signed in again.", 'doubtful'];
            if (trouble === 'idle') return ['Waiting', route];
            if (trouble === 'displaced') return ['Waiting', 'Plop is open in another tab, which receives it.'];
            if (trouble) return ['Waiting', obstacle(trouble), 'doubtful'];
            if (stage === 'waiting_for_device' && needsDirect) {
                return [
                    'Waiting',
                    account.allowsDirect
                        ? `Waits for a direct connection to ${name}, since it's too large for your server. Keep Plop open on both devices.`
                        : 'This is too large for your server. Turn on direct connections in Settings to get it.',
                ];
            }
            if (stage === 'waiting_for_device') return ['Waiting', `${name} is still sending it.`];
            if (stage === 'waiting') return ['Waiting', NEXT];
            return [percent(part), isSlow ? `${route}. ${SLOW}` : route];
        }
        case 'saved':
            return ['Received', route, 'delivered'];
        case 'declined':
            return ['Declined', route];
        case 'canceled':
            return ['Canceled', `${name} stopped sending it.`];
        case 'expired':
            return ["Didn't arrive", "It wasn't received in time.", 'failed'];
        default:
            return ["Didn't arrive", `${NOT_RECEIVED[reason] ?? 'Something went wrong here or on the way.'} Send it again from ${name}.`, 'failed'];
    }
}

const ACTIONS = {
    pause: 'Pause',
    resume: 'Resume',
    wake: 'Try now',
    retry: 'Send again',
    redirect: 'Another device',
    edit: 'Edit',
    cancel: 'Cancel',
    decline: 'Decline',
};

export function createActivity({ account, outbox, inbox, tags, composer, redirecting, panes }) {
    const open = new Set(); // the keys of those whose details are shown

    /** Everything that happened here, newest first. */
    const entries = () =>
        [
            ...outbox.sends.map((send) => ({ key: send.key, at: send.record.at, title: send.record.title, send, isOver: !send.unfinished })),
            ...inbox.listed.map((item) => ({ key: item.id, at: item.at, title: titleOf(item) || 'Something', item, isOver: item.state !== 'receiving' })),
        ].sort((a, b) => b.at - a.at);

    /** What can be done with something, as it stands. */
    function actionsOf({ send, item }) {
        if (item) {
            if (item.state !== 'receiving') return [];
            const { stage, trouble } = inbox.progressOf(item);
            if (stage === 'paused') return ['resume', 'decline'];
            if (trouble) return ['signed_out', 'displaced', 'idle', 'untrusted'].includes(trouble) ? ['decline'] : ['wake', 'decline'];
            return item.size > 0 && ['waiting', 'connecting', 'moving'].includes(stage) ? ['pause', 'decline'] : ['decline'];
        }
        const { state, reason, item: isMove } = send.record;
        const elsewhere = redirecting.canGoElsewhere(send) ? ['redirect'] : [];
        if (state === 'ready') return [...elsewhere, 'cancel'];
        if (state === 'sending') {
            if (send.isPaused) return ['resume', ...elsewhere, 'cancel'];
            if (send.trouble) return send.trouble === 'signed_out' ? ['cancel'] : ['wake', ...elsewhere, 'cancel'];
            if (send.stage === 'waiting' && send.holdup) return [...(isMove ? [] : ['pause']), 'wake', ...elsewhere, 'cancel'];
            return [...(send.size > 0 && !isMove && send.stage !== 'finishing' ? ['pause'] : []), ...elsewhere, 'cancel'];
        }
        if ((state === 'delivered' && !reason) || isMove) return []; // a move is tried again in the Inbox
        if (!send.canRetry || LASTING.includes(reason)) return ['edit'];
        return [...(NOT_THERE.includes(reason) ? [] : ['retry']), ...elsewhere, 'edit'];
    }

    const describe = ({ send, item }) => (send ? describeSent(send, account, outbox) : describeReceived(item, account, inbox));

    const DO = {
        pause: ({ send, item }) => (send ? outbox.pause(send) : inbox.setPaused(item.id, true)),
        resume: ({ send, item }) => (send ? outbox.resume(send) : inbox.setPaused(item.id, false)),
        wake: ({ send }) => (send ? outbox : inbox).wake(),
        redirect: ({ send }) => redirecting.open(send),
        cancel: ({ send }) => outbox.cancel(send),
        retry: ({ send }) => outbox.retry(send, tags.namesOf(send.record)),
        decline: ({ item }) => inbox.decline(item.id),
        async edit({ send }) {
            if (!composer.isEmpty && !(await ask('Replace what you were writing?', 'Your unsent message and files make room for this one.', 'Replace'))) return;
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
        const next = rows[Math.min(place, rows.length - 1)];
        refocus(next?.querySelector('.remove:not([hidden])') ?? next?.querySelector('button') ?? $('activityTitle'));
    }

    const isUnderway = ({ send, isOver }) => (send ? send.state === 'sending' : !isOver);

    /** The speed and what's left of something that moves, or else what it's at. */
    function paceOf(stage, { speed: bytes, secondsLeft }) {
        if (stage !== 'moving') return ['preparing', 'connecting', 'finishing'].includes(stage) ? STAGES[stage] : '';
        return bytes ? [secondsLeft && timeLeft(secondsLeft), speed(bytes)].filter(Boolean).join(', ') : STAGES.moving;
    }

    /** What a tap on something shows about it, as pairs of a name and a value. */
    function factsOf(entry) {
        const { send, item } = entry;
        const progress = item ? inbox.progressOf(item) : null;
        const how = (send ? send.how : (progress.how ?? item.how)) ?? {};
        const { saved, repeated, problem: held } = how;
        const isMoving = isUnderway(entry);
        const stage = send ? send.stage : isMoving && progress.stage;
        const name = send ? send.record.destinationName : item.senderName;
        const total = (send ?? item).size;
        const done = (send ? send.progress : progress.part) * total;
        return [
            stage && ['Now', STAGES[stage] ?? `Waiting for ${name}`],
            [send || isMoving ? 'Started' : item.state === 'saved' ? 'Arrived' : 'Ended', when((send?.record ?? item).at)],
            total > 0 && (isMoving ? [send ? 'Sent' : 'Received', `${size(Math.floor(done))} of ${size(total)}`] : ['Size', size(total)]),
            how.route && ['Route', routeWords(how, name, Boolean(send))],
            saved >= 1000 && ['Compression saved', size(saved)],
            repeated > 0 && [send ? 'Sent again' : 'Fetched again', count(repeated, 'part', 'parts')],
            held && ['Last problem', HELD[held] ?? 'Something went wrong on this device'],
        ].filter(Boolean);
    }

    /** How far each file is, of several that are on their way. */
    function filesOf(entry) {
        const { send, item } = entry;
        const files = send ? send.content?.files : item.files;
        if (!isUnderway(entry) || !(files?.length > 1)) return [];
        const done = send ? send.filesDone : inbox.filesDone(item);
        return files
            .slice(0, FILES_SHOWN)
            .map((file, i) => ({ number: i, name: file.name, state: done[i] >= file.size ? 'Done' : `${size(Math.floor(done[i]))} of ${size(file.size)}` }));
    }

    function renderDetails(row, entry) {
        const isOpen = open.has(entry.key);
        const details = row.querySelector('.details');
        row.querySelector('.row-open').setAttribute('aria-expanded', isOpen);
        show(details, isOpen);
        if (!isOpen) return details.replaceChildren();
        if (!details.firstChild) details.append(el('dl', { className: 'facts' }), el('ul', { className: 'parts', 'aria-label': 'Files' }));
        const [facts, files] = details.children;
        updateList(
            facts,
            factsOf(entry),
            ([name]) => name,
            ([name]) => el('div', {}, el('dt', {}, name), el('dd')),
            (fact, [, value]) => setText(fact.lastChild, value),
        );
        updateList(
            files,
            filesOf(entry),
            ({ number }) => String(number),
            ({ name }) => el('li', {}, el('bdi', { className: 'file-name' }, name), el('span', { className: 'size' })),
            (line, { state }) => setText(line.lastChild, state),
        );
        show(files, files.children.length > 0);
    }

    function make(entry) {
        const { title, send, key } = entry;
        const id = `details-${key}`;
        const toggle = () => {
            if (!open.delete(key)) open.add(key);
            render();
        };
        return el(
            'li',
            {},
            icon(send ? 'sent' : 'received'),
            el(
                'button',
                { type: 'button', className: 'row-main row-open', 'aria-expanded': 'false', 'aria-controls': id, onclick: toggle },
                el('span', { className: 'row-title', dir: 'auto' }, title),
                el('span', { className: 'row-text' }),
                el('span', { className: 'row-text pace' }),
            ),
            el('span', { className: 'state' }),
            el(
                'button',
                { type: 'button', className: 'icon-button remove', 'aria-label': `Remove ${title} from the list`, onclick: () => remove(entry) },
                icon('close'),
            ),
            el('progress', { max: 100, value: 0, 'aria-label': `${send ? 'Sending' : 'Receiving'} ${title}` }),
            el('div', { className: 'details', id }),
            el('div', { className: 'buttons' }),
        );
    }

    function makeAction(action, entry, row) {
        return el(
            'button',
            {
                type: 'button',
                className: 'button small quiet',
                onclick: ({ currentTarget }) =>
                    busy(currentTarget, async () => {
                        try {
                            await DO[action](entry);
                        } catch (err) {
                            setText(row.querySelector('.row-text'), problem(err));
                            return;
                        }
                        render();
                        refocus(row.querySelector('.buttons button:enabled') ?? row.querySelector('.row-open'));
                    }),
            },
            ACTIONS[action],
        );
    }

    function update(row, entry) {
        const { send, item, isOver } = entry;
        const [state, details, kind = ''] = describe(entry);
        const isMoving = isUnderway(entry);
        const { stage, pace, part } = send ? { stage: send.stage, pace: send.pace, part: send.progress } : inbox.progressOf(item);
        row.className = `row ${kind}`;
        setText(row.querySelector('.state'), state);
        setText(row.querySelector('.row-text'), details);
        const paced = isMoving ? paceOf(stage, pace) : '';
        setText(row.querySelector('.pace'), paced);
        show(row.querySelector('.pace'), Boolean(paced));
        const bar = row.querySelector('progress');
        bar.value = part * 100;
        show(bar, isMoving);
        show(row.querySelector('.remove'), isOver);
        renderDetails(row, entry);
        const buttons = row.lastElementChild;
        const had = buttons.contains(document.activeElement);
        updateList(
            buttons,
            actionsOf(entry),
            (action) => action,
            (action) => makeAction(action, entry, row),
            () => {},
        );
        show(buttons, buttons.children.length > 0);
        if (had) refocus(buttons.querySelector('button') ?? row.querySelector('.row-open'));
    }

    const said = new Map(); // what a screen reader was told about each of them

    function tell(all) {
        for (const entry of all) {
            const { send, item } = entry;
            const now = send ? `${send.state} ${send.isPaused} ${outbox.isCanceling(send)}` : `${item.state} ${Boolean(item.paused)}`;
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
        updateList($('activityList'), all, ({ key }) => key, make, update);
        const keys = new Set(all.map(({ key }) => key));
        for (const key of open) if (!keys.has(key)) open.delete(key);
        show($('activityEmpty'), all.length === 0);
        show($('activityHint'), outbox.busy || inbox.busy);
        setText($('activityHint'), outbox.busy ? 'Keep Plop open until everything is sent.' : 'Keep Plop open until everything is here.');
        panes.setCount('activity', all.filter(({ send, isOver }) => (send ? send.state === 'sending' : !isOver)).length);
        renderLast();
        tell(all);
        // Something that stands still says nothing, and then its speed has to go down here.
        clearTimeout(again);
        if (all.some((entry) => isUnderway(entry) && (entry.send ?? inbox.progressOf(entry.item)).stage === 'moving')) again = setTimeout(draw, AGAIN_AFTER);
    }

    let again; // a timer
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
