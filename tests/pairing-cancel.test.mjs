import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const functionBody = source => {
    const start = source.indexOf('    const cancelPairingCode = () => {');
    const end = source.indexOf('    const requestPairingCode = async', start);
    return source.slice(start, end);
};

test('cancelling pairing clears provisional identity for a later registration', async () => {
    const source = await readFile(new URL('../lib/Socket/socket.js', import.meta.url), 'utf8');
    const creds = {
        registered: false,
        me: { id: 'provisional@s.whatsapp.net', name: '~' },
        pairingCode: 'ABCDEFGH'
    };
    const updates = [];
    const context = vm.createContext({
        authState: { creds },
        pairingGeneration: 0,
        pairingInProgress: false,
        pendingPairingReject: undefined,
        pendingPairingResolve: undefined,
        pairingCodeMode: true,
        Boom: class extends Error { constructor(message, options) { super(message); this.output = options; } },
        ev: { emit: (name, value) => updates.push([name, value]) }
    });
    vm.runInContext(`${functionBody(source)}\nglobalThis.cancel = cancelPairingCode;`, context);
    context.cancel();
    assert.equal(creds.me, undefined);
    assert.equal(creds.pairingCode, undefined);
    assert.ok(updates.length);
    assert.equal(context.pairingGeneration, 1);
});
