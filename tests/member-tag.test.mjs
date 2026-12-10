import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { proto } from '../WAProto/index.js';
import processMessage from '../lib/Utils/process-message.js';

const noop = async () => {};

test('member-tag removal emits an empty label update', async () => {
    const ev = new EventEmitter();
    const updates = [];
    ev.on('group.member-tag.update', update => updates.push(update));
    await processMessage({
        key: {
            remoteJid: '123@g.us',
            fromMe: false,
            id: 'label-1',
            participant: '456:1@lid',
            participantAlt: '456@s.whatsapp.net'
        },
        message: {
            protocolMessage: {
                type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
                memberLabel: {}
            }
        },
        messageTimestamp: 1700
    }, {
        shouldProcessHistoryMsg: false,
        placeholderResendCache: { get: noop, set: noop, del: noop },
        ev,
        creds: { me: { id: '999:1@s.whatsapp.net', lid: '888:1@lid' }, accountSettings: {} },
        signalRepository: { lidMapping: { getLIDForPN: noop, getPNForLID: noop, storeLIDPNMappings: noop } },
        keyStore: { get: async () => ({}), set: noop },
        logger: { warn() {}, debug() {}, info() {} },
        options: {},
        getMessage: async () => undefined
    });
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0], {
        groupId: '123@g.us',
        label: '',
        showAdminBadge: null,
        participant: '456:1@lid',
        participantAlt: '456@s.whatsapp.net',
        messageTimestamp: 1700
    });
});