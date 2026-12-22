// Settings: the account's devices, the password, and leaving.

import { clientName } from '../engine/api.js';
import { shortId } from '../engine/account.js';
import { platformName } from '../engine/platform.js';
import { $, ask, busy, el, openDialog, refocus, setError, setText, show, updateList } from './dom.js';
import { ago, duration, names, problem, size } from './words.js';

/** What a device says it is and the part of its ID that nobody can make up. */
export const deviceText = (d) => [d.platform === 'windows' ? 'Windows PC' : platformName(d.platform), `code ${shortId(d.id)}`].filter(Boolean).join(', ');

export function createSettings({ account, introductions, outbox, composer, compare, invite, tell }) {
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
                    if (await act() === false) return;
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

    const openRename = form('rename', async () => {
        const name = $('renameName').value.trim();
        if (!name) {
            setError($('renameError'), 'Enter a name.');
            return false;
        }
        await account.rename(renaming, name);
    }, { next: () => [...$('deviceList').children].find((row) => row.dataset.key.startsWith(renaming))?.querySelector('[aria-label^="Rename"]') });

    function rename(d) {
        renaming = d.id;
        $('renameName').value = d.name;
        openRename();
        $('renameName').select();
    }

    const chosen = () => [...$('removeChoices').querySelectorAll('input:checked')];

    const openRemove = form('remove', async () => {
        const lost = [...$('removeChoices').children].length;
        if (chosen().length < lost) {
            setError($('removeError'), 'Choose for each device whether to keep it.');
            return false;
        }
        await account.removeDevice(removing, new Set(chosen().filter((c) => c.value === 'keep').map((c) => c.name)));
    }, { next: () => ($('settingsView').hidden ? $('sendTitle') : $('devicesTitle')) });

    /** Asks before removing a device, and what to do with those only it approved. */
    function removeDevice(id) {
        const lost = account.lostWith(id);
        removing = id;
        setText($('removeTitle'), `Remove “${account.nameOf(id)}”?`);
        show($('removeLost'), lost.length > 0);
        $('removeChoices').replaceChildren(...lost.map((d) => el('fieldset', { className: 'choice' },
            el('legend', {}, el('strong', {}, d.name), el('br'), el('span', { className: 'muted' }, `${deviceText(d)}, approved by ${names(account.approversOf(d.id))}`)),
            el('div', { className: 'options' },
                el('label', {}, el('input', { type: 'radio', name: d.id, value: 'keep' }), 'Keep'),
                el('label', {}, el('input', { type: 'radio', name: d.id, value: 'remove' }), 'Remove too')))));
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
        const button = (text, act, kind = 'quiet') => el('button', {
            type: 'button', className: `button small ${kind}`, 'aria-label': `${text} ${d.name}`, onclick: act,
        }, text);
        if (d.state === 'pending') {
            return [button('Approve', () => compare.start(d.id), ''), button('Turn away', ({ currentTarget }) => run(currentTarget, () => introductions.refuse(d.id)), 'danger')];
        }
        const buttons = [button('Rename', () => rename(d))];
        if (d.id === account.me) return buttons;
        if (!account.trusted.has(d.id)) buttons.unshift(button('Approve', () => compare.start(d.id), ''));
        buttons.push(button('Remove', () => removeDevice(d.id), 'danger'));
        return buttons;
    }

    function renderDevices() {
        const rank = (d) => (d.state === 'pending' ? 0 : d.id === account.me ? 1 : 2);
        const devices = account.devices.filter((d) => d.state !== 'revoked')
            .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
        // A row is made anew when its buttons change.
        updateList($('deviceList'), devices, (d) => `${d.id} ${d.state} ${account.trusted.has(d.id)} ${d.name}`,
            (d) => el('li', { className: 'row' },
                el('div', { className: 'row-main' },
                    el('p', { className: 'row-title' }, d.name),
                    el('p', { className: 'row-text' }, deviceText(d)),
                    el('p', { className: 'row-text' })),
                d.id === account.me || d.state === 'pending' ? null : el('span'),
                el('div', { className: 'buttons' }, ...buttonsFor(d))),
            (row, d) => {
                setText(row.querySelectorAll('.row-text')[1], stateOf(d));
                const online = row.querySelector(':scope > span');
                if (!online) return;
                setText(online, d.online ? 'Online' : 'Offline');
                online.className = d.online ? 'online' : 'offline';
            });
    }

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

    const openDelete = form('delete', async () => {
        await account.deleteAccount($('deletePassword').value);
        $('deletePassword').value = '';
    }, { own: { forbidden: "That password isn't right." } });

    /** Runs what a button in Settings does, and says so when it didn't work. */
    const run = (button, act) => busy(button, async () => {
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
        if (composer.isEmpty && outbox.sends.every((s) => s.state === 'delivered')) return true;
        return ask('Sign out?', `Your draft and the list of what you sent are erased from this device.${beingSent().length > 0 ? " What's still being sent is canceled." : ''} What's waiting for a device that's offline still arrives.`, 'Sign out');
    }

    $('addDevice').addEventListener('click', () => invite.start());
    $('newPassword').addEventListener('click', () => {
        $('newPasswordUser').value = account.username;
        openNewPassword();
    });
    $('deleteAccount').addEventListener('click', openDelete);
    $('signOut').addEventListener('click', () => run($('signOut'), async () => {
        if (!await maySignOut()) return;
        await stopSending();
        await account.signOut();
        composer.erase();
        await outbox.clear();
    }));
    $('leave').addEventListener('click', () => run($('leave'), async () => {
        const dependents = account.dependents().map((d) => `“${d.name}”`);
        const text = `Plop forgets everything here.${beingSent().length > 0 ? " What's still being sent is canceled." : ''} To use it again, this device has to be added like a new one.`
            + (dependents.length > 0 ? ` ${names(dependents)} know each other only through this device: afterwards they can't send to each other until you compare a number there.` : '');
        if (!await ask('Remove this device from your account?', text, 'Remove', true)) return;
        await stopSending();
        await account.leave();
    }));

    function renderFacts() {
        const { info } = account;
        const facts = [['Username', account.username]];
        if (info) {
            const { policy, used } = info;
            facts.push(['Waiting now', `${size(used.pending_bytes)} of ${size(policy.pending_bytes)}`]);
            facts.push(['Kept for', policy.hold_seconds === null ? 'Until delivered' : `${duration(policy.hold_seconds)}, if a device is offline`]);
            facts.push(['At once', `Up to ${size(Math.min(policy.max_transfer_bytes, policy.policy === 'relay' ? Infinity : policy.pending_bytes))}`]);
        }
        updateList($('accountFacts'), facts.flatMap(([name, value]) => [{ tag: 'dt', key: name, text: name }, { tag: 'dd', key: `${name} value`, text: value }]),
            (f) => f.key, (f) => el(f.tag), (node, f) => setText(node, f.text));
        setText($('versionLine'), `Plop ${clientName().slice('web/'.length)}`);
    }

    return {
        removeDevice,
        render() {
            if (account.phase !== 'ready') return;
            renderDevices();
            renderFacts();
        },
    };
}
