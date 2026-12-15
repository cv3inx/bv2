import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decodeMessageNode } from '../lib/Utils/decode-wa-message.js';
import { makeInMemoryStore } from '../lib/Store/make-in-memory-store.js';
import { ExtracViewOnceMessageTYPE } from '../lib/Utils/extract-view-once.js';
import { WorkerPool } from '../lib/Utils/worker-pool.js';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

test('outgoing PN messages to different recipients do not share the sender LID bucket', () => {
    const store = makeInMemoryStore({ logger });
    const ev = new EventEmitter();
    store.bind(ev);
    for (const [id, recipient, recipientAlt] of [
        ['a', 'alice@s.whatsapp.net', 'alice-lid@lid'],
        ['b', 'bob@s.whatsapp.net', 'bob-lid@lid']
    ]) {
        const { fullMessage } = decodeMessageNode({
            tag: 'message',
            attrs: {
                id,
                from: 'me:2@s.whatsapp.net',
                recipient,
                participant_lid: 'me-lid@lid',
                recipient_lid: recipientAlt,
                t: '1'
            }
        }, 'me@s.whatsapp.net', 'me-lid@lid');
        assert.equal(fullMessage.key.remoteJid, recipient);
        assert.equal(fullMessage.key.remoteJidAlt, recipientAlt, 'the chat alt belongs to the peer, not our sender');
        ev.emit('messages.upsert', { type: 'notify', messages: [fullMessage] });
    }
    assert.equal(store.messages['alice-lid@lid'].array[0].key.id, 'a');
    assert.equal(store.messages['bob-lid@lid'].array[0].key.id, 'b');
    assert.equal(store.messages['me-lid@lid'], undefined, 'sender LID is not a shared outgoing bucket');
});

const incoming = (chat, id, image) => ({
    key: { id, remoteJid: chat, fromMe: false },
    message: { viewOnceMessageV2: { message: { imageMessage: image } } },
    sender: 'sender@s.whatsapp.net'
});

test('an identical thumbnail in another chat cannot select the original full view-once media', async () => {
    const downloads = [];
    const extractor = new ExtracViewOnceMessageTYPE({
        download: async node => {
            downloads.push(node.directPath);
            return (async function* () { yield Buffer.from('full-secret'); })();
        }
    });
    const thumbnail = Buffer.from('shared-thumbnail');
    extractor.capture(incoming('alice@s.whatsapp.net', 'ALICE', {
        mediaKey: Buffer.alloc(32, 1), directPath: '/alice-secret', jpegThumbnail: thumbnail, viewOnce: true
    }));
    const result = await extractor.extract({
        key: { id: 'BOB', remoteJid: 'bob@s.whatsapp.net', isViewOnce: true },
        message: { viewOnceMessageV2: { message: { imageMessage: { jpegThumbnail: thumbnail, viewOnce: true } } } }
    });
    assert.equal(result.thumbnail, true, 'only the quoted preview may be used when its full media is unknown');
    assert.equal(result.buffer, thumbnail);
    assert.equal(result.chat, 'bob@s.whatsapp.net');
    assert.deepEqual(downloads, [], 'another chat\'s encrypted full media must never be downloaded');
});

test('a clean worker exit rejects the active job and continues with a replacement', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bv2-worker-clean-exit-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fixture = join(dir, 'worker.mjs');
    await writeFile(fixture, `import { parentPort } from 'node:worker_threads';
parentPort.on('message', ({ id, task }) => {
    if (task === 'clean-exit') process.exit(0);
    parentPort.postMessage({ id, result: task });
});`);
    const pool = new WorkerPool(fixture, 1);
    try {
        await assert.rejects(pool.run('clean-exit'), /exited/);
        assert.equal(await pool.run('healthy'), 'healthy');
    }
    finally {
        await pool.destroy();
    }
});

test('stale raw socket events are ignored after a replacement connects', async () => {
    const { WebSocketClient } = await import('../lib/Socket/Client/websocket.js');
    const { default: WebSocket } = await import('ws');
    const client = new WebSocketClient(new URL('wss://example.invalid'), { logger });
    const old = new EventEmitter();
    old.readyState = WebSocket.OPEN;
    old.close = () => {};
    old.setMaxListeners = () => {};
    client.connect();
    old.readyState = WebSocket.CLOSING;
    await client.close(0);
    const replacement = new EventEmitter();
    replacement.readyState = WebSocket.OPEN;
    replacement.setMaxListeners = () => {};
    client.socket = replacement;
    client.attachForwarding(replacement);
    const received = [];
    for (const event of ['close', 'error', 'message']) client.on(event, value => received.push([event, value]));
    // ws itself has an error listener; an EventEmitter without one would throw before assertions.
    old.on('error', () => {});
    old.emit('close', 1000);
    old.emit('error', new Error('old'));
    old.emit('message', Buffer.from('old'));
    assert.deepEqual(received, [], 'events from the abandoned socket never reach the new connection');
    replacement.emit('message', Buffer.from('new'));
    assert.equal(received.length, 1);
    assert.equal(received[0][1].toString(), 'new');
    replacement.readyState = WebSocket.CLOSED;
    await client.close();
});
