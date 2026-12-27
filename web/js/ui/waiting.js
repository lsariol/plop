// The screen of a device that signed in but isn't trusted yet.

import { $, ask, busy, setError, setText, show } from './dom.js';
import { deviceText } from './settings.js';
import { count, problem } from './words.js';

const ENDED = {
    refused: "The number wasn't confirmed, so this device wasn't added.",
    failed: "That didn't work: the two devices couldn't check each other. Choose “Approve” again on your other device.",
};

export function createWaiting({ account, inbox, introductions }) {
    const run = (button, act) =>
        busy(button, async () => {
            setError($('waitingError'), null);
            try {
                await act();
            } catch (err) {
                setError($('waitingError'), problem(err));
            }
        });

    $('waitingMatch').addEventListener('click', () => run($('waitingMatch'), () => introductions.agree()));
    $('waitingDiffer').addEventListener('click', () => run($('waitingDiffer'), () => introductions.refuse(account.me)));
    $('waitingStop').addEventListener('click', () =>
        run($('waitingStop'), async () => {
            if (await ask('Stop adding this device?', 'You can sign in again whenever you like.', 'Stop')) await account.leave();
        }),
    );

    function text(name) {
        const { comparison, scan } = introductions;
        if (comparison?.ended) return ENDED[comparison.ended];
        if (comparison?.digits) return `“${account.nameOf(comparison.peer)}” wants to add this device.`;
        if (comparison) return `Connecting to “${account.nameOf(comparison.peer)}”.`;
        const compare = `open Plop's Settings on a device you already use, and choose “Approve” next to ${name ? `“${name}”` : 'this one'}.`;
        if (scan === 'going') return `Finishing up. Keep the QR code open on your other device. If nothing happens, ${compare}`;
        if (scan === 'failed') return `The QR code ran out. To go on without it, ${compare}`;
        if (scan === 'misled') return `The QR code doesn't match the device that made it, so it wasn't used. To go on without it, ${compare}`;
        return `Now ${compare}`;
    }

    return {
        render() {
            if (account.phase !== 'waiting') return;
            const { comparison } = introductions;
            setText($('waitingText'), text(account.own?.name));
            setText($('waitingId'), account.own ? deviceText(account.own) : '');
            const { length } = account.kept ? inbox.saved : [];
            show($('waitingKept'), length > 0);
            setText(
                $('waitingKept'),
                `${count(length, 'thing', 'things')} this device received ${length === 1 ? 'comes' : 'come'} back to the Inbox once it's approved.`,
            );
            const digits = !comparison?.ended && comparison?.digits;
            show($('waitingDigits'), Boolean(digits));
            setText($('waitingNumber'), digits || '');
            show($('waitingAsk'), !comparison?.agreed);
            show($('waitingButtons'), !comparison?.agreed);
            show($('waitingAgreed'), Boolean(comparison?.agreed));
        },
    };
}
