// Starts the app and shows the screen that fits.

import { Account } from '../engine/account.js';
import { Introductions } from '../engine/introductions.js';
import { Outbox } from '../engine/outbox.js';
import { isInstalled, platform } from '../engine/platform.js';
import { createCompare } from './compare.js';
import { createComposer } from './composer.js';
import { $, setText, show } from './dom.js';
import { createInvite } from './invite.js';
import { createNotices } from './notices.js';
import { createRecent } from './recent.js';
import { createSettings } from './settings.js';
import * as setup from './setup.js';
import { createSignIn } from './signin.js';
import { createUpdater } from './update.js';
import { createWaiting } from './waiting.js';
import { problem } from './words.js';

const account = new Account();
const introductions = new Introductions(account);
const outbox = new Outbox(account);

const removeDevice = (id) => settings.removeDevice(id);
const signIn = createSignIn({ account });
const waiting = createWaiting({ account, introductions });
const compare = createCompare({ account, introductions });
const invite = createInvite({ account, introductions, compare, removeDevice });
const notices = createNotices({ account, introductions, compare, removeDevice });
const composer = createComposer({ account, outbox, onSent: () => $('recentTitle').scrollIntoView({ block: 'nearest' }) });
const recent = createRecent({ account, outbox, composer });
const settings = createSettings({ account, introductions, outbox, composer, compare, invite, tell: notices.tell });

const VIEWS = ['signInView', 'waitingView', 'sendView', 'settingsView'];
let shown = null;

/** Connecting takes a moment, which is nothing to tell. */
const MOMENT = 3_000;
let apart = null; // a timer, while there's no connection
let lost = false;

function renderConnection() {
    const ready = account.phase === 'ready';
    if (!ready || account.connected) {
        clearTimeout(apart);
        apart = null;
        lost = false;
    } else {
        apart ??= setTimeout(() => {
            lost = true;
            render();
        }, MOMENT);
    }
    const pill = $('connection');
    show(pill, ready && (account.connected || lost));
    setText(pill, lost ? 'No connection' : 'Connected');
    pill.classList.toggle('lost', lost);
    show($('settingsOffline'), lost);
}

function currentView() {
    switch (account.phase) {
        case 'signed-out': return 'signInView';
        case 'waiting': return 'waitingView';
        case 'ready': return history.state?.settings ? 'settingsView' : 'sendView';
        default: return null;
    }
}

function render() {
    const view = currentView();
    VIEWS.forEach((id) => show($(id), id === view));
    show($('settingsButton'), view === 'sendView');
    show($('backButton'), view === 'settingsView');
    show($('outdated'), account.outdated);
    renderConnection();
    show($('notices'), account.phase === 'ready');
    [signIn, waiting, compare, invite, notices, composer, recent, settings].forEach((part) => part.render());
    if (view !== shown) {
        const before = shown;
        shown = view;
        document.title = view === 'settingsView' ? 'Settings - Plop' : 'Plop';
        window.scrollTo(0, 0);
        if (before) $(view)?.querySelector('h1')?.focus();
    }
    updater.reload();
}

let rendering = false;
function renderSoon() {
    if (rendering) return;
    rendering = true;
    queueMicrotask(() => {
        rendering = false;
        render();
    });
}

const updater = createUpdater({
    canReload: () => !outbox.busy && !outbox.holdsFiles && !composer.holdsFiles && !signIn.inUse && account.phase !== 'starting'
        && !introductions.busy && !document.querySelector('dialog[open], input:focus, textarea:focus'),
});

[account, introductions, outbox].forEach((part) => part.addEventListener('change', renderSoon));
$('settingsButton').addEventListener('click', () => {
    history.pushState({ settings: true }, '');
    render();
    account.refresh();
});
$('backButton').addEventListener('click', () => history.back());
window.addEventListener('popstate', render);
$('outdatedButton').addEventListener('click', () => location.reload());

/** Another tab gave this device other keys, or took them away. */
let replaced = false;
account.addEventListener('replaced', () => {
    replaced = true;
    location.reload();
});

async function wake() {
    await account.checkTabs().catch(() => {}); // the browser's storage may be asleep still
    if (replaced) return;
    account.events.wake();
    outbox.wake();
}
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wake();
});
window.addEventListener('online', wake);
window.addEventListener('pageshow', wake);
window.addEventListener('focus', wake);
window.addEventListener('beforeunload', (event) => {
    if (outbox.busy && !replaced) event.preventDefault();
});

async function start() {
    // The phone page put its code in this address for the icon, so loading that page again comes here.
    if (location.hash && !isInstalled() && ['ios', 'ipados'].includes(platform())) return location.replace(`/phone${location.hash}`);
    setup.takeFromAddress();
    await account.start();
    await outbox.start();
    if (!setup.kept()) return;
    if (account.phase === 'signed-out') return signIn.joinWithSetupCode();
    setup.forget();
    if (account.phase === 'ready') notices.tell("This device is already in your account, so the code wasn't used.");
}

start().catch((err) => {
    console.error(err);
    setText($('signInWhy'), problem(err));
    show($('signInWhy'), true);
    show($('signInView'), true);
});
