// Settings: the account's devices, where things go, notifications, what's kept here, the password, and leaving.

import { clientName } from '../engine/api.js';
import { shortId } from '../engine/account.js';
import { hasDefaults, limitsOf } from '../engine/destinations.js';
import { canConnect } from '../engine/direct.js';
import { platformName } from '../engine/platform.js';
import { $, ask, busy, el, openDialog, refocus, setError, setText, show, updateList } from './dom.js';
import { CANNOT_RECEIVE, deleteAll } from './inbox.js';
import { ago, count, duration, names, presence, problem, size, thisDevice } from './words.js';

const TAGS_PATIENCE = 3_000;

/** What a device says it is and the part of its ID that nobody can make up. */
export const deviceText = (d) => [d.platform === 'windows' ? 'Windows PC' : platformName(d.platform), `code ${shortId(d.id)}`].filter(Boolean).join(', ');

export function createSettings({ account, introductions, outbox, inbox, tags, push, notifying, mover, moving, composer, compare, invite, tell }) {
    let removing = null;
    let renaming = null;

    /** Connects a dialog's form to what it does. It closes when that worked, and `next` gets the focus if its button is gone. */
    function form(name, act, { own, next } = {}) {
        const dialog = $(`${name}Dialog`);
        const button = $(`${name}Button`);
        $(`${name}Form`).addEventListener('submit', async (event) => {
            event.preventDefault();
            await busy(button, async () => {
                setError($(`${name}Error`), null);
                try {
                    if ((await act()) === false) return;
                    dialog.close();
                    refocus(next?.());
                } catch (err) {
                    setError($(`${name}Error`), problem(err, own));
                }
            });
        });
        dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
        return () => {
            setError($(`${name}Error`), null);
            openDialog(dialog);
        };
    }

    // ─── Devices ──────────────────────────────────────────────────────────

    const openRename = form(
        'rename',
        async () => {
            const name = $('renameName').value.trim();
            if (!name) {
                setError($('renameError'), 'Enter a name.');
                return false;
            }
            await account.rename(renaming, name);
        },
        { next: () => [...$('deviceList').children].find((row) => row.dataset.key.startsWith(renaming))?.querySelector('[aria-label^="Rename"]') },
    );

    function rename(d) {
        renaming = d.id;
        $('renameName').value = d.name;
        openRename();
        $('renameName').select();
    }

    const chosen = () => [...$('removeChoices').querySelectorAll('input:checked')];

    const chosenTo = (what) =>
        chosen()
            .filter((c) => c.value === what)
            .map((c) => c.name);

    const openRemove = form(
        'remove',
        async () => {
            const lost = [...$('removeChoices').children].length;
            if (chosen().length < lost) {
                setError($('removeError'), 'Choose for each device whether to keep it.');
                return false;
            }
            const keepsReceived = !$('removeInbox').hidden && $('removeForm').elements.inbox.value === 'keep';
            await account.removeDevice(removing, { keep: new Set(chosenTo('keep')), others: chosenTo('remove'), keepsReceived });
        },
        { next: () => ($('settingsView').hidden ? $('sendTitle') : $('devicesTitle')) },
    );

    /** What becomes of the Inbox is asked only about phones and browsers. A PC's files are its owner's. */
    function renderInboxChoice() {
        const withInbox = [removing, ...chosenTo('remove')].filter((id) => account.device(id)?.kind === 'web');
        const canChoose = account.features.includes('keep_received');
        show($('removeInbox'), canChoose && withInbox.length > 0);
        setText(
            $('removeReceived'),
            account.device(removing)?.kind !== 'web'
                ? 'What it received stays on it.'
                : canChoose
                  ? 'Files saved outside of Plop on it stay.'
                  : "What's still in Plop's Inbox there is erased when Plop next opens there with a connection. Files saved outside of Plop on it stay.",
        );
        if (withInbox.length === 0) return;
        setText(
            $('removeInboxTitle'),
            withInbox.length > 1
                ? 'What should happen to the Inbox of each phone and browser you remove here?'
                : withInbox[0] === removing
                  ? 'What should happen to its Inbox?'
                  : `What should happen to the Inbox of “${account.nameOf(withInbox[0])}”?`,
        );
    }
    $('removeChoices').addEventListener('change', renderInboxChoice);

    /** Asks before removing a device, and what to do with those only it approved. */
    function removeDevice(id) {
        const lost = account.lostWith(id);
        removing = id;
        setText($('removeTitle'), `Remove “${account.nameOf(id)}”?`);
        show($('removeLost'), lost.length > 0);
        $('removeChoices').replaceChildren(
            ...lost.map((d) =>
                el(
                    'fieldset',
                    { className: 'choice' },
                    el(
                        'legend',
                        {},
                        el('strong', {}, d.name),
                        el('br'),
                        el('span', { className: 'muted' }, `${deviceText(d)}, approved by ${names(account.approversOf(d.id))}`),
                    ),
                    el(
                        'div',
                        { className: 'options' },
                        el('label', {}, el('input', { type: 'radio', name: d.id, value: 'keep' }), 'Keep'),
                        el('label', {}, el('input', { type: 'radio', name: d.id, value: 'remove' }), 'Remove too'),
                    ),
                ),
            ),
        );
        $('removeForm').elements.inbox.value = 'erase';
        renderInboxChoice();
        openRemove();
        $('removeTitle').focus();
    }

    function stateOf(d) {
        if (d.id === account.me) return 'This device';
        if (d.state === 'pending') return `Wants to join, since ${ago(d.created_at)}`;
        if (!account.trusted.has(d.id)) return "This device doesn't trust it. If you know it, approve it.";
        if (!d.keysValid) return "Its keys don't check out, so nothing is sent to it.";
        const by = account.approversOf(d.id);
        return by.length > 0 ? `Approved by ${names(by)}` : '';
    }

    function buttonsFor(d) {
        const button = (text, act, kind = 'quiet') =>
            el(
                'button',
                {
                    type: 'button',
                    className: `button small ${kind}`,
                    'aria-label': `${text} ${d.name}`,
                    onclick: act,
                },
                text,
            );
        if (d.state === 'pending') {
            return [
                button('Approve', () => compare.start(d.id), ''),
                button('Turn away', ({ currentTarget }) => run(currentTarget, () => introductions.refuse(d.id)), 'danger'),
            ];
        }
        const buttons = [button('Rename', () => rename(d))];
        if (d.id === account.me) return buttons;
        if (!account.trusted.has(d.id)) buttons.unshift(button('Approve', () => compare.start(d.id), ''));
        buttons.push(button('Remove', () => removeDevice(d.id), 'danger'));
        return buttons;
    }

    function renderDevices() {
        const rank = (d) => (d.state === 'pending' ? 0 : d.id === account.me ? 1 : 2);
        const devices = account.devices.filter((d) => d.state !== 'revoked').sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
        // A row is made anew when its buttons change.
        updateList(
            $('deviceList'),
            devices,
            (d) => `${d.id} ${d.state} ${account.trusted.has(d.id)} ${d.name}`,
            (d) =>
                el(
                    'li',
                    { className: 'row' },
                    el(
                        'div',
                        { className: 'row-main' },
                        el('p', { className: 'row-title' }, d.name),
                        el('p', { className: 'row-text' }, deviceText(d)),
                        el('p', { className: 'row-text' }),
                    ),
                    d.id === account.me || d.state === 'pending' ? null : el('span'),
                    el('div', { className: 'buttons' }, ...buttonsFor(d)),
                ),
            (row, d) => {
                setText(row.querySelectorAll('.row-text')[1], stateOf(d));
                const online = row.querySelector(':scope > span');
                if (!online) return;
                setText(online, presence(d));
                online.className = d.online ? 'online' : 'offline';
            },
        );
    }

    // ─── Where things go ──────────────────────────────────────────────────

    /** Fills a list of devices to choose from, whose first entry stands for none of them. */
    function renderChoice(select, devices, chosen, none) {
        const options = [{ id: '', name: none }, ...devices];
        // One that can't be sent to right now stays the choice.
        if (chosen && !devices.some((d) => d.id === chosen)) options.push({ id: chosen, name: account.nameOf(chosen) });
        updateList(
            select,
            options,
            (d) => d.id,
            (d) => el('option', { value: d.id }),
            (option, d) => setText(option, d.name),
        );
        if (document.activeElement !== select) select.value = chosen ?? '';
    }

    function renderSending() {
        const isKnown = hasDefaults(account);
        show($('sendingSettings'), isKnown);
        if (!isKnown) return;
        const devices = account.devices.filter((d) => d.id === account.me || account.canSendTo(d.id)).sort((a, b) => a.name.localeCompare(b.name));
        // One that was removed meanwhile counts as none.
        const [own, common] = [account.own, account.info].map(({ default_destination: id }) => (account.trusted.has(id) || id === account.me ? id : null));
        setText($('ownDestinationLabel'), `${thisDevice()} sends to`);
        renderChoice(
            $('ownDestination'),
            devices.filter((d) => d.id !== account.me),
            own,
            common && common !== account.me ? `The same as all your devices (${account.nameOf(common)})` : 'The same as all your devices',
        );
        renderChoice($('commonDestination'), devices, common, 'Ask each time');
    }

    const onChoice = (select, act) =>
        select.addEventListener('change', async () => {
            try {
                await act(select.value || null);
            } catch (err) {
                tell(problem(err));
            } finally {
                select.blur();
                renderSending();
            }
        });
    onChoice($('ownDestination'), (id) => account.setDefaultDestination(account.me, id));
    onChoice($('commonDestination'), (id) => account.setCommonDestination(id));

    // ─── Notifications ────────────────────────────────────────────────────

    const NOTIFICATIONS = {
        unknown: "Plop couldn't ask your server about this yet.",
        server: "Your server can't send notifications. It may need an update, or its operator has to turn them on.",
        browser: "This browser can't show notifications from Plop. Open Plop to see what arrived.",
        install: 'They only work from the home screen. Open Plop in Safari, tap Share, then Add to Home Screen, and open it from there.',
        blocked: `They're turned off for Plop in ${thisDevice().toLowerCase()}'s settings. Allow them there, then open Plop again.`,
        off: "Plop can tell you when something arrives while it isn't open.",
        on: `${thisDevice()} tells you when something arrives while Plop isn't open.`,
    };

    function renderNotifications() {
        const { state } = push;
        const receives = inbox.canReceive !== false;
        setText($('notificationsText'), receives ? NOTIFICATIONS[state] : 'Nothing can be sent to this browser, so there is nothing to tell.');
        show($('notificationsButton'), receives && (state === 'on' || state === 'off'));
        setText($('notificationsButton'), state === 'on' ? 'Turn off notifications' : 'Turn on notifications');
        show($('previews'), receives && state === 'on');
        $('showsWhat').checked = push.showsWhat;
    }

    $('notificationsButton').addEventListener('click', () =>
        run($('notificationsButton'), async () => {
            if (push.state !== 'on') return notifying.turnOn();
            await push.turnOff();
            notifying.decline();
        }),
    );
    $('showsWhat').addEventListener('change', () => push.showWhat($('showsWhat').checked));

    // ─── Direct connections ───────────────────────────────────────────────

    function renderConnections() {
        show($('connections'), canConnect() && account.features.includes('direct'));
        $('allowsDirect').checked = account.allowsDirect;
    }
    $('allowsDirect').addEventListener('change', () => account.allowDirect($('allowsDirect').checked).catch((err) => tell(problem(err))));

    // ─── What's kept here ─────────────────────────────────────────────────

    function renderReceived() {
        const { saved } = inbox;
        const held = saved.reduce((sum, item) => sum + item.size, 0);
        const most = account.own?.capabilities?.max_file_bytes;
        const about = saved.length === 0 ? 'Nothing right now.' : `${count(saved.length, 'thing', 'things')}, ${size(held)} on this device.`;
        setText($('receivedText'), inbox.canReceive === false ? CANNOT_RECEIVE : `${about}${most ? ` It takes files up to ${size(most)}.` : ''}`);
        show($('moveReceived'), mover.places.length > 0 && saved.some(moving.canMove));
        show($('deleteReceived'), saved.length > 0);
    }

    $('moveReceived').addEventListener('click', () =>
        run($('moveReceived'), async () => {
            if ((await moving.move(inbox.saved.filter(moving.canMove))) === 'yes') tell(`They're being moved. Your Inbox shows how far it is.`);
        }),
    );
    $('deleteReceived').addEventListener('click', () =>
        run($('deleteReceived'), async () => {
            if (await deleteAll(inbox)) refocus($('receivedTitle'));
        }),
    );

    // ─── Account ──────────────────────────────────────────────────────────

    const openNewPassword = form('newPassword', async () => {
        const password = $('newPasswordValue').value;
        if (password.length < 8) {
            setError($('newPasswordError'), 'The password needs at least 8 characters.');
            return false;
        }
        await account.changePassword(password);
        $('newPasswordValue').value = '';
        tell('Your password was changed.');
    });

    const openDelete = form(
        'delete',
        async () => {
            await account.deleteAccount($('deletePassword').value);
            $('deletePassword').value = '';
        },
        { own: { forbidden: "That password isn't right." } },
    );

    /** Runs what a button in Settings does, and says so when it didn't work. */
    const run = (button, act) =>
        busy(button, async () => {
            try {
                await act();
            } catch (err) {
                tell(problem(err));
            }
        });

    const beingSent = () => outbox.sends.filter((s) => s.state === 'sending');

    async function stopSending() {
        for (const send of beingSent()) await outbox.cancel(send);
    }

    /** Signing out leaves nothing to read here. Asks first if that would lose something. */
    async function maySignOut() {
        if (composer.isEmpty && outbox.sends.every((s) => s.state === 'delivered') && inbox.saved.length === 0) return true;
        return ask(
            'Sign out?',
            `Your draft, the list of what you sent and everything received here are erased from this device. Files you saved elsewhere stay.${beingSent().length > 0 ? " What's still being sent is canceled." : ''} What's waiting for a device that's offline still arrives.`,
            'Sign out',
        );
    }

    $('addDevice').addEventListener('click', () => invite.start());
    $('newPassword').addEventListener('click', () => {
        $('newPasswordUser').value = account.username;
        openNewPassword();
    });
    $('deleteAccount').addEventListener('click', openDelete);
    $('signOut').addEventListener('click', () =>
        run($('signOut'), async () => {
            if (!(await moving.first('Sign out')) || !(await maySignOut())) return;
            await mover.stop({ letGo: true });
            await stopSending();
            // The last chance for what was changed without a connection. It isn't worth a long wait.
            if (account.connected)
                await Promise.race([
                    tags.sync(),
                    new Promise((done) => {
                        setTimeout(done, TAGS_PATIENCE);
                    }),
                ]);
            await account.signOut();
            composer.erase();
            await outbox.clear();
            await inbox.clear();
            await tags.clear();
        }),
    );
    $('leave').addEventListener('click', () =>
        run($('leave'), async () => {
            if (!(await moving.first('Remove'))) return;
            const dependents = account.dependents().map((d) => `“${d.name}”`);
            const text =
                `Plop forgets everything here. What's still in Plop's Inbox on this device is erased. Files you saved elsewhere stay.${outbox.sends.some((s) => s.unfinished) ? " What's still on its way to your other devices is canceled." : ''} To use it again, this device has to be added like a new one.` +
                (dependents.length > 0
                    ? ` ${names(dependents)} know each other only through this device: afterwards they can't send to each other until you compare a number there.`
                    : '');
            if (!(await ask('Remove this device from your account?', text, 'Remove', true))) return;
            await mover.stop({ letGo: true });
            await stopSending();
            await account.leave();
        }),
    );

    function renderFacts() {
        const { info } = account;
        const facts = [['Username', account.username]];
        if (info) {
            const { policy, used } = info;
            facts.push(['Waiting now', `${size(used.pending_bytes)} of ${size(policy.pending_bytes)}`]);
            facts.push(['Kept for', policy.hold_seconds === null ? 'Until delivered' : `${duration(policy.hold_seconds)}, if a device is offline`]);
            const { kept } = limitsOf(account);
            const isMoreDirectly = account.allowsDirect && canConnect() && account.features.includes('direct') && policy.max_transfer_bytes > kept;
            facts.push(['At once', `Up to ${size(kept)}${isMoreDirectly ? `, or ${size(policy.max_transfer_bytes)} directly` : ''}`]);
        }
        updateList(
            $('accountFacts'),
            facts.flatMap(([name, value]) => [
                { tag: 'dt', key: name, text: name },
                { tag: 'dd', key: `${name} value`, text: value },
            ]),
            (f) => f.key,
            (f) => el(f.tag),
            (node, f) => setText(node, f.text),
        );
        setText($('versionLine'), `Plop ${clientName().slice('web/'.length)}`);
    }

    return {
        removeDevice,
        render() {
            if (account.phase !== 'ready') return;
            renderDevices();
            renderSending();
            renderNotifications();
            renderConnections();
            renderReceived();
            renderFacts();
        },
    };
}
