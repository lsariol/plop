// The descriptions with which two devices find and recognize each other for a direct connection. Each is signed
// by the device it's from, and names the only certificate its connection may have.

import { b64, sha256, tuple, unb64, utf8 } from './bytes.js';
import { verify } from './keys.js';

const LONGEST = 16 * 1024;
const LONGEST_CANDIDATE = 1024;

/** The fields each signature is bound to. An attempt's IDs are in text form. */
const attemptFields = (a) => [a.account, a.transfer, a.session, a.sender, a.destination].map((id) => unb64(id, 16));

const offerBytes = async (attempt, offer) => tuple('direct-offer', ...attemptFields(attempt), await sha256(utf8(offer)));

const answerBytes = async (attempt, offer, answer) =>
    tuple('direct-answer', ...attemptFields(attempt), await sha256(utf8(offer)), await sha256(utf8(answer)));

export const signOffer = async (identity, attempt, offer) => b64(await identity.sign(await offerBytes(attempt, offer)));

export const signAnswer = async (identity, attempt, offer, answer) => b64(await identity.sign(await answerBytes(attempt, offer, answer)));

async function isSigned(signPub, makeBytes, sig) {
    try {
        return await verify(unb64(signPub, 32), await makeBytes(), unb64(sig, 64));
    } catch {
        return false; // something in it isn't even base64
    }
}

/** Whether the sender itself signed an offer for exactly this attempt. */
export const offerIsSigned = (senderSignPub, attempt, offer, sig) => isSigned(senderSignPub, () => offerBytes(attempt, offer), sig);

/** Whether the destination itself signed an answer to exactly this offer. */
export const answerIsSigned = (destinationSignPub, attempt, offer, answer, sig) =>
    isSigned(destinationSignPub, () => answerBytes(attempt, offer, answer), sig);

export const isDescription = (sdp) => typeof sdp === 'string' && sdp.length > 0 && sdp.length <= LONGEST;

/**
 * A signed description as the browser may use it: about nothing but a channel, and with only the SHA-256
 * fingerprints of the certificate. Null if there is none, since the browser would take a weaker one.
 */
export function usable(sdp) {
    const media = sdp.match(/^m=.*/gm) ?? [];
    const lines = sdp.split(/\r?\n/);
    const isSha256 = (line) => /^a=fingerprint:sha-256 /i.test(line);
    if (media.length !== 1 || !media[0].startsWith('m=application ') || !lines.some(isSha256)) return null;
    return lines.filter((line) => !/^a=fingerprint:/i.test(line) || isSha256(line)).join('\r\n');
}

/**
 * Whether a candidate is one a direct connection uses. It isn't signed, so its address must be a plain one or a
 * name of the local network: else a server could have this device look up any name on the internet.
 */
export function isUsableCandidate(data) {
    const line = data?.candidate;
    if (typeof line !== 'string' || line.length > LONGEST_CANDIDATE) return false;
    const [, component, transport, , host, , typ, type] = line.split(' ');
    return component === '1' && transport?.toLowerCase() === 'udp' && typ === 'typ' && ['host', 'srflx', 'prflx'].includes(type)
        && (/^\d+(\.\d+){3}$/.test(host) || /^[\da-f:]*:[\da-f:.]*$/i.test(host) || /^[\da-z-]{1,63}\.local$/i.test(host));
}
