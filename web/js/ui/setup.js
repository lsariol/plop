// The setup code of a QR code, on its way from the phone page to the app.

import { parsePairing } from '../engine/pairing.js';
import { local, session } from './storage.js';

const KEY = 'plop-setup';
const SPENT = 'plop-setup-spent';

/** Reads a setup code, or returns null if it isn't one. */
export const readSetupCode = parsePairing;

/** Takes a code out of the address before anything else can see it. */
export function takeFromAddress() {
    const code = location.hash.slice(1);
    if (!code) return;
    history.replaceState(history.state, '', location.pathname);
    // An icon on the home screen brings the code it was made with each time.
    if (readSetupCode(code) && local.get(SPENT) !== readSetupCode(code).id) session.set(KEY, code);
}

export const kept = () => session.get(KEY);

export const forget = () => session.remove(KEY);

/** Remembers that a code was used or has run out, so it isn't tried again. */
export function spend(code) {
    local.set(SPENT, readSetupCode(code).id);
    forget();
}

/** Puts the code in the address, which is what an iPhone's icon opens. The part after # is never sent. */
export const leaveForIcon = (code) => history.replaceState(null, '', `/app#${code}`);
