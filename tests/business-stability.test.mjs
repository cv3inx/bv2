import assert from 'node:assert/strict';
import test from 'node:test';
import { toProductNode } from '../lib/Utils/business.js';
import { decodeBinaryNode, encodeBinaryNode } from '../lib/WABinary/index.js';
import { makeGraphQLSocket } from '../lib/Socket/graphql.js';
import { USyncBusinessProtocol } from '../lib/WAUSync/Protocols/USyncBusinessProtocol.js';

test('partial product updates do not require images and preserve URLs', () => {
    const node = toProductNode('product-id', { name: 'New name', price: 12000, url: 'https://example.com/product' });
    assert.equal(node.content.find(child => child.tag === 'media'), undefined);
    assert.equal(node.content.find(child => child.tag === 'name').content.toString(), 'New name');
    assert.equal(node.content.find(child => child.tag === 'url').content.toString(), 'https://example.com/product');
});

test('business hour numeric attributes remain valid on the wire', async () => {
    const node = {
        tag: 'business_hours_config',
        attrs: { day_of_week: 'monday', mode: 'specific_hours', open_time: String(540), close_time: String(1020) }
    };
    const decoded = await decodeBinaryNode(encodeBinaryNode({ tag: 'iq', attrs: { id: 'test' }, content: [node] }));

    assert.equal(decoded.content[0].attrs.open_time, '540');
    assert.equal(decoded.content[0].attrs.close_time, '1020');
});

test('USync business verified name decodes as text', () => {
    const result = new USyncBusinessProtocol().parser({
        tag: 'business', attrs: {},
        content: [{ tag: 'verified_name', attrs: {}, content: Buffer.from('Acme') }]
    });
    assert.equal(result.verifiedName, 'Acme');
});

test('GraphQL token variants are accepted and empty responses are rejected', async () => {
    const good = makeGraphQLSocket({
        wwwGetNonce: async () => ({ nonce: 'n' }),
        wwwExchangeNonce: async () => ({ token: 'secret' })
    });
    assert.equal(await good.acquireAccessToken(), 'secret');
    const bad = makeGraphQLSocket({
        wwwGetNonce: async () => ({ nonce: 'n' }),
        wwwExchangeNonce: async () => ({})
    });
    await assert.rejects(bad.acquireAccessToken(), /no access token/);
});

test('GraphQL non-HTTP error codes preserve the server error without a Boom constructor failure', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({ errors: [{ message: 'expired', extensions: { error_code: 'AUTH_EXPIRED' } }] })
    });
    try {
        const { executeWWWGraphQL } = await import('../lib/Socket/graphql.js');
        await assert.rejects(executeWWWGraphQL('1', {}, 'token'), error => {
            assert.equal(error.output.statusCode, 400);
            assert.equal(error.data.errorCode, 'AUTH_EXPIRED');
            assert.match(error.message, /expired/);
            return true;
        });
    }
    finally {
        globalThis.fetch = original;
    }
});
