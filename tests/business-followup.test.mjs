import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGroupEmailInvitesCreateInput } from '../lib/Socket/mex-jobs.js';
import { extractCommunityMetadata } from '../lib/Socket/communities.js';
import { makeGraphQLSocket } from '../lib/Socket/graphql.js';
import { downloadAndProcessHistorySyncNotification } from '../lib/Utils/history.js';
import { deflateSync } from 'node:zlib';
import { proto } from '../WAProto/index.js';

test('a single group email string creates one invite input', () => {
    assert.deepEqual(buildGroupEmailInvitesCreateInput('123@g.us', 'a@example.com'), {
        group_jid: '123@g.us', emails: ['a@example.com']
    });
});

test('community addressing_mode is read from the response attribute', () => {
    const result = extractCommunityMetadata({
        tag: 'result', attrs: {},
        content: [{ tag: 'community', attrs: { id: '123', addressing_mode: 'pn' }, content: [] }]
    });
    assert.equal(result.addressingMode, 'pn');
});

test('history inflation rejects an oversized expanded payload', async () => {
    const compressed = deflateSync(Buffer.alloc(70 * 1024 * 1024, 1));
    await assert.rejects(downloadAndProcessHistorySyncNotification({
        initialHistBootstrapInlinePayload: compressed
    }), /too large|limit|maximum|exceed|ERR_BUFFER_TOO_LARGE/i);
});

test('an old GraphQL 401 cannot discard a token replaced while it was in flight', async t => {
    let release;
    const calls = [];
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (_url, options) => {
        const token = JSON.parse(options.body).access_token;
        calls.push(token);
        if (token === 'old') {
            await new Promise(resolve => { release = resolve; });
            return { ok: false, status: 401, json: async () => ({}) };
        }
        return { ok: true, json: async () => ({ data: { xwa2_ai_studio_wa_memory_query: { memories: [] } } }) };
    };
    let nonces = 0;
    const sock = makeGraphQLSocket({
        wwwGetNonce: async () => { nonces++; return { nonce: 'n' }; },
        wwwExchangeNonce: async () => ({ access_token: 'exchanged' })
    });
    sock.setAccessToken('old');
    const pending = sock.aiStudioMemoryQuery();
    await new Promise(resolve => setImmediate(resolve));
    sock.setAccessToken('new');
    release();
    await pending;
    assert.deepEqual(calls, ['old', 'new']);
    assert.equal(nonces, 0);
});

test('product creation does not mutate a frozen input', async () => {
    const source = await import('../lib/Socket/business.js');
    const body = source.makeBusinessSocket.toString();
    assert.doesNotMatch(body, /create\.isHidden\s*=\s*!!create\.isHidden/);
});
