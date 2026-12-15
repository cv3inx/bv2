import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { Boom } from '@hapi/boom';

const body = source => source.slice(source.indexOf('    const sendPromise ='), source.indexOf('    const pendingAckWaiters'));

test('a send timeout makes the uncertain transport unusable before retry', async () => {
    const source = await readFile(new URL('../lib/Socket/socket.js', import.meta.url), 'utf8');
    let closed = false;
    let ended;
    const ws = { isOpen: true, send: () => {} };
    const context = vm.createContext({
        ws,
        promisify,
        closed,
        connectTimeoutMs: 5,
        logger: { warn() {} },
        noise: { encodeFrame: data => data },
        promiseTimeout: (ms, fn) => new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Boom('send timeout', { statusCode: 408 })), ms);
            fn(resolve, reject).finally(() => clearTimeout(timer));
        }),
        sendPromise: async () => new Promise(() => {}),
        end: async error => { ws.isOpen = false; ended = error; },
        Boom,
        DisconnectReason: { connectionClosed: 428, connectionLost: 408 }
    });
    vm.runInContext(`let closed = false;\n${body(source)}\nglobalThis.sendRawMessage = sendRawMessage;`, context);
    await assert.rejects(context.sendRawMessage(Buffer.from('first')), /timeout/);
    assert.equal(ended.output.statusCode, 408);
    await assert.rejects(context.sendRawMessage(Buffer.from('retry')), /Connection Closed/);
});
