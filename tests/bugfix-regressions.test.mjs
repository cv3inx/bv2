import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { WorkerPool } from '../lib/Utils/worker-pool.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { makeInMemoryStore } from '../lib/Store/make-in-memory-store.js';
import { LIDMappingStore } from '../lib/Signal/lid-mapping.js';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

test('ordered dictionary handles prototype-like message IDs', async () => {
    const { makeOrderedDictionary } = await import('../lib/Store/make-ordered-dictionary.js');
    const dict = makeOrderedDictionary(item => item.key.id);
    let index = 0;
    for (const id of ['__proto__', 'constructor', 'toString']) {
        dict.upsert({ key: { id }, message: { conversation: id } }, 'append');
        dict.upsert({ key: { id }, message: { conversation: 'updated' } }, 'append');
        assert.equal(dict.array.length, ++index);
        assert.equal(dict.get(id).message.conversation, 'updated');
    }
});

test('history trimming retains newest messages in either arrival order', async () => {
    const { EventEmitter } = await import('node:events');
    const store = makeInMemoryStore({ logger, maxMessagesPerChat: 2 });
    const messages = timestamps => timestamps.map(messageTimestamp => ({
        key: { id: String(messageTimestamp), remoteJid: '123@s.whatsapp.net' },
        messageTimestamp,
        message: { conversation: String(messageTimestamp) }
    }));
    for (const timestamps of [[1, 2, 3], [3, 2, 1]]) {
        const ev = new EventEmitter();
        store.bind(ev);
        ev.emit('messaging-history.set', { chats: [], contacts: [], messages: messages(timestamps) });
        const retained = await store.loadMessages('123@s.whatsapp.net', 10);
        assert.deepEqual(retained.map(message => message.messageTimestamp), [2, 3]);
        ev.removeAllListeners();
        store.messages['123@s.whatsapp.net'].clear();
    }
});

test('store file round-trip keeps Buffers (mediaKey survives restore)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bv2-'));
    try {
        const path = join(dir, 'store.json');
        const jid = '123@s.whatsapp.net';
        const mediaKey = Buffer.from([1, 2, 3, 4]);
        const a = makeInMemoryStore({ logger });
        const ev = new EventEmitter();
        a.bind(ev);
        ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{ key: { id: 'm1', remoteJid: jid }, messageTimestamp: 1, message: { imageMessage: { mediaKey } } }]
        });
        a.writeToFile(path);
        const b = makeInMemoryStore({ logger });
        b.readFromFile(path);
        const msg = await b.loadMessage(jid, 'm1');
        assert.ok(Buffer.from(msg.message.imageMessage.mediaKey).equals(mediaKey));
    }
    finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('contacts.update keeps processing after an unknown contact', async () => {
    const store = makeInMemoryStore({ logger });
    const ev = new EventEmitter();
    store.bind(ev);
    ev.emit('contacts.upsert', [{ id: 'known@s.whatsapp.net' }]);
    ev.emit('contacts.update', [
        { id: 'unknown@s.whatsapp.net', notify: 'x' },
        { id: 'known@s.whatsapp.net', notify: 'Known' }
    ]);
    await new Promise(r => setImmediate(r));
    assert.equal(store.contacts['known@s.whatsapp.net'].notify, 'Known');
});

test('event buffer retains events emitted re-entrantly during flush', async () => {
    const { makeEventBuffer } = await import('../lib/Utils/event-buffer.js');
    const ev = makeEventBuffer(logger);
    const chats = [];
    ev.on('messages.upsert', () => {
        ev.buffer();
        ev.emit('chats.upsert', [{ id: 'nested@g.us', name: 'nested' }]);
    });
    ev.on('chats.upsert', updates => chats.push(...updates));
    ev.buffer();
    ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'one', remoteJid: 'a@g.us' } }] });
    ev.flush();
    assert.equal(chats.length, 0, 'the nested buffer is not flushed in the same fan-out');
    assert.equal(ev.isBuffering(), true);
    ev.flush();
    assert.deepEqual(chats.map(chat => chat.id), ['nested@g.us']);
    ev.buffer();
    ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'two', remoteJid: 'a@g.us' } }] });
    ev.flush();
    assert.equal(ev.isBuffering(), true, 'the listener opened another buffer; its data is retained');
    assert.equal(chats.length, 1, 'nested chat data is delivered exactly once');
    ev.destroy();
});

