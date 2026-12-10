import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { proto } from '../WAProto/index.js';
import { buildSpamListNode, readSpamReportResult } from '../lib/Socket/chats.js';
import { buildHdChildMessage, buildMemberLabelMessage } from '../lib/Socket/messages-send.js';
import { toSdImage } from '../lib/Utils/messages-media.js';
import { toNewsletterServerIds, toNewsletterUserSettingInput } from '../lib/Socket/newsletter.js';
import { extractNewsletterMessageMeta, getDecryptionRetryReason } from '../lib/Utils/decode-wa-message.js';
import { RetryReason } from '../lib/Utils/message-retry-manager.js';
import { QueryIds, XWAPaths } from '../lib/Types/Mex.js';

const group = '120363000000000000@g.us';

test('spam report node defaults to the overflow menu flow and normalizes the jid', () => {
    const node = buildSpamListNode('12345:7@s.whatsapp.net', { subject: 'greeting' });
    assert.equal(node.tag, 'spam_list');
    assert.equal(node.attrs.jid, '12345@s.whatsapp.net');
    assert.equal(node.attrs.spam_flow, 'overflow_menu_report');
    assert.equal(node.attrs.subject, 'greeting');
    assert.equal(buildSpamListNode(group).attrs.jid, group);
    assert.throws(() => buildSpamListNode('not-a-jid'), /is not a jid to report/);
    assert.throws(() => buildSpamListNode(group, { flow: '' }), /non-empty string/);
});

test('a rejected spam report surfaces the server reason', () => {
    const sent = buildSpamListNode(group);
    const ok = readSpamReportResult(sent, { tag: 'iq' });
    assert.equal(ok.reported, true);
    assert.equal(ok.jid, group);
    assert.throws(
        () => readSpamReportResult(sent, { tag: 'iq', content: [{ tag: 'error', attrs: { code: '400', text: 'denied' } }] }),
        error => Boolean(error.isBoom) && error.output.statusCode === 400
    );
});

test('member labels are group only, truncated, and empty means delete', () => {
    const label = buildMemberLabelMessage(group, 'x'.repeat(60));
    assert.equal(label.label.length, 30);
    assert.equal(label.content.protocolMessage.type, proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE);
    assert.equal(label.node.attrs.tag_reason, 'user_update');
    assert.equal(buildMemberLabelMessage(group, '').node.attrs.tag_reason, 'user_delete');
    assert.throws(() => buildMemberLabelMessage('123@s.whatsapp.net', 'x'), /must be a group jid/);
    assert.equal(buildMemberLabelMessage(group).node.attrs.tag_reason, 'user_delete');
    assert.equal(buildMemberLabelMessage(group, '😀'.repeat(40)).label, '😀'.repeat(30));
    const badged = buildMemberLabelMessage(group, 'Admin', { showAdminBadge: true });
    assert.equal(badged.showAdminBadge, true);
    assert.equal(badged.content.protocolMessage.memberLabel.showAdminBadge, true);
    const unbadged = buildMemberLabelMessage(group, 'Admin', { showAdminBadge: false });
    assert.equal(unbadged.showAdminBadge, false);
    assert.equal(unbadged.content.protocolMessage.memberLabel.showAdminBadge, false);
    assert.equal(buildMemberLabelMessage(group, 'Admin').content.protocolMessage.memberLabel.showAdminBadge, undefined);
});

test('newsletter meta is read from the stanza child', () => {
    const stanza = {
        tag: 'message',
        attrs: { t: '1' },
        content: [
            {
                tag: 'meta',
                attrs: { msg_edit_t: '1700', original_msg_t: '1600' },
                content: [
                    { tag: 'admin_profile', attrs: { id: '999@newsletter' }, content: [{ tag: 'name', content: 'Channel Admin' }] },
                    { tag: 'paid_partnership' }
                ]
            }
        ]
    };
    const meta = extractNewsletterMessageMeta(stanza);
    assert.equal(meta.adminProfile.name, 'Channel Admin');
    assert.equal(meta.paidPartnership, true);
    assert.equal(meta.editTimestamp, 1700);
    assert.equal(meta.originalTimestamp, 1600);
    assert.equal(extractNewsletterMessageMeta({ tag: 'message', attrs: {}, content: [] }), undefined);
});

