// The first screen: every way for a device to get into an account.

import { suggestedName } from '../engine/platform.js';
import { $, ask, busy, setError, setText, show } from './dom.js';
import * as setup from './setup.js';
import { count, problem } from './words.js';

const ERASED = "What was in Plop's Inbox here was erased. Files you saved elsewhere are still there.";

const WHY = {
    expired: 'You were signed out. Sign in again to go on.',
    removed: 'This device was removed from the account. To use it again, add it like a new one.',
    again: 'This device has to be added to the account again.',
    refused: "This device wasn't added. Sign in to try again.",
    tries: 'The numbers were compared three times, so this device has to sign in again.',
    unusable: "The browser lost this device's keys, so it has to be added to the account again.",
};
/** With these the Inbox is erased, unless it was kept. */
const LEFT = ['removed', 'unusable'];

const FORMS = {
    password: { title: 'With your password', button: 'Sign in', label: 'Password', autocomplete: 'current-password' },
    invite: {
        title: 'Create an account',
        button: 'Create account',
        label: 'Password',
        autocomplete: 'new-password',
        hint: 'You need an invite code from whoever runs this server. The password needs at least 8 characters.',
    },
    reset: {
        title: 'Forgot your password?',
        button: 'Set password and sign in',
        label: 'New password',
        autocomplete: 'new-password',
        hint: 'If one of your devices is still signed in, choose a new password there, in Settings. If not, ask whoever runs this server for a reset code.',
    },
};

const FORM_PROBLEMS = {
    password: { forbidden: 'Wrong username or password.' },
    invite: { invalid_code: "That invite code isn't right, or it was used or has expired.", conflict: 'That username is taken.' },
    reset: { invalid_code: "That username and reset code don't belong together, or the code was used or has expired." },
};

const CODE_PROBLEMS = {
    invalid_code: "That code isn't right or has expired. Get a new one on your PC.",
    conflict: 'That code was already used. Get a new one on your PC.',
};

const RAN_OUT = 'The QR code ran out or was already used. Get a new one on your PC, then type the code shown with it here.';

