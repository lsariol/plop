// Where a new send goes, unless the person picks another device.

import { canConnect } from './direct.js';

/** Whether the server knows default destinations. */
export const hasDefaults = (account) => account.own?.default_destination !== undefined && account.info?.default_destination !== undefined;

/** Whether things may go straight to a device, or from it, once both are connected. */
export const canGoDirectly = ({ allowsDirect, features }, device) =>
    Boolean(allowsDirect && canConnect() && features.includes('direct') && device?.capabilities?.direct);

/** The most the server keeps of one send. Under Relay it only passes on. */
const mostKept = (policy) => (policy && policy.policy !== 'relay' ? policy.pending_bytes : Infinity);

/** The most an account and a device take at once: of everything, of what the server keeps, and of one file. */
export function limitsOf(account, device) {
    const policy = account.info?.policy;
    const kept = Math.min(mostKept(policy), policy?.max_transfer_bytes ?? Infinity);
    const most = canGoDirectly(account, device) ? policy?.max_transfer_bytes ?? Infinity : kept;
    return { most, kept, mostPerFile: device?.capabilities?.max_file_bytes ?? Infinity };
}

/** Whether so many sealed bytes are more than the server keeps, so that they can only go directly. */
export const needsDirect = ({ info }, bytes) => bytes > mostKept(info?.policy);

/** Under Relay nothing waits on the server, so both devices have to be there. */
export const isUnreachable = ({ info }, device) => info?.policy.policy === 'relay' && !device.online;

/** The default somebody chose for this device or else for the account, as far as it can receive. */
export const chosenDefault = (account) =>
    [account.own?.default_destination, account.info?.default_destination].find((id) => id && account.canSendTo(id)) ?? null;

/**
 * The first of this device's default, the account's, and the only other device that can receive. An offline
 * one counts too: nothing is ever sent somewhere else because of that. Null when the person has to choose.
 */
export function defaultDestination(account) {
    const chosen = chosenDefault(account);
    if (chosen) return chosen;
    const { destinations } = account;
    return destinations.length === 1 ? destinations[0].id : null;
}
