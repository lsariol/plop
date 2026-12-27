// Comparing six digits, on a device that's already in the account.

import { $, busy, openDialog, setError, setText, show } from './dom.js';
import { deviceText } from './settings.js';
import { problem } from './words.js';

const dialog = $('compareDialog');

export function createCompare({ account, introductions }) {
    let peer = null;

    async function run(button, act) {
        await busy(button, async () => {
            setError($('compareError'), null);
            try {
                await act();
            } catch (err) {
                setError($('compareError'), problem(err));
                render();
            }
        });
    }

    $('compareMatch').addEventListener('click', () => run($('compareMatch'), () => introductions.agree()));
    $('compareDiffer').addEventListener('click', () => run($('compareDiffer'), () => introductions.refuse(introductions.comparison.device)));
    $('compareAgain').addEventListener('click', () => run($('compareAgain'), () => introductions.compare(peer)));
    $('compareClose').addEventListener('click', () => dialog.close());

    function open() {
        setError($('compareError'), null);
        openDialog(dialog, () => {
            peer = null;
            introductions.closeComparison();
        });
    }

    function render() {
        const { comparison } = introductions;
        if (account.phase !== 'ready') {
            if (dialog.open) dialog.close();
            return;
        }
        if (comparison && !dialog.open) {
            peer = comparison.peer;
            open();
        }
        if (!dialog.open || !peer) return;

        const name = account.nameOf(peer);
        const device = account.device(peer);
        const digits = !comparison?.ended && comparison?.digits;
        const added = comparison?.agreed && device?.state === 'trusted';
        setText($('compareTitle'), `Approve “${name}”`);
        setText($('compareId'), device ? deviceText(device) : '');
        setText($('compareNumber'), digits || '');
        show($('compareNumber'), Boolean(digits) && !comparison.agreed);
        show($('compareMatch'), Boolean(digits) && !comparison.agreed);
        show($('compareDiffer'), Boolean(digits) && !comparison.agreed);
        show($('compareAgain'), !digits && (!comparison || comparison.ended === 'failed'));
        setText($('compareClose'), added ? 'Done' : 'Close');
        setText(
            $('compareText'),
            added
                ? `“${name}” was added.`
                : comparison?.agreed
                  ? `Now choose “They match” on “${name}” too.`
                  : digits
                    ? `Does “${name}” show the same number?`
                    : comparison?.ended === 'refused'
                      ? `“${name}” was turned away.`
                      : comparison && !comparison.ended
                        ? `Open Plop on “${name}” and keep it open. A number appears here and there.`
                        : "That didn't work.",
        );
    }

    return {
        render,
        /** Starts comparing with a device. */
        async start(device) {
            peer = device;
            open();
            render();
            await run($('compareAgain'), () => introductions.compare(device));
        },
    };
}
