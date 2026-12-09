import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {
    buildNewsletterStatusNode,
    buildNewsletterStatusReactionNode,
    buildNewsletterStatusRevokeNode,
    parseNewsletterStatusAck,
    toNewsletterServerId
} from '../lib/Utils/newsletter-status.js';

test('newsletter status factories are exposed on the socket', () => {
    const source = readFileSync(new URL('../lib/Socket/index.js', import.meta.url), 'utf8')
        .replace(/^import .*\r?\n/gm, '')
        .replace('export default makeWASocket;', '');
    const base = {
        authState: { creds: { me: { id: '100:1@s.whatsapp.net' } } },
        waUploadToServer: async () => ({}),
        query: async () => ({})
    };
    const marker = name => (...args) => ({ name, args });
    const context = vm.createContext({
        console,
        DEFAULT_CONNECTION_CONFIG: {},
        makeCommunitiesSocket: () => base,
        makeInteropSocket: sock => sock,
        makePrivacySocket: sock => sock,
        makeRegistrationSocket: sock => sock,
        makeManagedAccountSocket: sock => sock,
        makeGraphQLSocket: sock => sock,
        makeVoipSocket: sock => sock,
        makeNewsletterStatusSender: () => marker('sendNewsletterStatus'),
        makeNewsletterStatusReactionSender: () => marker('sendNewsletterStatusReaction'),
        makeNewsletterStatusRevokeSender: () => marker('revokeNewsletterStatus'),
        makeNewsletterStatusFetcher: () => marker('getNewsletterStatuses'),
        makeNewsletterStatusUpdatesFetcher: () => marker('getNewsletterStatusUpdates')
    });
    vm.runInContext(`${source}\nglobalThis.make = makeWASocket;`, context);
    const sock = context.make({});
    assert.equal(sock.sendNewsletterStatus().name, 'sendNewsletterStatus');
    assert.equal(sock.sendNewsletterStatusReaction().name, 'sendNewsletterStatusReaction');
    assert.equal(sock.revokeNewsletterStatus().name, 'revokeNewsletterStatus');
    assert.equal(sock.getNewsletterStatuses().name, 'getNewsletterStatuses');
    assert.equal(sock.getNewsletterStatusUpdates().name, 'getNewsletterStatusUpdates');
});

test('newsletter status nodes and ack parsing keep the channel protocol shape', () => {
    const jid = '123@newsletter';
    const status = buildNewsletterStatusNode({ jid, message: { conversation: 'hello channel' }, messageId: 'STATUS1' });
    assert.equal(status.tag, 'status');
    assert.deepEqual(status.attrs, { to: jid, id: 'STATUS1', type: 'text' });
    assert.equal(status.content[0].tag, 'plaintext');

    const reaction = buildNewsletterStatusReactionNode({ jid, messageId: 'R1', parentServerId: 99, reaction: '👍' });
    assert.equal(reaction.attrs.server_id, '99');
    assert.equal(reaction.attrs.type, 'reaction');
    assert.equal(reaction.content[0].attrs.code, '👍');

    const revoke = buildNewsletterStatusRevokeNode({ jid, statusId: 'STATUS1' });
    assert.equal(revoke.attrs.edit, '8');

    const ack = parseNewsletterStatusAck({
        tag: 'ack',
        attrs: { class: 'status', from: jid, id: 'STATUS1', server_id: '1234', t: '10' }
    }, { jid, messageId: 'STATUS1' });
    assert.equal(ack.serverId, 1234);
    assert.equal(ack.t, 10);
    assert.throws(() => toNewsletterServerId(98), /server accepts 99/);
});