test('decryption failures are classified for retry decisions', () => {
    assert.equal(getDecryptionRetryReason(new Error('Bad MAC')), RetryReason.SignalErrorBadMac);
    assert.equal(getDecryptionRetryReason(new Error('No session record')), RetryReason.SignalErrorNoSession);
    assert.equal(getDecryptionRetryReason(new Error('socket hang up')), RetryReason.UnknownError);
});

test('newsletter helper inputs are validated', () => {
    assert.deepEqual(toNewsletterServerIds([99, '1000']), ['99', '1000']);
    assert.throws(() => toNewsletterServerIds([]), /server id is required/);
    assert.deepEqual(toNewsletterUserSettingInput(group.replace('@g.us', '@newsletter'), 'FOLLOWER_NOTIFICATIONS', true), {
        input: { newsletter_id: group.replace('@g.us', '@newsletter'), type: 'MUTE_FOLLOWER_ACTIVITY', value: 'ON' }
    });
    assert.throws(() => toNewsletterUserSettingInput('123@s.whatsapp.net', 'ADMIN_NOTIFICATIONS', false), /is not a newsletter jid/);
});

test('every QueryIds/XWAPaths key used by a socket is defined', () => {
    const mex = { QueryIds, XWAPaths };
    const dir = new URL('../lib/Socket/', import.meta.url);
    const missing = readdirSync(dir).filter(f => f.endsWith('.js')).flatMap(f =>
        [...readFileSync(new URL(f, dir), 'utf8').matchAll(/\b(QueryIds|XWAPaths)\.(\w+)/g)]
            .filter(([, obj, key]) => mex[obj][key] === undefined)
            .map(([ref]) => `${f}: ${ref}`));
    assert.deepEqual(missing, []);
});

test('an HD child goes inside associatedChildMessage and points at its SD parent', () => {
    const parentKey = { remoteJid: group, fromMe: true, id: 'PARENT' };
    const child = buildHdChildMessage({ messageContextInfo: { messageSecret: 's' }, imageMessage: { caption: 'x' } }, parentKey, false);
    assert.equal(child.imageMessage, undefined);
    assert.equal(child.associatedChildMessage.message.imageMessage.contextInfo.pairedMediaType, proto.ContextInfo.PairedMediaType.HD_IMAGE_CHILD);
    assert.equal(child.messageContextInfo.messageSecret, 's');
    assert.deepEqual(child.messageContextInfo.messageAssociation, {
        parentMessageKey: parentKey,
        associationType: proto.MessageAssociation.AssociationType.HD_IMAGE_DUAL_UPLOAD
    });
    const video = buildHdChildMessage({ videoMessage: {} }, parentKey, true);
    assert.equal(video.associatedChildMessage.message.videoMessage.contextInfo.pairedMediaType, proto.ContextInfo.PairedMediaType.HD_VIDEO_CHILD);
    assert.equal(video.messageContextInfo.messageAssociation.associationType, proto.MessageAssociation.AssociationType.HD_VIDEO_DUAL_UPLOAD);
});

test('an HD child unwraps view-once and ephemeral wrappers before adding media metadata', () => {
    const parentKey = { remoteJid: group, fromMe: true, id: 'PARENT' };
    for (const wrapper of ['viewOnceMessage', 'ephemeralMessage']) {
        const child = buildHdChildMessage({
            messageContextInfo: { messageSecret: 's' },
            [wrapper]: { message: { imageMessage: {} } }
        }, parentKey, false);
        const media = child.associatedChildMessage.message.imageMessage;
        assert.equal(media.contextInfo.pairedMediaType, proto.ContextInfo.PairedMediaType.HD_IMAGE_CHILD);
        assert.equal(child.messageContextInfo.messageAssociation.associationType, proto.MessageAssociation.AssociationType.HD_IMAGE_DUAL_UPLOAD);
    }
});

test('toSdImage keeps bytes it cannot shrink', async () => {
    const junk = Buffer.from('not an image');
    assert.equal(await toSdImage(junk), junk);
});
