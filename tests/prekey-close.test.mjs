import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { Boom } from '@hapi/boom';

const sourceOf = source => source.slice(source.indexOf('    /** generates and uploads a set of pre-keys'), source.indexOf('    const verifyCurrentPreKeyExists'));

test('closing during pre-key retry rejects the pending upload', async () => {
    const source = await readFile(new URL('../lib/Socket/socket.js', import.meta.url), 'utf8');
    const context = vm.createContext({
        INITIAL_PREKEY_COUNT: 1,
        Boom,
        DisconnectReason: { connectionClosed: 428 },
        logger: { debug() {}, info() {}, error() {} },
        creds: { me: { id: 'me@s.whatsapp.net' }, nextPreKeyId: 1 },
        ev: { emit() {} },
        keys: { transaction: async work => work() },
        getNextPreKeysNode: async () => ({ update: {}, node: { tag: 'iq', attrs: {} } }),
        query: async () => { throw new Error('upload failed'); },
        waitUntil: (() => {
            let resolve;
            const promise = new Promise(r => { resolve = r; });
            return { promise, resolve };
        })(),
        safeSetTimeout: (fn, ms) => {
            if (ms === 1000) context.cancelUpload();
            return setTimeout(fn, ms);
        },
        clearSafeTimer: id => clearTimeout(id),
        UPLOAD_TIMEOUT: 10000,
        MIN_PREKEY_COUNT: 1
    });
    vm.runInContext(`let uploadPreKeysPromise = null;\nlet cancelPreKeyUpload;\n${sourceOf(source)}\nglobalThis.upload = uploadPreKeys;\nglobalThis.cancelUpload = () => cancelPreKeyUpload?.();`, context);
    const pending = context.upload(1);
    const rejected = assert.rejects(pending, /closed during pre-key upload/);
    await rejected;
});