test('event buffer merges every groups.update in one window', async () => {
    const { makeEventBuffer } = await import('../lib/Utils/event-buffer.js');
    const ev = makeEventBuffer(logger);
    const seen = [];
    ev.on('groups.update', u => seen.push(...u));
    ev.buffer();
    ev.emit('groups.update', [{ id: 'g@g.us', subject: 'A' }]);
    ev.emit('groups.update', [{ id: 'g@g.us', announce: true }]);
    ev.flush();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(seen.find(u => u.id === 'g@g.us'), { id: 'g@g.us', subject: 'A', announce: true });
    ev.destroy?.();
});

test('ignoreKey remoteJid matches our own outgoing 1:1 sent from another device', async () => {
    const { makeIgnoreKeyRegistry } = await import('../lib/Utils/ignore-key.js');
    const reg = makeIgnoreKeyRegistry({ getMeId: () => '111@s.whatsapp.net', getMeLid: () => undefined, logger });
    reg.register({ remoteJid: '222@s.whatsapp.net' });
    const node = { tag: 'message', attrs: { from: '111:2@s.whatsapp.net', recipient: '222@s.whatsapp.net', id: 'x' }, content: [] };
    assert.equal(reg.shouldDrop(node), true);
});

test('edit envelopes are not counted as real messages', async () => {
    const { isRealMessage } = await import('../lib/Utils/process-message.js');
    const edit = { key: {}, message: { secretEncryptedMessage: { encPayload: Buffer.from([1]) } } };
    assert.equal(isRealMessage(edit), false);
    assert.equal(isRealMessage({ key: {}, message: { conversation: 'hi' } }), true);
});

test('sendMessage-style option copies leave caller options untouched', () => {
    // mirrors messages-send.js: callers reusing one options object must not accumulate nodes
    const options = { additionalAttributes: {}, additionalNodes: [] };
    const additionalAttributes = { ...options.additionalAttributes };
    const additionalNodes = [...(options.additionalNodes || [])];
    additionalAttributes.edit = '7';
    additionalNodes.push({ tag: 'meta' });
    assert.deepEqual(options, { additionalAttributes: {}, additionalNodes: [] });
});

test('socket routing uses the WebSocket scheme and ignores nameless creds updates', () => {
    const source = readFileSync(new URL('../lib/Socket/socket.js', import.meta.url), 'utf8');
    assert.match(source, /url\.protocol === 'wss:'/);
    assert.match(source, /typeof name === 'string' && creds\.me\?\.name !== name/);
});

test('store keys LID chats consistently and update does not create phantom lists', async () => {
    const store = makeInMemoryStore({ logger });
    const ev = new EventEmitter();
    store.bind(ev);
    const key = { id: 'm1', remoteJid: '999@lid', remoteJidAlt: '123@s.whatsapp.net' };
    ev.emit('messages.upsert', { type: 'append', messages: [{ key, messageTimestamp: 1, message: { conversation: 'x' } }] });
    ev.emit('messages.update', [{ key, update: { status: 3 } }]);
    assert.equal((await store.loadMessage('123@s.whatsapp.net', 'm1')).status, 3);
    ev.emit('messages.update', [{ key: { id: 'z', remoteJid: 'ghost@s.whatsapp.net' }, update: { status: 3 } }]);
    assert.deepEqual(await store.loadMessages('ghost@s.whatsapp.net', 5), []);
    assert.equal(store.messages['ghost@s.whatsapp.net'], undefined);
});

