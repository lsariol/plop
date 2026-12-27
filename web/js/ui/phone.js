// The page a QR code opens. The app on an iPhone's home screen can't see the browser's data, so its icon takes the setup code along.

import { isInstalled, platform } from '../engine/platform.js';
import { $, el, setText, show } from './dom.js';
import * as setup from './setup.js';

let installPrompt = null;

/** Safari reads the manifest once, as soon as it's there, so the address has to be right by then. */
function addManifest(name) {
    document.head.append(el('link', { rel: 'manifest', href: `/static/${name}` }));
}

function showIPhone(code) {
    if (code) setup.leaveForIcon(code);
    addManifest(code ? 'manifest-setup.json' : 'manifest.json');
    show($('iphoneSteps'), true);
    show($('iphoneTime'), Boolean(code));
    setText(
        $('missingHint'),
        code
            ? 'No “Add to Home Screen”? Open this page in Safari: scan the QR code with the Camera app.'
            : 'No “Add to Home Screen”? Open this page in Safari.',
    );
    setText(
        $('lastStep'),
        code
            ? 'It signs in by itself.'
            : 'There, type the code from your PC, or sign in with your password. To skip that, scan the QR code in Plop on your PC instead.',
    );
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
    if (code && (here === 'android' || here === 'other')) return location.replace('/app');
    addManifest('manifest.json');
    if (here === 'android' || here === 'other') return showAndroid();
    setup.forget();
    show($('computerSteps'), true);
}

start();
