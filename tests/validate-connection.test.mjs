import assert from 'node:assert/strict';
import test from 'node:test';
import { proto } from '../WAProto/index.js';
import { generateLoginNode, generateRegistrationNode } from '../lib/Utils/validate-connection.js';

const { Platform } = proto.ClientPayload.UserAgent;
const config = { version: [2, 3000, 1], browser: ['Test', 'Chrome', '1'] };
const platform = overrides => generateLoginNode('1234:1@s.whatsapp.net', { ...config, ...overrides }).userAgent.platform;

test('platform config overrides the browser-derived user agent platform', () => {
    assert.equal(platform({ platform: 'ANDROID' }), Platform.ANDROID);
    assert.equal(platform({ platform: 'IOS' }), Platform.IOS);
});

test('unknown platform and default config keep the previous behavior', () => {
    assert.equal(platform({ platform: 'NO_SUCH_PLATFORM' }), Platform.WEB);
    assert.equal(platform({}), Platform.WEB);
    assert.equal(platform({ browser: ['Test', 'Android', '1'] }), Platform.ANDROID);
});

test('registration ignores the platform override so linking still works', async () => {
    const { initAuthCreds } = await import('../lib/Utils/auth-utils.js');
    const register = overrides => generateRegistrationNode(initAuthCreds(), { ...config, ...overrides }).userAgent.platform;
    assert.equal(register({ platform: 'ANDROID' }), Platform.WEB);
    assert.equal(register({ browser: ['Test', 'Android', '1'] }), Platform.WEB);
});
