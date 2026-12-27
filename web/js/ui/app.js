// Starts the app and shows the screen that fits.

import { Account } from '../engine/account.js';
import { Connections } from '../engine/connections.js';
import { Inbox } from '../engine/inbox.js';
import { Introductions } from '../engine/introductions.js';
import { Mover } from '../engine/mover.js';
import { Outbox } from '../engine/outbox.js';
import { isInstalled, isPhone, platform } from '../engine/platform.js';
import { Push } from '../engine/push.js';
import { Tags } from '../engine/tags.js';
import { createActivity } from './activity.js';
import { createAttention } from './attention.js';
import { createCompare } from './compare.js';
import { createComposer } from './composer.js';
import { $, setText, show } from './dom.js';
import { createInbox } from './inbox.js';
import { createInvite } from './invite.js';
import { createMoving } from './moving.js';
import { createNotices } from './notices.js';
import { createNotifying } from './notifying.js';
import { createPanes } from './panes.js';
import { createRedirecting } from './redirecting.js';
import { createSettings } from './settings.js';
import * as setup from './setup.js';
import { createSignIn } from './signin.js';
import { createTags } from './tags.js';
import { createUpdater } from './update.js';
import { createWaiting } from './waiting.js';
import { problem } from './words.js';

const account = new Account();
const introductions = new Introductions(account);
const connections = new Connections(account);
const outbox = new Outbox(account, connections);
const inbox = new Inbox(account, connections);
const push = new Push(account);
const mover = new Mover({ account, inbox, outbox });
const tags = new Tags({ account, inbox, outbox });

const removeDevice = (id) => settings.removeDevice(id);
const signIn = createSignIn({ account, inbox, showKept });
const waiting = createWaiting({ account, inbox, introductions });
const compare = createCompare({ account, introductions });
const invite = createInvite({ account, introductions, compare, removeDevice });
const tagsPage = createTags({ account, inbox, tags });
const notifying = createNotifying({ inbox, push, onDone: () => render() });
const notices = createNotices({ account, introductions, tagsPage, notifying, compare, removeDevice });
const panes = createPanes({ onShow: () => renderSoon() });
const composer = createComposer({ account, outbox, tags, isInFront: () => panes.isInFront('send') });
const moving = createMoving({ account, inbox, outbox, mover });
const inboxPane = createInbox({ account, inbox, tags, panes, mover, moving });
const redirecting = createRedirecting({ account, outbox, tags });
const activity = createActivity({ account, outbox, inbox, tags, composer, redirecting, panes });
const attention = createAttention({ inbox, panes, showInbox });
const settings = createSettings({ account, introductions, outbox, inbox, tags, push, notifying, mover, moving, composer, compare, invite, tell: notices.tell });

const VIEWS = ['signInView', 'waitingView', 'notifyView', 'settingsView', 'tagsView'];
const TITLES = { settingsView: 'Settings - Plop', tagsView: 'Tags - Plop' };
let shown = null;

/** Connecting takes a moment, which is nothing to tell. */
const MOMENT = 3_000;
let apart = null; // a timer, while there's no connection
let lost = false;

function renderConnection() {
    const ready = account.phase === 'ready' && !account.events.resting;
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
        case 'signed-out':
            return history.state?.kept && inbox.saved.length > 0 ? 'panes' : 'signInView';
        case 'waiting':
            return 'waitingView';
        case 'ready':
            if (notifying.isDue) return 'notifyView';
            return history.state?.tags ? 'tagsView' : history.state?.settings ? 'settingsView' : 'panes';
        default:
            return null;
    }
}

function render() {
    // The next sign-in starts at Send.
    if (history.state?.settings && account.phase !== 'ready') history.replaceState(null, '');
    if (history.state?.kept && account.phase !== 'signed-out') history.replaceState(null, '');
    if (['waitingView', 'signInView'].includes(shown) && account.phase === 'ready') notifying.begin();
    const view = currentView();
    const ready = account.phase === 'ready';
    VIEWS.forEach((id) => show($(id), id === view));
    panes.show(view === 'panes', !ready);
    show($('settingsButton'), ready && view === 'panes');
    show($('backButton'), ['settingsView', 'tagsView'].includes(view) || (view === 'panes' && !ready));
    show($('outdated'), account.outdated);
    renderConnection();
    show($('notices'), ready && view !== 'notifyView');
    [signIn, waiting, compare, invite, notifying, notices, composer, inboxPane, moving, redirecting, activity, settings, tagsPage, attention].forEach((part) =>
        part.render(),
    );
    if (view !== shown) {
        const before = shown;
        shown = view;
        document.title = TITLES[view] ?? 'Plop';
        window.scrollTo(0, 0);
        if (before === 'tagsView' && view === 'settingsView') $('showTags').focus();
        else if (before) (view === 'panes' ? $(`${panes.current}Title`) : $(view)?.querySelector('h1'))?.focus();
    }
    rest();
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
    canReload: () =>
        !outbox.busy &&
        !outbox.holdsFiles &&
        !composer.holdsFiles &&
        !signIn.inUse &&
        !notifying.isDue &&
        account.phase !== 'starting' &&
        !introductions.busy &&
        !inbox.busy &&
        !document.querySelector('dialog[open], input:focus, textarea:focus'),
});

[account, introductions, outbox, inbox, push, mover, tags].forEach((part) => part.addEventListener('change', renderSoon));
$('settingsButton').addEventListener('click', () => {
    history.pushState({ settings: true }, '');
    render();
    account.refresh();
});
$('showTags').addEventListener('click', () => {
    history.pushState({ settings: true, tags: true }, '');
    render();
    tags.sync();
});
/** What stayed here when this device was removed from its account. */
function showKept() {
    history.pushState({ kept: true }, '');
    render();
}
$('backButton').addEventListener('click', () => history.back());
window.addEventListener('popstate', render);
$('outdatedButton').addEventListener('click', () => location.reload());

function showInbox() {
    if (history.state?.settings) history.go(history.state.tags ? -2 : -1);
    panes.go('inbox');
}

/** Closes the connection while nobody looks and nothing is going on, so the server knows to send a notification. */
function rest() {
    if (document.visibilityState === 'visible' || account.phase !== 'ready' || !(isPhone() || push.state === 'on')) return;
    if (!outbox.moving && !inbox.busy && !introductions.busy) account.events.rest();
}

/** Another tab gave this device other keys, or took them away. */
let replaced = false;
account.addEventListener('replaced', () => {
    replaced = true;
    location.reload();
});

async function wake() {
    await account.checkTabs().catch(() => {}); // the browser's storage may be asleep still
    if (replaced || account.phase === 'starting' || (account.events.resting && document.visibilityState !== 'visible')) return;
    if (account.kept && account.phase === 'signed-out') account.askAboutKept();
    account.events.wake();
    outbox.wake();
    inbox.wake();
    renderSoon(); // what's in front counts as seen now
}
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wake();
    else rest();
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
    updater.start();
    setup.takeFromAddress();
    await account.start();
    attention.start();
    await Promise.all([outbox.start(), inbox.start(), push.start(), tags.start()]);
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
