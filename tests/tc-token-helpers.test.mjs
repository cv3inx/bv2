import assert from 'node:assert/strict';
import test from 'node:test';
import { isRegularUser, issueTcTokenIfNeeded, readTcToken } from '../lib/Utils/tc-token-utils.js';

const makeSock = () => {
    const data = {};
    const writes = [];
    return {
        data,
        writes,
        authState: {
            keys: {
                get: async (type, ids) => Object.fromEntries(ids.filter(id => data[type]?.[id] !== undefined).map(id => [id, data[type][id]])),
                set: async update => {
                    writes.push(update);
                    for (const [type, values] of Object.entries(update)) {
                        Object.assign(data[type] ??= {}, values);
                    }
                }
            }
        },
        signalRepository: {
            lidMapping: {
                getLIDForPN: async () => null,
                getPNForLID: async () => null
            }
        },
        serverProps: {},
        issuePrivacyTokens: async () => ({})
    };
};

test('tc-token helpers classify JIDs and expose stored valid tokens', async () => {
    assert.equal(isRegularUser('123@s.whatsapp.net'), true);
    assert.equal(isRegularUser('123@lid'), true);
    assert.equal(isRegularUser('0@s.whatsapp.net'), false);
    assert.equal(isRegularUser('x@bot'), false);
    const sock = makeSock();
    const now = Math.floor(Date.now() / 1000);
    await sock.authState.keys.set({ tctoken: { '123@s.whatsapp.net': { token: Buffer.from('token'), timestamp: now } } });
    assert.deepEqual(Array.from(await readTcToken(sock, '123@s.whatsapp.net')), Array.from(Buffer.from('token')));
    await sock.authState.keys.set({ tctoken: { '123@s.whatsapp.net': { token: Buffer.from('old'), timestamp: 1 } } });
    assert.equal(await readTcToken(sock, '123@s.whatsapp.net'), undefined);
});

test('tc-token issuance dedupes and persists the sender timestamp', async () => {
    const sock = makeSock();
    await Promise.all([
        issueTcTokenIfNeeded(sock, '123@s.whatsapp.net'),
        issueTcTokenIfNeeded(sock, '123@s.whatsapp.net')
    ]);
    const entry = sock.data.tctoken['123@s.whatsapp.net'];
    assert.ok(entry);
    assert.equal(typeof entry.senderTimestamp, 'number');
    assert.equal(entry.token.length, 0);
    // the index write includes the issued JID
    const index = sock.writes.find(write => write.tctoken?.__index);
    assert.ok(index);
    assert.match(Buffer.from(index.tctoken.__index.token).toString(), /123@s\.whatsapp\.net/);
});