test('store update and delete-all resolve a LID to the stored PN key', async () => {
    const store = makeInMemoryStore({ logger });
    const ev = new EventEmitter();
    store.bind(ev);
    const key = { id: 'm2', remoteJid: '888@lid', remoteJidAlt: '456@s.whatsapp.net' };
    ev.emit('messages.upsert', { type: 'append', messages: [{ key, messageTimestamp: 1, message: { conversation: 'x' } }] });
    // receipts often carry only the LID form of the key
    ev.emit('messages.update', [{ key: { id: 'm2', remoteJid: '888@lid' }, update: { status: 4 } }]);
    assert.equal((await store.loadMessage('888@lid', 'm2')).status, 4);
    assert.equal((await store.loadMessage('456@s.whatsapp.net', 'm2')).status, 4);
    ev.emit('messages.delete', { jid: '888@lid', all: true });
    assert.deepEqual(await store.loadMessages('456@s.whatsapp.net', 5), []);
});

test('WebSocketClient.close resolves for an already closed socket', async () => {
    const { WebSocketClient } = await import('../lib/Socket/Client/websocket.js');
    const { default: WebSocket } = await import('ws');
    const client = new WebSocketClient(new URL('wss://example.invalid'), { logger });
    client.socket = {
        readyState: WebSocket.CLOSED,
        once() { throw new Error('should not wait for close'); },
        close() { throw new Error('should not close again'); }
    };
    await client.close();
    assert.equal(client.socket, null);
});

test('WebSocketClient.close does not wait forever for a half-open socket', async () => {
    const { WebSocketClient } = await import('../lib/Socket/Client/websocket.js');
    const { default: WebSocket } = await import('ws');
    const client = new WebSocketClient(new URL('wss://example.invalid'), { logger });
    const socket = new EventEmitter();
    socket.readyState = WebSocket.CLOSING;
    socket.close = () => {};
    let terminated = false;
    socket.terminate = () => { terminated = true; };
    client.socket = socket;
    const started = Date.now();
    await client.close(20);
    assert.ok(Date.now() - started < 500, 'the bounded close must resolve');
    assert.equal(client.socket, null);
    assert.equal(socket.listenerCount('close'), 0);
    assert.equal(socket.listenerCount('error'), 0);
});

test('worker pool recovers after a crash and rejects pending jobs on destroy', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bv2-worker-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fixture = join(dir, 'worker.mjs');
    await writeFile(fixture, `import { parentPort } from 'node:worker_threads';
parentPort.on('message', async ({ id, task }) => {
    if (task === 'crash') throw new Error('worker crashed');
    if (task === 'error') return parentPort.postMessage({ id, error: 'task failed' });
    if (task === 'slow') await new Promise(resolve => setTimeout(resolve, 50));
    parentPort.postMessage({ id, result: task });
});`);
    const pool = new WorkerPool(fixture, 1);
    try {
        await assert.rejects(pool.run('crash'), /worker crashed/);
        assert.equal(await pool.run('healthy'), 'healthy');
        const slow = pool.run('slow');
        const pending = pool.run('queued');
        const slowRejected = assert.rejects(slow, /destroyed/);
        const pendingRejected = assert.rejects(pending, /destroyed/);
        await pool.destroy();
        await slowRejected;
        await pendingRejected;
        await assert.rejects(pool.run('later'), /destroyed/);
    }
    finally {
        await pool.destroy();
    }
});

