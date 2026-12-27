// What the person should know about their devices, above everything else.

import { shortId } from '../engine/account.js';
import { platform, isInstalled } from '../engine/platform.js';
import { $, busy, el, updateList } from './dom.js';
import { deviceText } from './settings.js';
import { local } from './storage.js';
import { names, problem, when } from './words.js';

const INSTALL_DISMISSED = 'plop-install-dismissed';
/** A device that scanned a QR code only waits for a moment, which is nothing to tell. */
const MOMENT = 3_000;

export function createNotices({ account, introductions, tagsPage, notifying, compare, removeDevice }) {
    let installPrompt = null;
    let dismissed = false;
    let told = null; // something to say once
    const waited = new Map(); // by waiting device, whether it has been there for a moment

    window.addEventListener('beforeinstallprompt', (event) => {
        event.preventDefault();
        installPrompt = event;
        render();
    });

    const button = (text, act, kind = 'quiet') => el('button', { type: 'button', className: `button small ${kind}`, onclick: act }, text);

    function isWaiting(device) {
        if (device.state !== 'pending') return false;
        if (!waited.has(device.id)) {
            waited.set(device.id, false);
            setTimeout(() => {
                waited.set(device.id, true);
                render();
            }, MOMENT);
        }
        return waited.get(device.id);
    }

    const card = (key, title, text, ...buttons) => ({ key, title, text, buttons });

    function joining(device) {
        return card(
            `joining ${device.id}`,
            `“${device.name}” wants to join your account`,
            `${deviceText(device)}. Approve it only if it's yours and you're signing in on it right now. If not, turn it away and choose a new password: whoever it is knows yours.`,
            button('Approve', () => compare.start(device.id), ''),
            button(
                'Turn away',
                attempt(() => introductions.refuse(device.id)),
                'danger',
            ),
        );
    }

    function fromNotice(notice) {
        const { kind, device, name, by, at } = notice;
        const ok = button('OK', () => account.dismiss(notice));
        const who = device && `“${name}” (code ${shortId(device)})`;
        switch (kind) {
            case 'added':
                return card(
                    notice.key,
                    'A device was added',
                    `${who} was approved by ${names(by)}. If you don't know it, remove it.`,
                    ok,
                    button('Remove it', () => removeDevice(device), 'danger'),
                );
            case 'removed':
                return card(notice.key, 'A device was removed', `${who} was removed by ${names(by)}.`, ok);
            case 'lost':
                return card(
                    notice.key,
                    `This device no longer trusts “${name}”`,
                    `The device that had approved ${who} was removed. If you know it, approve it again.`,
                    account.device(device) ? button('Approve', () => compare.start(device), '') : null,
                    ok,
                );
            default:
                return card(
                    notice.key,
                    'Your password was changed',
                    `${by ? `It was changed on ${by === 'this device' ? by : `“${by}”`}` : 'The server changed it'}, ${when(at)}. If that wasn't you, choose a new one in Settings and check your devices.`,
                    ok,
                );
        }
    }

    function install() {
        if (platform() !== 'android' || isInstalled() || dismissed || local.get(INSTALL_DISMISSED)) return null;
        const done = () => {
            local.set(INSTALL_DISMISSED, 'yes');
            dismissed = true;
            render();
        };
        const later = button('Not now', done);
        if (!installPrompt)
            return card('install menu', 'Put Plop on your home screen', "Open your browser's menu and choose Install app or Add to Home screen.", later);
        return card(
            'install',
            'Put Plop on your home screen',
            'It opens like any other app, and stays set up.',
            button(
                'Install',
                async () => {
                    await installPrompt.prompt();
                    done();
                },
                '',
            ),
            later,
        );
    }

    /** Runs what a card's button does, and says so when it didn't work. */
    const attempt =
        (act) =>
        ({ currentTarget }) =>
            busy(currentTarget, async () => {
                try {
                    await act();
                } catch (err) {
                    tell(problem(err));
                }
            });

    function offerNotifications() {
        if (!notifying.canOffer()) return null;
        return card(
            'notifications',
            'Hear about it when something arrives',
            "Plop can show a notification while it isn't open. You can change that in Settings at any time.",
            button('Turn on', attempt(notifying.turnOn), ''),
            button('Not now', notifying.decline),
        );
    }

    const refusal = ({ key, title, text, actions }) => card(`refused ${key}`, title, text, ...actions.map(([name, act]) => button(name, attempt(act))));

    function tell(text) {
        told = text;
        render();
    }

    function render() {
        if (account.phase !== 'ready') {
            told = null;
            return;
        }
        const cards = [
            told &&
                card(
                    `told ${told}`,
                    told,
                    '',
                    button('OK', () => tell(null)),
                ),
            account.storageFull &&
                card('storage', "This device's storage is full", "Plop can't keep what changed about your devices. Free some space, then open Plop again."),
            ...account.devices.filter(isWaiting).map(joining),
            ...account.notices.map(fromNotice),
            ...tagsPage.refusals().map(refusal),
            install(),
            offerNotifications(),
        ].filter(Boolean);
        updateList(
            $('notices'),
            cards,
            (c) => c.key,
            (c) =>
                el(
                    'div',
                    { className: 'card' },
                    el('div', {}, el('h2', {}, c.title), c.text && el('p', { className: 'muted' }, c.text)),
                    el('div', { className: 'buttons' }, ...c.buttons),
                ),
            () => {},
        );
    }

    return { render, tell };
}
