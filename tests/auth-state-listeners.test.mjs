import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { countAuthFileLocks, useMultiFileAuthState } from '../lib/Utils/use-multi-file-auth-state.js';
import { useSingleFileAuthState } from '../lib/Utils/use-single-file-auth-state.js';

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

test('single-file auth flush persists keys and credentials before close', async t => {
    const root = await mkdtemp(join(tmpdir(), 'bv2-single-auth-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = join(root, 'auth.json');
    const auth = await useSingleFileAuthState(file);
    t.after(() => auth._destroy());
    auth.state.keys.set({ session: { '123.0': Buffer.from('ratchet') } });
    auth.state.creds.me = { id: '123@s.whatsapp.net' };
    auth.saveCreds();
    await auth._flushCreds();
    const written = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(written.creds.me.id, '123@s.whatsapp.net');
    assert.deepEqual(written['session123.0'], { type: 'Buffer', data: Buffer.from('ratchet').toString('base64') });
    await auth._flushCreds();
    auth._destroy();
});

test('multi-file teardown preserves a pending credential write', async t => {
    const root = await mkdtemp(join(tmpdir(), 'bv2-multi-auth-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const auth = await useMultiFileAuthState(root);
    auth.state.creds.me = { id: '999@s.whatsapp.net' };
    auth.saveCreds();
    auth._destroy();
    const written = JSON.parse(await readFile(join(root, 'creds.json'), 'utf8'));
    assert.equal(written.me.id, '999@s.whatsapp.net');
    assert.equal(typeof auth.state.keys.listIds, 'function');
    assert.equal(typeof auth.state.keys.clear, 'function');
    const baseline = countAuthFileLocks();
    await auth.state.keys.set({ session: { 'test.0': Buffer.from('x') } });
    await auth.state.keys.get('session', ['test.0']);
    assert.equal(countAuthFileLocks(), baseline, 'idle file locks are released');
});