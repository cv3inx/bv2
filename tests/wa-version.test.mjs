import assert from 'node:assert/strict';
import test from 'node:test';
import { version as baileysVersion } from '../lib/Defaults/index.js';
import { fetchLatestWaWebVersion } from '../lib/Utils/generics.js';

test('fetchLatestWaWebVersion reads currentVersion from wppconnect', async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({ currentVersion: '2.3000.1057666814-alpha' })
    });
    const result = await fetchLatestWaWebVersion({ timeoutMs: 1000 });
    assert.deepEqual(result, { version: [2, 3000, 1057666814], isLatest: true });
});

test('fetchLatestWaWebVersion falls back to the bundled version on a bad payload', async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({ currentVersion: null })
    });
    const result = await fetchLatestWaWebVersion({ timeoutMs: 1000 });
    assert.deepEqual(result.version, baileysVersion);
    assert.equal(result.isLatest, false);
    assert.ok(result.error instanceof Error);
});