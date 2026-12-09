import assert from 'node:assert/strict';
import test from 'node:test';
import { getMessageSecretKeyId, MessageSecretStore } from '../lib/Utils/message-secret-store.js';

const logger = { warn() {}, debug() {} };
const makeKeys = () => {
    const data = {};
    return {
        data,
        async get(type, ids) {
            return Object.fromEntries(ids.filter(id => data[type]?.[id] != null).map(id => [id, data[type][id]]));
        },
        async set(update) {
            for (const [type, values] of Object.entries(update)) {
                Object.assign(data[type] ??= {}, values);
            }
        }
    };
};

test('message secrets are stored in the auth key store and readable by another instance', async () => {
    const keys = makeKeys();
    const secret = Buffer.alloc(32, 7);
    const key = { remoteJid: '123@s.whatsapp.net', id: 'm1' };
    const id = getMessageSecretKeyId(key, '999@s.whatsapp.net');
    assert.ok(id);
    const first = new MessageSecretStore(keys, () => '999@s.whatsapp.net', logger);
    first.remember(key, { messageContextInfo: { messageSecret: secret } }, 1700000000);
    await first.flush();
    assert.deepEqual(keys.data['message-secret'][id].secret, secret);
    const second = new MessageSecretStore(keys, () => '999@s.whatsapp.net', logger);
    const found = await second.get(key);
    assert.deepEqual(Buffer.from(found.messageSecret), secret);
    assert.equal(found.timestampS, 1700000000);
});

test('message secret key ids are file-safe and stable across LID/PN forms', () => {
    const pn = { remoteJid: '123@s.whatsapp.net', id: 'm:1' };
    const id = getMessageSecretKeyId(pn, '999@s.whatsapp.net');
    assert.ok(id);
    assert.doesNotMatch(id, /[:/\\]/);
    assert.equal(id, getMessageSecretKeyId(pn, '999@s.whatsapp.net'));
});