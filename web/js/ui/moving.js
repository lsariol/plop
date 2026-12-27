// Moving received things to a PC: choosing which, how it's getting on, and doing it before this device leaves.

import { defaultDestination, isUnreachable } from '../engine/destinations.js';
import { failedWords } from './activity.js';
import { isMoving, isWhole } from '../engine/parts.js';
import { renderDevices } from './devicelist.js';
import { $, busy, openDialog, setError, setText, show } from './dom.js';
import { count, duration, names, problem } from './words.js';

const things = (n) => count(n, 'thing', 'things');

export function createMoving({ account, inbox, outbox, mover }) {
    let place = null; // the PC that's chosen in the dialog

    // ─── Choosing a PC ────────────────────────────────────────────────────

    function renderPlaces() {
        const usual = defaultDestination(account);
        const places = mover.places.sort((a, b) => (b.id === usual) - (a.id === usual) || a.name.localeCompare(b.name));
        if (!places.some((d) => d.id === place)) place = (places.find((d) => d.id === usual) ?? places.find((d) => d.online) ?? places[0])?.id ?? null;
        renderDevices($('movePlaces'), places, place, (id) => {
            place = id;
            renderPlaces();
        });
        const device = account.device(place);
        const cannot = !device || isUnreachable(account, device);
        const hold = account.info?.policy.hold_seconds;
        setText(
            $('moveNote'),
            !device
                ? "There's no PC here any more that could take them."
                : cannot
                  ? `“${device.name}” is offline, so nothing can be moved there yet. Open Plop there first.`
                  : device.online
                    ? ''
                    : `“${device.name}” is offline. Your server keeps what's moved until it's back${hold ? `, for up to ${duration(hold)}` : ''}. Until then it's here too.`,
        );
        $('moveYes').disabled = cannot;
    }

    /** Asks where to and starts. Resolves to "yes" if things are being moved, "without" if they should stay, or nothing. */
    function choose(items, { title, text, yes = 'Move', without = null }) {
        setText($('moveTitle'), title);
        setText($('moveText'), text);
        setText($('moveYes'), yes);
        setText($('moveWithout'), without ?? '');
        show($('moveWithout'), Boolean(without));
        setError($('moveError'), null);
        place = null;
        renderPlaces();
        const others = $('moveForm').querySelectorAll('button:not(#moveYes)');
        return new Promise((resolve) => {
            let starting = null;
            const start = async () => {
                try {
                    await mover.start(items, account.device(place));
                    return true;
                } catch (err) {
                    setError($('moveError'), problem(err));
                    return false;
                }
            };
            $('moveForm').onsubmit = async (event) => {
                if (event.submitter?.value !== 'yes') return;
                event.preventDefault();
                if (starting) return;
                await busy($('moveYes'), async () => {
                    others.forEach((button) => {
                        button.disabled = true;
                    });
                    starting = start();
                    if (await starting) $('moveDialog').close('yes');
                    starting = null;
                    others.forEach((button) => {
                        button.disabled = false;
                    });
                });
            };
            $('moveDialog').oncancel = (event) => {
                if (starting) event.preventDefault();
            };
            // A browser may close it all the same. Then what counts is that things are being moved.
            openDialog($('moveDialog'), async (answer) => resolve((await starting) ? 'yes' : answer));
            $('moveTitle').focus();
        });
    }

    const canMove = (item) => !isMoving(item);
    /** Whether something of a thing isn't being moved, though perhaps other parts are. */
    const hasRest = (item) => canMove(item) || (!item.move && !isWhole(item, item.partMove.parts));

    /** `what` says how much that is, if it isn't all whole things. */
    const move = (items, what = things(items.length)) =>
        choose(items, {
            title: `Move ${what} to a PC?`,
            text: 'Each is deleted here once the PC has confirmed that it has it. Keep Plop open until then. If it closes, it goes on the next time.',
        });

    // ─── How it's getting on ──────────────────────────────────────────────

    const WHY = {
        canceled: () => 'You canceled it.',
        declined: (name) => `${name} didn't take it.`,
        expired: (name) => `${name} didn't come online in time.`,
        unproven: (name) => `The server says ${name} has it, but that couldn't be checked. Look there before you try again.`,
        forgotten: (name) => `Whether ${name} has it couldn't be checked. Look there before you try again.`,
        too_large_there: (name) => `${name} doesn't take files this big.`,
        unreadable: () => "Its files aren't all here any more.",
    };

    /** What a thing in the Inbox says about its move, or about that of some of its parts. */
    function about(item) {
        const unit = mover.unitOf(item);
        if (!unit) {
            const { name, what } = mover.arrivedAt(item) ?? {};
            return name ? `${name} got ${what} already.` : '';
        }
        if (!unit.parts) return standing(unit);
        const { text, files } = unit;
        return `${names([text && 'The message', files.length > 0 && count(files.length, 'file', 'files')].filter(Boolean))} of this: ${standing(unit)}`;
    }

    /** How the move of a thing, or of what was picked of it, stands. */
    function standing(item) {
        const { move: to } = item;
        if (to.failed) return `Not moved. ${WHY[to.failed]?.(to.name) ?? failedWords(to.failed, to.name)}`;
        const send = mover.sendOf(item);
        if (send?.state === 'sending' && !send.trouble) return `Moving to ${to.name}, ${Math.floor(send.progress * 100)}%`;
        if (send?.state === 'ready') return `Sent. ${to.name} hasn't confirmed it yet.`;
        return `Next to move to ${to.name}`;
    }

    /** What the whole move waits for, if anything. */
    function holdup() {
        const sends = mover.moving.map((item) => mover.sendOf(item)).filter(Boolean);
        const to = names([...new Set(mover.moving.map((item) => item.move.name))]);
        if (mover.trouble === 'elsewhere') return 'Plop is open in another tab, which moves them.';
        if (sends.some((s) => s.trouble === 'unreachable')) return 'No connection. It goes on by itself.';
        if (sends.some((s) => s.waitsForDirect))
            return `Something is too large for your server, so it waits for a direct connection to ${to}. Keep Plop open on both devices.`;
        if (sends.some((s) => s.state === 'sending')) return 'Keep Plop open until everything is moved.';
        if (mover.trouble === 'offline') return `${to} is offline. It goes on once Plop is open there.`;
        if (sends.some((s) => s.state === 'ready')) return `Waiting for ${to} to confirm. Nothing is deleted here before that.`;
        if (mover.trouble === 'full') return 'Too much is waiting for your devices already. It goes on when some of it has arrived.';
        return 'Keep Plop open until everything is moved.';
    }

    /** Shows the move's state in the Inbox, and in the dialog that waits for it. */
    function renderState(prefix) {
        const { moving, stuck, finished } = mover;
        const { total, done, names: places } = mover.progress;
        const left = `${things(stuck.length)} couldn't be moved to ${names(places)}`;
        setText(
            $(`${prefix}Text`),
            moving.length > 0
                ? `Moving to ${names(places)}: ${done} of ${total} done${stuck.length > 0 ? `, ${stuck.length} couldn't be moved` : ''}.`
                : stuck.length > 0
                  ? `${left}. ${stuck.length === 1 ? "It's" : "They're"} still here.`
                  : finished
                    ? `${things(finished.count)} moved to ${finished.name}.`
                    : '',
        );
        const bar = $(`${prefix}Bar`);
        show(bar, moving.length > 0);
        const underway = moving.reduce((sum, item) => sum + (mover.sendOf(item)?.progress ?? 0), 0);
        bar.value = total > 0 ? ((done + underway) / total) * 100 : 0;
        const why =
            moving.length > 0 ? holdup() : stuck.length === 1 || new Set(stuck.map(standing)).size === 1 ? standing(stuck[0]).replace('Not moved. ', '') : '';
        setText($(`${prefix}Why`), why);
        show($(`${prefix}Why`), Boolean(why));
    }

    function render() {
        const { moving, stuck, finished } = mover;
        const isReady = account.phase === 'ready';
        show($('moving'), isReady && (moving.length > 0 || stuck.length > 0 || Boolean(finished)));
        renderState('moving');
        show($('movingRetry'), moving.length === 0 && stuck.length > 0 && mover.places.length > 0);
        show($('movingStop'), moving.length > 0);
        show($('movingClose'), moving.length === 0);
        setText($('movingClose'), stuck.length > 0 ? 'Leave here' : 'OK');
        if ($('moveDialog').open) renderPlaces();
        if (!$('waitDialog').open) return;
        renderState('wait');
        if (!isReady || (moving.length === 0 && stuck.length === 0)) $('waitDialog').close(isReady ? 'yes' : '');
    }

    let drawing = false;
    outbox.addEventListener('progress', () => {
        if (drawing || mover.moving.length === 0) return;
        drawing = true;
        requestAnimationFrame(() => {
            drawing = false;
            render();
            for (const text of document.querySelectorAll('#inboxList .moves')) {
                const item = inbox.saved.find(({ id }) => id === text.closest('.item').dataset.id);
                if (item && mover.unitOf(item)) setText(text, about(item));
            }
        });
    });

    $('movingRetry').addEventListener('click', () => move(mover.stuck));
    $('movingStop').addEventListener('click', () => busy($('movingStop'), () => mover.stop()));
    $('movingClose').addEventListener('click', () =>
        busy($('movingClose'), async () => {
            await mover.stop();
            mover.dismissFinished();
            $('inboxTitle').focus();
        }),
    );

    // ─── Before this device leaves ────────────────────────────────────────

    /** Waits until everything was moved, or the person decides. Resolves to whether to go on. */
    const wait = (doing) =>
        new Promise((resolve) => {
            if (mover.moving.length === 0 && mover.stuck.length === 0) return resolve(true);
            setText($('waitGoOn'), `${doing} without waiting`);
            openDialog($('waitDialog'), (answer) => resolve(answer === 'yes'));
            render();
            $('waitTitle').focus();
        });

    return {
        about,
        canMove,
        move,
        render,
        /** Offers to move what's here before it's erased. Resolves to whether to go on with what the person was doing. */
        async first(doing) {
            const items = inbox.saved.filter(hasRest); // all of each, since only one move of a thing can be underway
            if (mover.places.length > 0 && items.length > 0) {
                const answer = await choose(items, {
                    title: "Move what's here to a PC first?",
                    text: `${count(items.length, 'thing is', 'things are')} in the Inbox on this device, and leaving erases ${items.length === 1 ? 'it' : 'them'}. Moving deletes each here only once the PC has confirmed that it has it.`,
                    yes: 'Move first',
                    without: `${doing} without moving`,
                });
                if (answer !== 'yes') return answer === 'without';
            }
            return wait(doing);
        },
    };
}
