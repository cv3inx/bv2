import assert from 'node:assert/strict';
import test from 'node:test';
import { UsernameMappingStore } from '../lib/Signal/username-mapping.js';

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

test('username mappings persist both directions and invalidate old usernames', async () => {
    const keys = makeKeys();
    const store = new UsernameMappingStore(keys, { warn() {}, trace() {} });
    await store.storeUsernameMappings([{ lid: '123@lid', username: 'Alice' }]);
    assert.equal(await store.getLIDForUsername('alice'), '123@lid');
    assert.equal(await store.getUsernameForLID('123@lid'), 'Alice');
    assert.deepEqual(keys.data['username-mapping'], {
        'lid:123': 'Alice',
        'username:alice': '123'
    });
    await store.storeUsernameMappings([{ lid: '123@lid', username: 'Bob' }]);
    assert.equal(await store.getLIDForUsername('alice'), null);
    assert.equal(await store.getLIDForUsername('bob'), '123@lid');
    await store.removeUsernameMappings(['123@lid']);
    assert.equal(await store.getLIDForUsername('bob'), null);
    store.close();
});

test('username mappings reject invalid entries and preserve valid pairs', async () => {
    const keys = makeKeys();
    const store = new UsernameMappingStore(keys, { warn() {}, trace() {} });
    await store.storeUsernameMappings([
        { lid: '123@s.whatsapp.net', username: 'not-a-lid' },
        { lid: '123@lid', username: '' },
        { lid: '456@lid', username: 'valid_name' }
    ]);
    assert.deepEqual(Object.keys(keys.data['username-mapping']).sort(), ['lid:456', 'username:valid_name']);
    assert.equal(await store.getLIDForUsername('valid_name'), '456@lid');
    assert.equal(await store.getUsernameForLID('123@s.whatsapp.net'), null);
    store.close();
});
