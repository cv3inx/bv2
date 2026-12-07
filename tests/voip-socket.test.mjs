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

test('the VoIP layer keeps the socket object and a live user', () => {
    // lower layers spread the socket, so `user` arrives as a frozen value
    const creds = {};
    const base = { ev: new EventEmitter(), authState: { creds }, user: undefined };
    const sock = makeVoipSocket(base);
    assert.equal(sock, base);
    creds.me = { id: '1@s.whatsapp.net' };
    assert.equal(sock.user, creds.me);
});

test('offer nack 412 re-offers a group call once with fresh metadata', async () => {
    const { VoipClient } = await import('../lib/Voip/index.js');
    const client = new VoipClient({ socket: { ev: new EventEmitter() } });
    const calls = [];
    const old = Object.assign(new EventEmitter(), { callId: 'A', groupJid: '1@g.us', _groupCallOpts: { metadata: { stale: true } } });
    client._activeCall = old;
    client.callGroup = async (jid, opts) => {
        calls.push([jid, opts]);
        client._activeCall = Object.assign(new EventEmitter(), { callId: 'A2', groupJid: jid, _groupCallOpts: opts });
        return client._activeCall;
    };
    const replaced = new Promise(resolve => old.once('replaced', resolve));
    client._handleOfferNack({ code: 412, callId: 'A' });
    assert.equal(await replaced, client._activeCall);
    client._handleOfferNack({ code: 412, callId: 'A' });
    client._handleOfferNack({ code: 403, callId: 'A' });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['1@g.us', { metadata: { stale: true }, _membershipRetry: true }]);

    const current = Object.assign(new EventEmitter(), { callId: 'B', groupJid: '2@g.us', _groupCallOpts: {} });
    client._activeCall = current;
    calls.length = 0;
    client._handleOfferNack({ code: 412, callId: 'A' });
    assert.equal(calls.length, 0, 'a stale nack must not replace the current call');
    assert.equal(client._activeCall, current);
});
