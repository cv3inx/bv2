import assert from 'node:assert/strict';
import test from 'node:test';
import { proto } from '../WAProto/index.js';
import {
    buildGroupHistoryReportingNode,
    decodeGroupHistory,
    encodeGroupHistory,
    generateGroupHistoryReportingTokens,
    isExpiredDisappearingMessage,
    isGroupHistoryReceiver,
    isGroupHistoryShareableMessage,
    processGroupHistoryBundle,
    selectGroupHistoryMessages,
    validateMessageHistoryBundle
} from '../lib/Utils/group-history.js';
import { readFields } from '../lib/Utils/proto-wire.js';

const GROUP = '123@g.us';
const SENDER = '456:1@lid';
const ME = '999:1@s.whatsapp.net';
const ME_LID = '888:1@lid';

const message = (id, messageTimestamp, fields = {}) => proto.WebMessageInfo.create({
    key: { remoteJid: GROUP, fromMe: false, id, participant: SENDER },
    message: { conversation: `message ${id}` },
    messageTimestamp,
    status: proto.WebMessageInfo.Status.READ,
    ...fields
});

test('group history round-trips messages and poll add-option field 121 once', () => {
    const pollAddOption = {
        pollCreationMessageKey: { remoteJid: GROUP, fromMe: false, id: 'poll', participant: SENDER },
        addOption: { optionName: 'new option', optionHash: 'hash', optionDatetime: 1700000000 },
        metadata: { pollNameHash: Buffer.from('poll hash'), lastEditStanzaId: 'edit-1' }
    };
    const msg = message('m1', 1700000000);
    const history = {
        messages: [msg, { ...message('m2', 1700000001), pollAddOption }],
        outOfWindowPinnedMessages: [message('pin', 1690000000)],
        commentMessages: [message('comment', 1700000002)],
        themeMessage: message('theme', 1700000003)
    };
    const decoded = decodeGroupHistory(encodeGroupHistory(history));
    assert.deepEqual(decoded.messages.map(m => m.key.id), ['m1', 'm2']);
    assert.equal(decoded.messages[1].pollAddOption.addOption.optionName, 'new option');
    assert.equal(decoded.messages[1].message.pollAddOptionMessage, null);
    assert.equal(decoded.outOfWindowPinnedMessages[0].key.id, 'pin');
    assert.equal(decoded.commentMessages[0].key.id, 'comment');
    assert.equal(decoded.themeMessage.key.id, 'theme');

    // field 121 must not be written twice when the native proto already has it
    const encoded = encodeGroupHistory({ messages: [{
        ...message('m3', 1700000000),
        message: { pollAddOptionMessage: pollAddOption },
        pollAddOption
    }] });
    for (const { field, value } of readFields(encoded)) {
        if (field !== 1)
            continue;
        let count = 0;
        for (const inner of readFields(value)) {
            if (inner.field === 2 && inner.value instanceof Uint8Array) {
                for (const messageField of readFields(inner.value)) {
                    if (messageField.field === 121)
                        count++;
                }
            }
        }
        assert.equal(count, 1);
    }
});

test('selection skips status, view-once, old and failed messages and keeps newest first', () => {
    const now = 1700000000;
    const old = message('old', now - 31 * 24 * 3600);
    const fresh = message('fresh', now - 10);
    const newer = message('newer', now - 5);
    const status = message('status', now, { isGroupStatus: true });
    const viewOnce = message('view-once', now, {
        message: { viewOnceMessage: { message: { imageMessage: {} } } }
    });
    const failed = message('failed', now, { status: proto.WebMessageInfo.Status.ERROR });
    const selected = selectGroupHistoryMessages(GROUP, [old, fresh, status, viewOnce, failed, newer], { now });
    assert.deepEqual(selected.map(m => m.key.id), ['newer', 'fresh']);
    assert.equal(isGroupHistoryShareableMessage({ message: { conversation: 'ok' } }), true);
    assert.equal(isGroupHistoryShareableMessage({ message: { reactionMessage: {} } }), false);
});

test('processing rewrites keys, drops expired messages and marks imported history', () => {
    const now = 1700000000;
    const history = {
        messages: [
            message('mine', now - 10, {
                key: { remoteJid: GROUP, fromMe: false, id: 'mine', participant: ME_LID }
            }),
            message('sender', now - 20, {
                key: { remoteJid: GROUP, fromMe: true, id: 'sender' }
            }),
            message('expired', now - 100, {
                ephemeralDuration: 10,
                ephemeralStartTimestamp: now - 100
            }),
            message('too-old', now - 91 * 24 * 3600)
        ]
    };
    const bundle = {
        key: { remoteJid: GROUP, fromMe: false, id: 'bundle', participant: SENDER },
        participant: SENDER
    };
    const result = processGroupHistoryBundle(bundle, history, { meId: ME, meLid: ME_LID, now });
    assert.deepEqual(result.map(m => m.key.id), ['mine', 'sender']);
    const mine = result.find(m => m.key.id === 'mine');
    assert.equal(mine.key.fromMe, true);
    assert.equal(mine.participant, ME_LID);
    const sender = result.find(m => m.key.id === 'sender');
    assert.equal(sender.key.fromMe, false);
    assert.equal(sender.key.participant, SENDER);
    assert.equal(sender.status, proto.WebMessageInfo.Status.READ);
    assert.deepEqual(sender.groupHistoryIndividualMessageInfo.bundleMessageKey, {
        remoteJid: GROUP,
        fromMe: false,
        id: 'bundle',
        participant: SENDER
    });
    assert.equal(isExpiredDisappearingMessage({ message: {}, messageTimestamp: now - 10, ephemeralDuration: 5 }, now), true);
});

test('reporting tokens and receiver checks follow bundle metadata', () => {
    const encoded = encodeGroupHistory({ messages: [message('m1', 1700000000)] });
    const tokens = generateGroupHistoryReportingTokens(encoded, Buffer.alloc(32, 7), ME_LID, GROUP);
    assert.equal(tokens[0].stanzaId, 'm1');
    assert.equal(tokens[0].reportingToken.length, 16);
    assert.equal(tokens[0].version, 2);
    const node = buildGroupHistoryReportingNode(tokens);
    assert.equal(node.tag, 'reporting');
    assert.equal(node.content[0].tag, 'message');
    assert.equal(node.content[0].attrs.id, 'm1');
    assert.equal(node.content[0].content[0].attrs.v, '2');

    const metadata = { historyReceivers: [ME_LID], oldestMessageTimestampInWindow: 1, messageCount: 1 };
    assert.equal(isGroupHistoryReceiver(metadata, [ME, ME_LID]), true);
    assert.equal(isGroupHistoryReceiver(metadata, [ME]), false);
    assert.doesNotThrow(() => validateMessageHistoryBundle({
        mimetype: 'application/protobuf',
        fileSha256: Buffer.alloc(32),
        mediaKey: Buffer.alloc(32),
        fileEncSha256: Buffer.alloc(32),
        messageHistoryMetadata: metadata
    }));
    assert.throws(() => validateMessageHistoryBundle({
        mimetype: 'application/protobuf',
        fileSha256: Buffer.alloc(32),
        mediaKey: Buffer.alloc(32),
        fileEncSha256: Buffer.alloc(32),
        messageHistoryMetadata: { ...metadata, messageCount: 0 }
    }), /messageCount must be positive/);
});