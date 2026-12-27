import test from 'node:test';
import assert from 'node:assert/strict';
import { makeKeys, openKeys } from '../js/engine/keys.js';

test('keys kept as they are open and can never be read', async () => {
    const stored = await makeKeys();
    assert.equal(stored.encKey.extractable, false);
    assert.equal(stored.wrappedEncKey, undefined);
    assert.equal((await openKeys(stored)).encPub, stored.encPub);
});

test('wrapped keys open too, and stay unreadable', async () => {
    const stored = await makeKeys({ wrapped: true });
    assert.equal(stored.encKey, undefined);
    assert.equal(stored.wrapper.extractable, false);
    assert.equal((await openKeys(stored)).encKey.extractable, false);
});

test('keys the browser lost are refused', async () => {
    await assert.rejects(openKeys({ ...(await makeKeys()), encKey: null }));
});
