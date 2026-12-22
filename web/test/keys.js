// Fixed keys for tests.
import { Identity } from '../js/engine/keys.js';
import { unb64 } from '../js/engine/bytes.js';

export const fromHex = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));
export const toHex = (bytes) => Buffer.from(bytes).toString('hex');

/** Reads a raw private key, which WebCrypto only takes wrapped in PKCS #8. */
export function privateKey(name, raw) {
    const type = name === 'X25519' ? '6e' : '70';
    const pkcs8 = Buffer.concat([fromHex(`302e020100300506032b65${type}04220420`), raw]);
    return crypto.subtle.importKey('pkcs8', pkcs8, name, false, name === 'X25519' ? ['deriveBits'] : ['sign']);
}

/** The identity of one of the shared vectors' devices. */
export async function identityOf(device) {
    return new Identity({
        id: device.device_id,
        signKey: await privateKey('Ed25519', unb64(device.sign_seed, 32)),
        signPub: unb64(device.statement.sign_pub, 32),
        encKey: await privateKey('X25519', unb64(device.enc_priv, 32)),
        encPub: unb64(device.statement.enc_pub, 32),
        keyNo: device.statement.key_no,
    });
}
