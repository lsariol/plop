// What a notification says about something that waits for this device. Used by the service worker, which
// only looks: it never saves or acknowledges anything.

import * as database from './database.js';
import { request } from './api.js';
import { openKeys } from './keys.js';
import { plainText } from './names.js';
import { openTransfer } from './opening.js';
import { summary } from './summary.js';
import { trustedBy } from './trust.js';

/** Such as {what: "Photo", from: "Desk"}, or null when the sender isn't trusted here or the person wants no such details. */
export async function describeArrival(id) {
    const [keys, account, devices, statements, hidden] = await Promise.all(
        ['keys', 'account', 'devices', 'statements', 'hidePreviews'].map((key) => database.get(key)));
    if (hidden || !keys || !account?.trusted) return null;
    const [identity, transfer] = await Promise.all([openKeys(keys), request('GET', `/transfers/${id}`)]);
    const sender = devices?.find((d) => d.id === transfer.sender_id);
    // The statements were checked when they were kept, and the keys too.
    if (!sender?.keysValid || !transfer.sealed_key || !trustedBy(identity.id, statements ?? []).has(sender.id)) return null;
    const { manifest } = await openTransfer(account.id, identity, sender, transfer);
    return { what: summary(manifest), from: plainText(sender.name) };
}

/** How many things the Inbox holds that weren't seen yet, and which of these transfers aren't among them. */
export async function countUnseen(waiting) {
    const received = new Map((await database.allReceived()).map((r) => [r.id, r]));
    const unseen = [...received.values()].filter((r) => r.state === 'saved' && !r.gone && !r.seen);
    return unseen.length + waiting.filter((id) => !(received.get(id)?.state === 'saved')).length;
}
