// Where a new send goes, unless the person picks another device.

/** Whether the server knows default destinations. */
export const hasDefaults = (account) => account.own?.default_destination !== undefined && account.info?.default_destination !== undefined;

/**
 * The first of this device's default, the account's, and the only other device that can receive. An offline
 * one counts too: nothing is ever sent somewhere else because of that. Null when the person has to choose.
 */
export function defaultDestination(account) {
    const chosen = [account.own?.default_destination, account.info?.default_destination].find((id) => id && account.canSendTo(id));
    if (chosen) return chosen;
    const { destinations } = account;
    return destinations.length === 1 ? destinations[0].id : null;
}
