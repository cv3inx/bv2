import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { makeVoipSocket } from '../lib/Socket/voip.js';

test('sock.call* loads the VoIP client lazily and retries after a failed start', async () => {
    const sock = makeVoipSocket({ ev: new EventEmitter(), sendMessage: () => 'kept' });
    assert.equal(sock.sendMessage(), 'kept');
    // no websocket yet, so connect() fails; the failure must not stick
    await assert.rejects(() => sock.callGroup('1@g.us'), /no websocket yet/);
    await assert.rejects(() => sock.callUser('628123:4@s.whatsapp.net'), /no websocket yet/);
});

test('call controls need an active call', () => {
    const sock = makeVoipSocket({ ev: new EventEmitter() });
    assert.equal(sock.getActiveCall(), null);
    assert.equal(sock.endCall(), undefined);
    assert.throws(() => sock.callPlay('./song.mp3'), error => error.output?.statusCode === 404);
    for (const name of ['callEnqueue', 'callSkip', 'callNowPlaying', 'callPlayVideo', 'callMute', 'callStartScreenShare']) {
        assert.equal(typeof sock[name], 'function', name);
    }
});

test('the VoIP layer keeps the socket object and its getters', () => {
    let me;
    const base = { ev: new EventEmitter(), get user() { return me; } };
    const sock = makeVoipSocket(base);
    assert.equal(sock, base);
    me = { id: '1@s.whatsapp.net' };
    assert.equal(sock.user, me);
});