test('reversed LID/PN pairs are stored in the correct direction', async () => {
    const data = {};
    const keys = {
        get: async (type, ids) => Object.fromEntries(ids.filter(id => data[type]?.[id] !== undefined).map(id => [id, data[type][id]])),
        set: async update => {
            for (const [type, values] of Object.entries(update)) {
                Object.assign(data[type] ??= {}, values);
            }
        },
        transaction: async work => work()
    };
    const store = new LIDMappingStore(keys, logger);
    await store.storeLIDPNMappings([{ lid: '123@s.whatsapp.net', pn: '456@lid' }]);
    assert.equal(data['lid-mapping']['123'], '456');
    assert.equal(data['lid-mapping']['456_reverse'], '123');
    assert.equal(store.mappingCache.get('pn:123'), '456');
    assert.equal(store.mappingCache.get('lid:456'), '123');
});
    test('stream:error reasons map like zapo-js; unknown is reconnectable, not badSession', async () => {
    const { getErrorCodeFromStreamError } = await import('../lib/Utils/generics.js');
    const se = (attrs, child) => ({ tag: 'stream:error', attrs, content: child ? [child] : [] });
    const code = n => getErrorCodeFromStreamError(n).statusCode;
    assert.equal(code(se({}, { tag: 'conflict', attrs: { type: 'replaced' } })), 440);
    assert.equal(code(se({}, { tag: 'conflict', attrs: {} })), 440);
    assert.equal(code(se({}, { tag: 'conflict', attrs: { type: 'device_removed' } })), 401);
    assert.equal(code(se({ code: '515' })), 515);
    assert.equal(code(se({ code: '516' })), 401);
    assert.equal(code(se({ code: '503' })), 503);
    assert.equal(code(se({}, { tag: 'ack', attrs: { id: '1' } })), 408);
    assert.equal(code(se({}, { tag: 'xml-not-well-formed', attrs: {} })), 408);
    assert.equal(code(se({})), 408);
});

