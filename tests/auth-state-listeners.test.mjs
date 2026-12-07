import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { useMultiFileAuthState } from '../lib/Utils/use-multi-file-auth-state.js';

test('auth states share one process exit/signal coordinator', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'bv2-auth-listeners-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const before = {
        exit: process.listenerCount('exit'),
        sigint: process.listenerCount('SIGINT'),
        sigterm: process.listenerCount('SIGTERM')
    };
    const states = [];
    for (let i = 0; i < 5; i++) {
        states.push(await useMultiFileAuthState(join(root, String(i))));
    }
    t.after(() => states.forEach(state => state._destroy()));
    assert.equal(process.listenerCount('exit'), before.exit + 1);
    assert.equal(process.listenerCount('SIGINT'), before.sigint + 1);
    assert.equal(process.listenerCount('SIGTERM'), before.sigterm + 1);
    for (const state of states) {
        state._destroy();
    }
    assert.equal(process.listenerCount('exit'), before.exit);
    assert.equal(process.listenerCount('SIGINT'), before.sigint);
    assert.equal(process.listenerCount('SIGTERM'), before.sigterm);
});