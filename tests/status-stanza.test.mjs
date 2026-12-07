import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import NodeCache from '@cacheable/node-cache';
import { Boom } from '@hapi/boom';
import Long from 'long';
import { proto } from '../WAProto/index.js';
import * as Defaults from '../lib/Defaults/index.js';
import * as Types from '../lib/Types/index.js';
import * as Utils from '../lib/Utils/index.js';
import * as binary from '../lib/WABinary/index.js';
import * as tc from '../lib/Utils/tc-token-utils.js';
import { makeMutex } from '../lib/Utils/make-mutex.js';
import { makeOfflineNodeProcessor } from '../lib/Utils/offline-node-processor.js';
import { buildAckStanza } from '../lib/Utils/stanza-ack.js';
import { extractGroupMetadata } from '../lib/Socket/groups.js';

const source = readFileSync(new URL('../lib/Socket/messages-recv.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace('export const makeMessagesRecvSocket', 'const makeMessagesRecvSocket');
const logger = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(name => [name, () => {}]));

function harness() {
    const ws = new EventEmitter();
    ws.isOpen = true;
    const ev = new EventEmitter();
    let buffers = 0;
    ev.buffer = () => { buffers++; };
    ev.flush = () => {};
    const noop = async () => {};
    const sock = {
        userDevicesCache: { get: async () => undefined, set: noop, del: noop, flushAll: noop, close: noop },
        devicesMutex: makeMutex(),
        ev,
        authState: {
            creds: { me: { id: '100:1@s.whatsapp.net', lid: '200:1@lid' } },
            keys: { get: async () => ({}), set: noop, transaction: async work => work(), flush: noop }
        },
        ws,
        messageMutex: makeMutex(),
        notificationMutex: makeMutex(),
        receiptMutex: makeMutex(),
        signalRepository: {
            lidMapping: {
                getLIDForPN: async () => null,
                getPNForLID: async () => null,
                getLIDsForPNs: async () => [],
                storeLIDPNMappings: noop
            },
            decryptMessage: async () => { throw new Error('decrypt failed'); }
        },
        query: async () => ({ tag: 'iq', attrs: {}, content: [] }),
        upsertMessage: noop,
        resyncAppState: noop,
        onUnexpectedError: noop,
        assertSessions: noop,
        sendNode: noop,
        relayMessage: noop,
        sendReceipt: noop,
        uploadPreKeys: noop,
        sendPeerDataOperationMessage: noop,
        messageRetryManager: null,
        registerSocketEndHandler: () => {},
        issuePrivacyTokens: noop,
        fetchAccountReachoutTimelock: async () => ({}),
        placeholderResendCache: new NodeCache({ useClones: false }),
        fetchPrivacySettings: async () => ({})
    };
    const context = vm.createContext({
        Buffer, console, process, setImmediate, setTimeout, clearTimeout,
        NodeCache, Boom, randomBytes, Long, proto,
        ...Defaults, ...Types, ...Utils, ...binary, ...tc,
        makeMutex, makeOfflineNodeProcessor, buildAckStanza, extractGroupMetadata,
        makeMessagesSocket: () => sock
    });
    vm.runInContext(`${source}\nglobalThis.make = makeMessagesRecvSocket;`, context, { filename: 'messages-recv.js' });
    context.make({ logger, shouldIgnoreJid: () => false, getMessage: async () => undefined, maxMsgRetryCount: 1, retryRequestDelayMs: 1 });
    return {
        buffers: () => buffers,
        on: (event, listener) => ev.on(event, listener),
        emit: async node => {
            ws.emit('CB:status', node);
            await new Promise(resolve => setImmediate(resolve));
        },
        emitNotification: async node => {
            ws.emit('CB:notification', node);
            await new Promise(resolve => setImmediate(resolve));
        }
    };
}

const statusNode = (from, content) => ({ tag: 'status', attrs: { from, id: 'x', t: '1' }, content });

test('encrypted group and broadcast status stanzas go through the message handler', async () => {
    for (const from of ['123@g.us', '123@broadcast']) {
        const socket = harness();
        await socket.emit(statusNode(from, [{ tag: 'enc', attrs: {}, content: Buffer.from('bad') }]));
        assert.equal(socket.buffers(), 1, from);
    }
});

test('other status stanzas stay on the newsletter path', async () => {
    const socket = harness();
    await socket.emit(statusNode('123@s.whatsapp.net', [{ tag: 'enc', attrs: {}, content: Buffer.from('bad') }]));
    await socket.emit(statusNode('newsletter', [{ tag: 'meta', attrs: {}, content: [] }]));
    assert.equal(socket.buffers(), 0);
});

test('account-sync username notifications update contacts and creds', async () => {
    const socket = harness();
    const usernames = [];
    const contacts = [];
    const creds = [];
    socket.on('username.update', update => usernames.push(update));
    socket.on('contacts.update', update => contacts.push(update));
    socket.on('creds.update', update => creds.push(update));
    const payload = {
        xwa2_notify_wa_user: {
            lid_jid: '999@lid',
            username_info: { username: 'elaina', state: 'ACTIVE', pin: '1234' }
        }
    };
    await socket.emitNotification({
        tag: 'notification',
        attrs: { from: binary.S_WHATSAPP_NET, id: 'n1', type: 'mex', t: '1' },
        content: [{
            tag: 'update',
            attrs: { op_name: 'AccountSyncUsernameNotification' },
            content: Buffer.from(JSON.stringify({ data: payload }))
        }]
    });
    assert.equal(usernames.length, 1);
    assert.equal(usernames[0].id, '999@lid');
    assert.equal(usernames[0].username, 'elaina');
    assert.equal(usernames[0].self, true);
    assert.equal(contacts[0][0].id, '999@lid');
    assert.equal(contacts[0][0].username, 'elaina');
    assert.equal(creds[0].me.username, 'elaina');
});

test('username set notifications keep the legacy lid/type fields', async () => {
    const socket = harness();
    const usernames = [];
    socket.on('username.update', update => usernames.push(update));
    await socket.emitNotification({
        tag: 'notification',
        attrs: { from: binary.S_WHATSAPP_NET, id: 'n2', type: 'mex', t: '1' },
        content: [{
            tag: 'update',
            attrs: { op_name: 'UsernameSetNotification' },
            content: Buffer.from(JSON.stringify({
                data: { xwa2_notify_username_on_change: { username: 'baru', lid: '123456@lid' } }
            }))
        }]
    });
    assert.equal(usernames.length, 1);
    assert.equal(usernames[0].operation, 'UsernameSetNotification');
    assert.equal(usernames[0].id, '123456@lid');
    assert.equal(usernames[0].lid, '123456@lid');
    assert.equal(usernames[0].type, 'set');
});