export function createSignIn({ account, inbox, showKept }) {
    let mode = 'password';
    let joining = false;

    const name = () => $('deviceName').value.trim() || suggestedName();

    function setMode(next) {
        mode = next;
        const form = FORMS[mode];
        setText($('passwordTitle'), form.title);
        setText($('passwordButton'), form.button);
        setText($('passwordLabel'), form.label);
        $('password').autocomplete = form.autocomplete;
        show($('inviteField'), mode === 'invite');
        show($('resetField'), mode === 'reset');
        show($('usePassword'), mode !== 'password');
        show($('useInvite'), mode !== 'invite');
        show($('useReset'), mode !== 'reset');
        setError($('passwordError'), null);
        render();
    }

    /** One button stands out: a code's, unless the password form is what's needed. */
    function markMainButton() {
        const usesPassword = mode !== 'password' || account.signedOutWhy === 'expired';
        $('passwordButton').classList.toggle('quiet', !usesPassword);
        $('codeButton').classList.toggle('quiet', usesPassword);
    }

    async function submitPassword() {
        const fields = { username: $('username').value.trim().toLowerCase(), password: $('password').value };
        if (mode === 'invite') fields.invite = $('invite').value.trim();
        if (mode === 'reset') fields.code = $('resetCode').value.trim();
        const missing = [
            ['invite', 'invite', 'your invite code'],
            ['username', 'username', 'your username'],
            ['code', 'resetCode', 'your reset code'],
            ['password', 'password', 'a password'],
        ].find(([field]) => fields[field] === '');
        if (missing) {
            setError($('passwordError'), `Enter ${missing[2]}.`);
            return $(missing[1]).focus();
        }
        if (mode !== 'password' && fields.password.length < 8) {
            setError($('passwordError'), 'The password needs at least 8 characters.');
            return $('password').focus();
        }
        setError($('passwordError'), null);
        try {
            await account.signIn(mode, fields, name());
        } catch (err) {
            setError($('passwordError'), problem(err, FORM_PROBLEMS[mode]));
            return;
        }
        clear();
    }

    async function join(way, fields) {
        setError($('codeError'), null);
        try {
            await account.signIn(way, fields, name());
        } catch (err) {
            setError($('codeError'), problem(err, CODE_PROBLEMS));
            return;
        }
        clear();
    }

    function clear() {
        ['password', 'invite', 'resetCode', 'shortCode'].forEach((id) => {
            $(id).value = '';
        });
        setText($('codeButton'), 'Continue');
        setup.forget();
        setMode('password');
    }

    /** Joins with the scanned setup code. It stays for another try if the server couldn't be asked. */
    async function joinWithSetupCode() {
        const code = setup.kept();
        setError($('codeError'), null);
        joining = true;
        render();
        try {
            await account.signIn('link', setup.readSetupCode(code), name());
            setup.spend(code);
            clear();
        } catch (err) {
            if (['invalid_code', 'conflict'].includes(err.code)) setup.spend(code);
            setError($('codeError'), problem(err, { invalid_code: RAN_OUT, conflict: RAN_OUT }));
            setText($('codeButton'), setup.kept() ? 'Try again' : 'Continue');
        }
        joining = false;
        render();
    }

    $('keptShow').addEventListener('click', showKept);
    account.mayErase = ({ count: n }) =>
        ask(
            "Erase what's here?",
            `Plop's Inbox on this device still has ${count(n, 'thing', 'things')} from another account. ${n === 1 ? "It's" : "They're"} erased for good if you go on. Files saved outside of Plop stay.`,
            'Erase and sign in',
            true,
        );
    $('deviceName').value = suggestedName();
    $('codeForm').addEventListener('submit', async (event) => {
        event.preventDefault();
        const code = $('shortCode').value.trim();
        if (!code && setup.kept()) return joinWithSetupCode();
        if (!code) {
            setError($('codeError'), 'Enter the code from your PC.');
            return $('shortCode').focus();
        }
        await busy($('codeButton'), () => join('code', { code }));
    });
    $('passwordForm').addEventListener('submit', async (event) => {
        event.preventDefault();
        await busy($('passwordButton'), submitPassword);
    });
    for (const [id, next] of [
        ['usePassword', 'password'],
        ['useInvite', 'invite'],
        ['useReset', 'reset'],
    ]) {
        $(id).addEventListener('click', () => {
            setMode(next);
            $(next === 'invite' ? 'invite' : 'username').focus();
        });
    }
    setMode('password');

    function render() {
        const { kept } = account;
        const why = WHY[account.signedOutWhy];
        setText($('signInWhy'), !why ? '' : !kept && LEFT.includes(account.signedOutWhy) ? `${why} ${ERASED}` : why);
        show($('signInWhy'), Boolean(why));
        const { length } = inbox.saved;
        show($('keptHere'), Boolean(kept) && length > 0 && !joining);
        setText(
            $('keptText'),
            `${count(length, 'thing', 'things')} this device received ${length === 1 ? 'is' : 'are'} still here, and ${length === 1 ? 'comes' : 'come'} back to the Inbox once it's added to its account again.`,
        );
        const hint =
            mode === 'reset'
                ? `${FORMS.reset.hint} ${kept ? 'With it this device starts over.' : "With it this device starts over, and what's in Plop's Inbox here is erased."}`
                : FORMS[mode].hint;
        setText($('passwordHint'), hint ?? '');
        show($('passwordHint'), Boolean(hint));
        // After an expired sign-in the password is what's needed, else a code.
        const again = account.signedOutWhy === 'expired';
        setText($('signInTitle'), joining ? 'Setting up Plop' : again ? 'Sign in again' : 'Set up this device');
        show($('joining'), joining);
        ['codeForm', 'passwordForm', 'nameCard'].forEach((id) => show($(id), !joining));
        $('signInView').classList.toggle('again', again);
        markMainButton();
    }

    return {
        joinWithSetupCode,
        /** Whether something typed here would be lost by loading the page again. */
        get inUse() {
            return (
                ['password', 'invite', 'resetCode', 'shortCode'].some((id) => $(id).value !== '') ||
                joining ||
                $('codeButton').disabled ||
                $('passwordButton').disabled
            );
        },
        render,
    };
}
