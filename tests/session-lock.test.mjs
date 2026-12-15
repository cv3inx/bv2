import assert from 'node:assert/strict';
import test from 'node:test';
import { Curve, generateSignalPubKey } from '../lib/Utils/crypto.js';
import { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } from '../lib/Utils/auth-utils.js';
import { makeLibSignalRepository } from '../lib/Signal/libsignal.js';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

test('session deletion cannot race and discard a newer encryption', async () => {
    const order = [];
    const raw = {};
    const store = {
        async get(type, ids) {
            return Object.fromEntries(ids.filter(id => raw[type]?.[id] != null).map(id => [id, raw[type][id]]));
        },
        async set(update) {
            if (update.session && Object.values(update.session).some(value => value === null)) order.push('delete');
            else if (update.session) order.push('encrypt');
            for (const [type, values] of Object.entries(update)) Object.assign(raw[type] ??= {}, values);
        }
    };
    const cached = makeCacheableSignalKeyStore(store, logger);
    const keys = addTransactionCapability(cached, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 });
    const creds = initAuthCreds();
    const repo = makeLibSignalRepository({ keys, creds }, logger);
    const jid = '123:1@s.whatsapp.net';
    const preKey = Curve.generateKeyPair();
    await keys.set({ 'pre-key': { '42': preKey } });
    await repo.injectE2ESession({
        jid,
        session: {
            registrationId: creds.registrationId,
            identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
            signedPreKey: {
                keyId: creds.signedPreKey.keyId,
                publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
                signature: creds.signedPreKey.signature
            },
            preKey: { keyId: 42, publicKey: generateSignalPubKey(preKey.public) }
        }
    });
    const encrypted = await repo.encryptMessage({ jid, data: Buffer.from('latest') });
    const deleting = repo.deleteSession([jid]);
    await Promise.all([encrypted, deleting]);
    assert.equal(order.at(-1), 'delete', 'deletion commits only after the latest encryption');
    assert.equal((await keys.get('session', [repo.jidToSignalProtocolAddress(jid)]))[repo.jidToSignalProtocolAddress(jid)], null);
    assert.ok(encrypted.ciphertext.length > 0, 'the completed encryption was not replaced by a concurrent delete');
    repo.close();
});
