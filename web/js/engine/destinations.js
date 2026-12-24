// Where a new send goes, unless the person picks another device.

/** Whether the server knows default destinations. */
export const hasDefaults = (account) => account.own?.default_destination !== undefined && account.info?.default_destination !== undefined;

/** The most an account and a device take at once: of everything, and of one file. */
export function limitsOf({ info }, device) {
    const policy = info?.policy;
    const most = policy ? Math.min(policy.max_transfer_bytes, policy.policy === 'relay' ? Infinity : policy.pending_bytes) : Infinity;
    return { most, mostPerFile: device?.capabilities?.max_file_bytes ?? Infinity };
}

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
