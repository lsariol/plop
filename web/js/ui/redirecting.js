// Sending something to another device than the one it was meant for, as long as nobody received it.

import { bytesToSend } from '../engine/content.js';
import { defaultDestination, isUnreachable, limitsOf } from '../engine/destinations.js';
import { onceResumed } from './activity.js';
import { goesStraight } from './composer.js';
import { renderDevices } from './devicelist.js';
import { $, busy, openDialog, setError, setText, show } from './dom.js';
import { problem, size } from './words.js';

export function createRedirecting({ account, outbox, tags }) {
    let send = null; // the one that's asked about
    let chosen = null; // the device it's to go to

    const others = ({ record }) => account.destinations.filter((d) => d.id !== record.destination).sort((a, b) => a.name.localeCompare(b.name));

    /** Why it can't go to a device, if so. */
    function objection(device) {
        if (!device) return "There's no other device here any more that could take it.";
        const { files } = send.content;
        const { most, mostPerFile } = limitsOf(account, device);
        if (files.some((f) => f.size > mostPerFile)) return `“${device.name}” takes files up to ${size(mostPerFile)}.`;
        if (bytesToSend(files) > most) return `Only ${size(most)} can be sent at once.`;
        return isUnreachable(account, device) ? `“${device.name}” is offline. Open Plop there first.` : null;
    }

    function render() {
        if (!$('redirectDialog').open) return;
        if (!send.canRedirect) return $('redirectDialog').close(); // it arrived meanwhile
        const devices = others(send);
        if (!devices.some((d) => d.id === chosen)) {
            const usual = defaultDestination(account);
            chosen = (devices.find((d) => d.id === usual) ?? devices.find((d) => d.online) ?? devices[0])?.id ?? null;
        }
        renderDevices($('redirectPlaces'), devices, chosen, (id) => {
            chosen = id;
            render();
        });
        const device = account.device(chosen);
        const why = objection(device);
        const note = why ?? (send.isPaused ? onceResumed(device.name) : goesStraight(account, device, send.content.files));
        setText($('redirectNote'), note ?? '');
        show($('redirectNote'), Boolean(note));
        $('redirectYes').disabled = Boolean(why);
    }

    $('redirectForm').addEventListener('submit', async (event) => {
        if (event.submitter?.value !== 'yes') return;
        event.preventDefault();
        await busy($('redirectYes'), async () => {
            try {
                await outbox.redirect(send, account.device(chosen), tags.namesOf(send.record));
                $('redirectDialog').close();
            } catch (err) {
                setError($('redirectError'), problem(err));
            }
        });
    });

    return {
        render,
        canGoElsewhere: (one) => one.canRedirect && others(one).length > 0,
        open(one) {
            send = one;
            chosen = null;
            const { title, destinationName: name } = one.record;
            setText($('redirectTitle'), `Send “${title}” to another device?`);
            setText($('redirectText'), `${name} hasn't received this yet. It's canceled there, and goes to the device you choose.`);
            show($('redirectText'), one.unfinished);
            setError($('redirectError'), null);
            openDialog($('redirectDialog'));
            render();
            $('redirectTitle').focus();
        },
    };
}
