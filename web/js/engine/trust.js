// Which devices belong to the account, worked out from what the devices themselves signed.

import { b64, tuple, u64, unb64 } from './bytes.js';
import { deviceId, verify } from './keys.js';

const statementBytes = (account, s) => tuple(s.kind, unb64(account, 16), unb64(s.by, 16), unb64(s.subject, 16), u64(s.issued_at));

/** Signs an approval or revocation of another device. */
export async function makeStatement(identity, account, kind, subject) {
    const statement = { kind, by: identity.id, by_sign_pub: b64(identity.signPub), subject, issued_at: Math.floor(Date.now() / 1000) };
    statement.sig = b64(await identity.sign(statementBytes(account, statement)));
    return statement;
}

export async function statementIsValid(account, s) {
    try {
        if (s.kind !== 'approval' && s.kind !== 'revocation') return false;
        const signPub = unb64(s.by_sign_pub, 32);
        if (b64(await deviceId(signPub)) !== s.by) return false;
        return await verify(signPub, statementBytes(account, s), unb64(s.sig, 64));
    } catch {
        return false;
    }
}

/** One name for each thing a device can say, since saying it twice changes nothing. */
export const statementKey = (s) => `${s.kind} ${s.by} ${s.subject}`;

/** The devices `me` trusts, itself always included. The statements must have been checked. */
export function trustedBy(me, statements) {
    const approvals = statements.filter((s) => s.kind === 'approval');
    const reach = follow(me, approvals, new Set());
    const revoked = new Set(statements.filter((s) => s.kind === 'revocation' && reach.has(s.by)).map((s) => s.subject));
    return follow(me, approvals, revoked);
}

function follow(me, approvals, without) {
    const found = new Set([me]);
    for (const by of found) {
        // it also visits what's added on the way
        for (const s of approvals) {
            if (s.by === by && !without.has(s.subject)) found.add(s.subject);
        }
    }
    return found;
}

/** The devices `me` would stop trusting, besides the one it removes. */
export function lostWithout(me, statements, removed) {
    const after = trustedBy(me, [...statements, { kind: 'revocation', by: me, subject: removed }]);
    return [...trustedBy(me, statements)].filter((id) => id !== removed && !after.has(id));
}
