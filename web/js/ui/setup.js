// The setup code of a QR code, on its way from the phone page to the app in the same tab.

import { parsePairing } from '../engine/pairing.js';
import { session } from './storage.js';

const KEY = 'plop-setup';

/** Reads a setup code from what was scanned, copied or pasted: the code itself or its whole link. */
export function readSetupCode(text) {
    const trimmed = text.trim();
    return parsePairing(trimmed.slice(trimmed.indexOf('#') + 1));
}

/** Takes a code out of the address before anything else can see it. */
export function takeFromAddress() {
    const code = location.hash.slice(1);
    if (!code) return;
    history.replaceState(null, '', location.pathname);
    if (readSetupCode(code)) session.set(KEY, code);
}

export const kept = () => session.get(KEY);

export const forget = () => session.remove(KEY);
