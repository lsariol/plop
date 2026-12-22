// A device's own keys, and checks of other devices' keys.

import { b64, equal, randomBytes, sha256, tuple, u64, unb64 } from './bytes.js';
import * as hpke from './hpke.js';

const subtle = crypto.subtle;
const ED25519 = { name: 'Ed25519' };
const X25519 = { name: 'X25519' };

export const deviceId = async (signPub) => (await sha256(tuple('device-id', signPub))).slice(0, 16);

export async function verify(signPub, message, signature) {
    try {
        return await subtle.verify(ED25519, await subtle.importKey('raw', signPub, ED25519, true, ['verify']), signature, message);
    } catch {
        return false; // a malformed key or signature
    }
}

/**
 * Makes a new device's keys in the form they're stored in. Safari loses a stored X25519 key: there it's
 * kept `wrapped` under a key that can't leave the browser.
 */
export async function makeKeys({ wrapped = false } = {}) {
    const sign = await subtle.generateKey(ED25519, false, ['sign', 'verify']);
    const enc = await subtle.generateKey(X25519, wrapped, ['deriveBits']);
    return {
        signKey: sign.privateKey,
        signPub: new Uint8Array(await subtle.exportKey('raw', sign.publicKey)),
        ...(wrapped ? await wrap(enc.privateKey) : { encKey: enc.privateKey }),
        encPub: new Uint8Array(await subtle.exportKey('raw', enc.publicKey)),
        keyNo: 1,
    };
}

async function wrap(encKey) {
    const wrapper = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
    const iv = randomBytes(12);
    return { wrapper, iv, wrappedEncKey: new Uint8Array(await subtle.wrapKey('jwk', encKey, wrapper, { name: 'AES-GCM', iv })) };
}

/** What a device can do with its stored keys. It's used once, to be sure the browser kept them well. */
export async function openKeys(stored) {
    const { signKey, signPub, wrapper, iv, wrappedEncKey, encPub, keyNo } = stored;
    if (!signKey || !(stored.encKey || wrapper)) throw new Error("The browser didn't keep this device's keys.");
    const encKey = stored.encKey
        ?? await subtle.unwrapKey('jwk', wrappedEncKey, wrapper, { name: 'AES-GCM', iv }, X25519, false, ['deriveBits']);
    const identity = new Identity({ signKey, signPub, encKey, encPub, keyNo, id: b64(await deviceId(signPub)) });

    const message = randomBytes(32);
    const [signature, sealed] = await Promise.all([identity.sign(message), hpke.seal(encPub, message, message, message)]);
    const opened = await hpke.open(encKey, encPub, message, message, sealed);
    if (!await verify(signPub, message, signature) || !equal(opened, message)) {
        throw new Error("This device's keys don't work any more.");
    }
    return identity;
}

export class Identity {
    constructor(parts) {
        Object.assign(this, parts);
    }

    async sign(message) {
        return new Uint8Array(await subtle.sign(ED25519, this.signKey, message));
    }

    /** The keys as the server and the other devices get them, signed. */
    async statement(account) {
        const { signPub, encPub, keyNo } = this;
        const sig = await this.sign(tuple('device-keys', unb64(account, 16), signPub, encPub, u64(keyNo)));
        return { sign_pub: b64(signPub), enc_pub: b64(encPub), key_no: keyNo, key_sig: b64(sig) };
    }

    /** Shows the server that this device holds its signing key. */
    async proof(account, challenge) {
        const { signPub, encPub, keyNo } = this;
        return b64(await this.sign(tuple('register', unb64(account, 16), unb64(challenge, 32), signPub, encPub, u64(keyNo))));
    }
}

/** Checks that a device's keys belong to its ID and to each other, and returns whether they do. */
export async function keysAreValid(account, device) {
    try {
        const signPub = unb64(device.sign_pub, 32);
        const encPub = unb64(device.enc_pub, 32);
        if (device.key_no < 1 || b64(await deviceId(signPub)) !== device.id) return false;
        return await verify(signPub, tuple('device-keys', unb64(account, 16), signPub, encPub, u64(device.key_no)), unb64(device.key_sig, 64));
    } catch {
        return false;
    }
}
