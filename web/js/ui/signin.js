// The first screen: every way for a device to get into an account.

import { platform, suggestedName } from '../engine/platform.js';
import { $, busy, setError, setText, show } from './dom.js';
import * as setup from './setup.js';
import { problem } from './words.js';

const WHY = {
    expired: "You were signed out. Sign in again to go on: this device doesn't have to be approved again.",
    removed: 'This device was removed from the account. To use it again, add it like a new one.',
    again: 'This device has to be added again.',
    refused: "This device wasn't added. Sign in to try again.",
    tries: 'The numbers were compared three times, so this device has to sign in again.',
    unusable: "The browser lost this device's keys, so it has to be added again.",
};

const FORMS = {
    password: { title: 'With your password', button: 'Sign in', label: 'Password', autocomplete: 'current-password' },
    invite: {
        title: 'Create an account', button: 'Create account', label: 'Password', autocomplete: 'new-password',
        hint: 'You need an invite code from whoever runs this server. The password needs at least 8 characters.',
    },
    reset: {
        title: 'Forgot your password?', button: 'Set password and sign in', label: 'New password', autocomplete: 'new-password',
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

export function createSignIn({ account }) {
    let mode = 'password';

    const name = () => $('deviceName').value.trim() || suggestedName();

    function setMode(next) {
        mode = next;
        const form = FORMS[mode];
        setText($('passwordTitle'), form.title);
        setText($('passwordHint'), form.hint ?? '');
        show($('passwordHint'), Boolean(form.hint));
        setText($('passwordButton'), form.button);
        setText($('passwordLabel'), form.label);
        $('password').autocomplete = form.autocomplete;
        show($('inviteField'), mode === 'invite');
        show($('resetField'), mode === 'reset');
        show($('usePassword'), mode !== 'password');
        show($('useInvite'), mode !== 'invite');
        show($('useReset'), mode !== 'reset');
        setError($('passwordError'), null);
        markMainButton();
    }

    /** One button stands out: a code's, unless the password form is what's needed. */
    function markMainButton() {
        const usesPassword = mode !== 'password' || account.signedOutWhy === 'expired';
        $('passwordButton').classList.toggle('quiet', !usesPassword);
        $('pasteButton').classList.toggle('quiet', usesPassword);
        $('codeButton').classList.toggle('quiet', usesPassword || canPaste);
    }

    async function submitPassword() {
        const fields = { username: $('username').value.trim().toLowerCase(), password: $('password').value };
        if (mode === 'invite') fields.invite = $('invite').value.trim();
        if (mode === 'reset') fields.code = $('resetCode').value.trim();
        const missing = [['invite', 'invite', 'your invite code'], ['username', 'username', 'your username'], ['code', 'resetCode', 'your reset code'], ['password', 'password', 'a password']]
            .find(([field]) => fields[field] === '');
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
        ['password', 'invite', 'resetCode', 'shortCode', 'setupCode'].forEach((id) => { $(id).value = ''; });
        show($('pasteField'), false);
        setMode('password');
    }

    /** Joins with a setup code that was scanned or pasted. */
    async function joinWithSetupCode(text) {
        setup.forget();
        const pairing = setup.readSetupCode(text);
        if (!pairing) {
            setError($('codeError'), "That isn't a Plop setup code. Scan the QR code on your PC again, then tap “Copy setup code”.");
            return;
        }
        await busy($('codeButton'), async () => {
            setText($('codeButton'), 'Setting up this device');
            $('pasteButton').disabled = true;
            await join('link', pairing);
            $('pasteButton').disabled = false;
            setText($('codeButton'), 'Continue');
        });
    }

    async function paste() {
        setError($('codeError'), null);
        let text;
        try {
            text = await navigator.clipboard.readText();
        } catch {
            show($('pasteField'), true);
            return $('setupCode').focus();
        }
        await joinWithSetupCode(text);
    }

    $('deviceName').value = suggestedName();
    const canPaste = ['ios', 'ipados', 'android'].includes(platform());
    show($('pasteButton'), canPaste);
    $('pasteButton').addEventListener('click', paste);
    $('codeForm').addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!$('pasteField').hidden && $('setupCode').value.trim()) return joinWithSetupCode($('setupCode').value);
        const code = $('shortCode').value.trim();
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
    for (const [id, next] of [['usePassword', 'password'], ['useInvite', 'invite'], ['useReset', 'reset']]) {
        $(id).addEventListener('click', () => {
            setMode(next);
            $(next === 'invite' ? 'invite' : 'username').focus();
        });
    }
    setMode('password');

    return {
        joinWithSetupCode,
        /** Whether something typed here would be lost by loading the page again. */
        get inUse() {
            return ['password', 'invite', 'resetCode', 'shortCode', 'setupCode'].some((id) => $(id).value !== '')
                || $('codeButton').disabled || $('passwordButton').disabled;
        },
        render() {
            const why = WHY[account.signedOutWhy];
            setText($('signInWhy'), why ?? '');
            show($('signInWhy'), Boolean(why));
            // After an expired sign-in the password is what's needed, else a code.
            const again = account.signedOutWhy === 'expired';
            setText($('signInTitle'), again ? 'Sign in again' : 'Set up this device');
            $('signInView').classList.toggle('again', again);
            markMainButton();
        },
    };
}
