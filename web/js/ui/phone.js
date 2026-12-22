// The page a QR code opens. On an iPhone it shows how to put Plop on the home screen, because the
// app there can't see what was set up in the browser.

import { isInstalled, platform } from '../engine/platform.js';
import { $, setText, show } from './dom.js';
import * as setup from './setup.js';

let installPrompt = null;

function showIPhone(code) {
    show($('iphoneSteps'), true);
    show($('copyStep'), Boolean(code));
    setText($('missingHint'), code
        ? 'No “Add to Home Screen”? Open this page in Safari: scan the QR code with the Camera app.'
        : 'No “Add to Home Screen”? Open this page in Safari.');
    setText($('lastStep'), code
        ? 'There, tap “Paste setup code”.'
        : 'There, enter the code from your PC, or your username and password.');

    $('copyButton').addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(code);
            setText($('copyStatus'), 'Copied. It works once, for 10 minutes.');
        } catch {
            show($('copyField'), true);
            $('copyValue').value = code;
            $('copyValue').select();
            setText($('copyStatus'), "Copying didn't work here. Copy the text below yourself.");
        }
    });
}

function showAndroid() {
    show($('androidSteps'), true);
    $('installButton').addEventListener('click', async () => {
        show($('installButton'), false);
        show($('installMenu'), true);
        await installPrompt.prompt();
    });
}

window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt = event;
    show($('installButton'), true);
    show($('installMenu'), false);
});

window.addEventListener('hashchange', () => location.reload());

function start() {
    setup.takeFromAddress();
    const code = setup.kept();
    const here = platform();
    if (isInstalled()) return location.replace('/app');
    if (here === 'ios' || here === 'ipados') return showIPhone(code);
    if (here === 'android' || here === 'other') return code ? location.replace('/app') : showAndroid();
    setup.forget();
    show($('computerSteps'), true);
}

start();
