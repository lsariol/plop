// HPKE (RFC 9180), base mode, one message: X25519, HKDF-SHA256 and AES-256-GCM.
// Checked against the RFC's own test vector in web/test/hpke.test.js.

import { concat, hmac, utf8 } from './bytes.js';

const subtle = crypto.subtle;
const X25519 = { name: 'X25519' };

const VERSION = utf8('HPKE-v1');
const KEM = concat(utf8('KEM'), new Uint8Array([0x00, 0x20]));
const SUITE = concat(utf8('HPKE'), new Uint8Array([0x00, 0x20, 0x00, 0x01, 0x00, 0x02]));
const EMPTY = new Uint8Array(0);
const NO_SALT = new Uint8Array(32); // the same as an empty one, which browsers refuse as an HMAC key

const importPublic = (raw) => subtle.importKey('raw', raw, X25519, true, []);
const exchange = async (privateKey, publicKey) =>
    new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: publicKey }, privateKey, 256));

const extract = (salt, suite, name, secret) => hmac(salt, concat(VERSION, suite, utf8(name), secret));

/** Every length HPKE needs here fits in one block of HMAC-SHA256. */
async function expand(key, suite, name, info, length) {
    const block = await hmac(key, concat(new Uint8Array([0, length]), VERSION, suite, utf8(name), info, new Uint8Array([1])));
    return block.slice(0, length);
}

async function messageKey(shared, enc, recipient, info) {
    const secretKey = await extract(NO_SALT, KEM, 'eae_prk', shared);
    const kemSecret = await expand(secretKey, KEM, 'shared_secret', concat(enc, recipient), 32);
    const context = concat(
        new Uint8Array([0]),
        await extract(NO_SALT, SUITE, 'psk_id_hash', EMPTY),
        await extract(NO_SALT, SUITE, 'info_hash', info),
    );
    const secret = await extract(kemSecret, SUITE, 'secret', EMPTY);
    const [key, iv] = await Promise.all([
        expand(secret, SUITE, 'key', context, 32),
        expand(secret, SUITE, 'base_nonce', context, 12),
    ]);
    return { key: await subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']), iv };
}

/** Seals to a public key; the result is the sender's one-time public key, then the ciphertext. */
export async function seal(recipient, info, aad, plain, oneTime) {
    oneTime ??= await subtle.generateKey(X25519, false, ['deriveBits']);
    const enc = new Uint8Array(await subtle.exportKey('raw', oneTime.publicKey));
    const { key, iv } = await messageKey(await exchange(oneTime.privateKey, await importPublic(recipient)), enc, recipient, info);
    return concat(enc, await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain));
}

/** Opens what was sealed to the public key belonging to privateKey. */
export async function open(privateKey, publicKey, info, aad, sealed) {
    const enc = sealed.subarray(0, 32);
    const { key, iv } = await messageKey(await exchange(privateKey, await importPublic(enc)), enc, publicKey, info);
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, sealed.subarray(32)));
}
