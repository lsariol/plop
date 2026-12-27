// Offers notifications: as the last step of setting up a device, or once to one that was set up without them.

import { $, busy, setError, setText, show } from './dom.js';
import { local } from './storage.js';
import { problem, thisDevice } from './words.js';

/** 'no' once the person didn't want them. */
const ANSWER = 'plop-offer-notifications';
/** How long a new device waits to learn whether it can have them. */
const PATIENCE = 4_000;

/** `onDone` is called when the step is over. */
export function createNotifying({ inbox, push, onDone }) {
    let step = null; // 'looking' or 'asking', while a device is being set up

    const canOffer = () => push.state === 'off' && inbox.canReceive === true && local.get(ANSWER) !== 'no';
    const isUnknown = () => push.state === 'unknown' || inbox.canReceive === null;

    function finish() {
        step = null;
        onDone();
    }

    function decline() {
        local.set(ANSWER, 'no');
        finish();
    }

    /** Asks the browser, which asks the person. Returns whether that was answered. */
    async function turnOn() {
        await push.turnOn();
        if (push.state === 'blocked') local.set(ANSWER, 'no');
        return push.state !== 'off';
    }

    $('notifyYes').addEventListener('click', () =>
        busy($('notifyYes'), async () => {
            setError($('notifyError'), null);
            try {
                if (await turnOn()) finish();
                else setError($('notifyError'), 'The question was closed without an answer. Try again, or choose “Not now”.');
            } catch (err) {
                setError($('notifyError'), problem(err));
            }
        }),
    );
    $('notifyNo').addEventListener('click', decline);

    return {
        canOffer,
        decline,
        turnOn,
        /** Starts the step on a device that was just set up. */
        begin() {
            step = 'looking';
            setError($('notifyError'), null);
            setTimeout(() => {
                if (step === 'looking') finish();
            }, PATIENCE);
        },
        /** Whether the step is what to show now. */
        get isDue() {
            if (step && !isUnknown()) step = canOffer() ? 'asking' : null;
            return step !== null;
        },
        render() {
            if (push.state === 'on') local.remove(ANSWER); // whoever turned them on wants them the next time too
            setText($('notifyTitle'), `${thisDevice()} is set up`);
            show($('notifyWait'), step === 'looking');
            show($('notifyAsk'), step === 'asking');
        },
    };
}