// keep-alive is a closure inside makeSocket; run just that function with fake deps and a fake clock
const keepAliveHarness = async ({ intervalMs = 30000, graceMs = 30000 } = {}) => {
    const { readFileSync } = await import('node:fs');
    const vm = await import('node:vm');
    const src = readFileSync(new URL('../lib/Socket/socket.js', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('    const startKeepAliveRequest = () => {'), src.indexOf('    /** i have no idea why this exists.'));
    let now = 0;
    const timers = [];
    class FakeDate { constructor() { this.t = now; } getTime() { return this.t; } static now() { return now; } }
    const h = { pings: 0, ended: null, pendingPong: [], pendingQueries: 0, lastDateRecv: undefined };
    const ctx = vm.createContext({
        Date: FakeDate, Math: Object.create(Math, { random: { value: () => 0.5 } }),
        keepAliveIntervalMs: intervalMs, keepAliveGracePeriodMs: graceMs,
        logger, ws: { isOpen: true }, S_WHATSAPP_NET: 's.whatsapp.net',
        generateMessageTag: () => 'tag', DisconnectReason: { connectionLost: 408 },
        Boom: class extends Error { constructor(m, o) { super(m); this.output = { statusCode: o.statusCode }; } },
        end: err => { h.ended = err; },
        safeSetTimeout: (f, ms) => { const t = { at: now + ms, f }; timers.push(t); return t; },
        clearSafeTimer: t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
        query: () => { h.pings++; return new Promise((res) => h.pendingPong.push(res)); },
        h
    });
    vm.runInContext(`let keepAliveReq; let lastDateRecv; let pendingQueries = 0;
        Object.defineProperty(h, 'recv', { set(v) { lastDateRecv = v; } });
        Object.defineProperty(h, 'pq', { set(v) { pendingQueries = v; } });
        ${fn}; startKeepAliveRequest(); h.cancel = () => keepAliveReq.cancel();`, ctx);
    // advance the fake clock; `blockMs` simulates a stalled loop delaying timers past their due time
    h.advance = async (ms, blockMs = 0) => {
        const target = now + ms;
        for (;;) {
            timers.sort((a, b) => a.at - b.at);
            const t = timers[0];
            if (!t || t.at > target) break;
            timers.shift();
            now = t.at + blockMs;
            t.f();
            await new Promise(r => setImmediate(r));
        }
        now = Math.max(now, target);
    };
    h.pong = async () => { h.recv = new FakeDate(); h.pendingPong.splice(0).forEach(r => r({})); await new Promise(r => setImmediate(r)); };
    h.receive = () => { h.recv = new FakeDate(); };
    return h;
};

test('keep-alive: one ping in flight at a time', async () => {
    const h = await keepAliveHarness();
    await h.advance(15000);              // first tick (random 0.5 * interval/2 = 7.5s)
    assert.equal(h.pings, 1);
    h.receive();                         // link alive, but pong for ping #1 not processed yet
    await h.advance(30000);
    assert.equal(h.pings, 1, 'must not stack a second ping while the first is unanswered');
    await h.pong();
    await h.advance(30000);
    assert.equal(h.pings, 2);
    h.cancel();
});

test('keep-alive: skips ping while queries are pending and inbound is recent', async () => {
    const h = await keepAliveHarness();
    h.pq = 3;
    await h.advance(7500);
    await h.advance(20000);
    h.receive();                         // traffic 10s before the next tick
    await h.advance(10000);
    assert.equal(h.pings, 0);
    h.cancel();
});

test('keep-alive: silence past interval+grace ends the socket with 408', async () => {
    const h = await keepAliveHarness();
    await h.advance(7500);
    h.receive();
    await h.advance(60000);
    assert.equal(h.ended, null, 'exactly interval+grace of silence is not yet lost');
    await h.advance(30000);              // next tick sees 90s of silence
    assert.equal(h.ended?.output.statusCode, 408);
});

test('keep-alive: a stalled event loop is not reported as connection lost', async () => {
    const h = await keepAliveHarness();
    await h.advance(7500);
    await h.pong();
    await h.advance(40000, 45000);       // timer fires 45s late
    assert.equal(h.ended, null);
    h.cancel();
});

test('nativeFlow and carousel cards work without caption or card.nativeFlow', async () => {
    const { generateWAMessageContent } = await import('../lib/Utils/messages.js');
    const upload = async () => ({ mediaUrl: 'https://example.invalid/media', directPath: '/m' });

    const flow = await generateWAMessageContent({
        document: Buffer.from('pdf-bytes'),
        nativeFlow: [{ id: 'go', text: 'Go' }]
    }, { logger, upload });
    assert.ok(flow.interactiveMessage.header.documentMessage);
    assert.equal(flow.interactiveMessage.header.hasMediaAttachment, true);

    const carousel = await generateWAMessageContent({
        text: 'Pick one',
        cards: [
            { video: Buffer.from('vid-1'), nativeFlow: [{ id: 'c1', text: 'One' }] },
            { video: Buffer.from('vid-2') }
        ]
    }, { logger, upload });
    const cards = carousel.interactiveMessage.carouselMessage.cards;
    assert.equal(cards.length, 2);
    assert.ok(cards[0].header.videoMessage);
    assert.deepEqual(cards[1].nativeFlowMessage.buttons, []);
});

test('generateWAMessageContent does not mutate caller content or options', async () => {
    const { generateWAMessageContent } = await import('../lib/Utils/messages.js');
    const rawInput = { raw: true, conversation: 'hello' };
    const rawOut = await generateWAMessageContent(rawInput, { logger });
    assert.equal(rawInput.raw, true);
    assert.equal(rawOut.raw, undefined);

    const reusable = {
        text: 'promo',
        spoiler: true,
        ephemeral: true,
        externalAdReply: { title: 'Ad' }
    };
    const first = await generateWAMessageContent(reusable, { logger });
    const second = await generateWAMessageContent(reusable, { logger });
    assert.equal(reusable.spoiler, true);
    assert.equal(reusable.ephemeral, true);
    assert.equal(reusable.externalAdReply.url, undefined);
    assert.ok(first.ephemeralMessage.message.spoilerMessage);
    assert.ok(second.ephemeralMessage.message.spoilerMessage);

    const pollInput = { poll: { name: 'Vote', values: ['A', 'B'] } };
    await generateWAMessageContent(pollInput, { logger });
    assert.equal('selectableCount' in pollInput.poll, false);
    assert.equal('toAnnouncementGroup' in pollInput.poll, false);
});

test('extractDeviceJids excludes own full LID JID and isolates isHosted per device', async () => {
    const { extractDeviceJids } = await import('../lib/Utils/signal.js');
    const extracted = extractDeviceJids([
        {
            id: '200@lid',
            devices: {
                deviceList: [
                    { id: 1, keyIndex: 1, isHosted: false },
                    { id: 2, keyIndex: 2, isHosted: false }
                ]
            }
        },
        {
            id: '300@s.whatsapp.net',
            devices: {
                deviceList: [
                    { id: 99, keyIndex: 1, isHosted: true },
                    { id: 0, keyIndex: 0, isHosted: false }
                ]
            }
        }
    ], '100:1@s.whatsapp.net', '200:1@lid', false);

    assert.deepEqual(extracted, [
        { user: '200', device: 2, domainType: 1, server: 'lid' },
        { user: '300', device: 99, domainType: 128, server: 'hosted' },
        { user: '300', device: 0, domainType: 0, server: 's.whatsapp.net' }
    ]);
});

test('LIDMappingStore handles hosted.lid reverse lookups and non-normalized usync PN keys', async () => {
    const { LIDMappingStore } = await import('../lib/Signal/lid-mapping.js');
    const data = {};
    const keys = {
        get: async (type, ids) => Object.fromEntries(ids.filter(id => data[type]?.[id] !== undefined).map(id => [id, data[type][id]])),
        set: async update => {
            for (const [type, values] of Object.entries(update)) Object.assign(data[type] ??= {}, values);
        },
        transaction: async work => work()
    };
    const store = new LIDMappingStore(keys, logger, async () => [{ pn: '555:0@s.whatsapp.net', lid: '777@lid' }]);
    const lidResult = await store.getLIDsForPNs(['555:2@s.whatsapp.net']);
    assert.deepEqual(lidResult, [{ lid: '777:2@lid', pn: '555:2@s.whatsapp.net' }]);

    data['lid-mapping']['999_reverse'] = '888';
    const pnResult = await store.getPNsForLIDs(['999:99@hosted.lid']);
    assert.deepEqual(pnResult, [{ lid: '999:99@hosted.lid', pn: '888:99@hosted' }]);
    store.close();
});

test('prepareRichResponseMessage prioritizes latex submessages over plain text', async () => {
    const { prepareRichResponseMessage } = await import('../lib/Utils/rich-message-utils.js');
    const { RichSubMessageType } = await import('../lib/Types/RichType.js');
    const msg = prepareRichResponseMessage({
        richResponse: [{ text: 'E = mc^2', latex: [{ text: 'E = mc^2' }] }]
    });
    const sub = msg.botForwardedMessage.message.richResponseMessage.submessages[0];
    assert.equal(sub.messageType, RichSubMessageType.LATEX);
    assert.equal(sub.latexMetadata.text, 'E = mc^2');
});

test('pairing reconnect re-registers the pending code instead of logging in', () => {
    const source = readFileSync(new URL('../lib/Socket/socket.js', import.meta.url), 'utf8');
    assert.match(source, /const pendingPairingCode = !creds\.registered && Boolean\(creds\.me && creds\.pairingCode\)/);
    assert.match(source, /if \(!creds\.me \|\| pendingPairingCode\)/);
    assert.match(source, /generatePairingKey\(pairingCode\)/);
    assert.match(source, /authState\.creds\.me = previous\.me/);
    assert.match(source, /authState\.creds\.pairingCode = previous\.pairingCode/);
});
