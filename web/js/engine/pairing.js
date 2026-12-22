// The secrets and numbers with which two devices are introduced.

import { b64, equal, hkdf, hmac, randomBytes, sha256, tuple, unb64 } from './bytes.js';

const ids = (...all) => all.map((id) => unb64(id, 16));

export const newPairing = () => ({ id: b64(randomBytes(16)), secret: b64(randomBytes(16)) });

export const pairingLink = (origin, pairing, a) => `${origin}/phone#1.${pairing.id}.${pairing.secret}.${a}`;

/** Reads the part of a pairing link after its #, or returns null if it isn't one. */
export function parsePairing(fragment) {
    const [version, id, secret, a, ...rest] = fragment.replace(/^#/, '').split('.');
    if (version !== '1' || rest.length > 0) return null;
    try {
        ids(id, secret, a);
        return { id, secret, a };
    } catch {
        return null;
    }
}

export async function joinToken(pairing) {
    return hkdf(unb64(pairing.secret, 16), unb64(pairing.id, 16), 'pair-join');
}

/** Shows device a that b holds the secret from its QR code. */
export async function pairingMac(account, pairing, a, b) {
    const key = await hkdf(unb64(pairing.secret, 16), unb64(pairing.id, 16), 'pair-mac');
    return hmac(key, tuple('pair-qr', ...ids(account, pairing.id, a, b)));
}

export async function pairingMacIsValid(account, pairing, a, b, mac) {
    return equal(await pairingMac(account, pairing, a, b), unb64(mac, 32));
}

/** Binds a to its number before it has seen b's. */
export async function commitment(account, a, b, nonceA) {
    return sha256(tuple('sas-commit', ...ids(account, a, b), nonceA));
}

/** The six digits both devices show, such as "493 201". */
export async function comparisonDigits(account, a, b, nonceA, nonceB) {
    const hash = await sha256(tuple('sas', ...ids(account, a, b), nonceA, nonceB));
    const number = new DataView(hash.buffer).getBigUint64(0) % 1_000_000n;
    const digits = String(number).padStart(6, '0');
    return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}
