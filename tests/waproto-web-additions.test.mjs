import assert from 'node:assert/strict';
import test from 'node:test';
import { proto } from '../WAProto/index.js';

test('newer WA Web proto fields decode without dropping the Android/legacy superset', () => {
    const message = proto.Message.fromObject({
        newsletterAdminProfileMessageV2: { message: { conversation: 'channel-v2' } },
        audioStickerPackMessage: { message: { conversation: 'sticker-pack' } }
    });
    assert.equal(message.newsletterAdminProfileMessageV2.message.conversation, 'channel-v2');
    assert.equal(message.audioStickerPackMessage.message.conversation, 'sticker-pack');

    const ext = proto.Message.ExtendedTextMessage.fromObject({
        canonicalUrl: 'https://example.com',
        faviconMMSMetadata: {}
    });
    assert.equal(ext.canonicalUrl, 'https://example.com');
    assert.ok(ext.faviconMMSMetadata);

    const poll = proto.Message.PollCreationMessage.fromObject({ shuffleOptions: true });
    assert.equal(poll.shuffleOptions, true);
    assert.equal(proto.MsgOpaqueData.PollOption.fromObject({ authoredIndex: 2 }).authoredIndex, 2);

    const sticker = proto.StickerMetadata.fromObject({ audio: { url: 'https://example.com/a', waveform: new Uint8Array([1, 2]) } });
    assert.equal(sticker.audio.url, 'https://example.com/a');
    assert.deepEqual(Array.from(sticker.audio.waveform), [1, 2]);
    assert.equal(proto.StickerAudio.fromObject({ seconds: 3 }).seconds, 3);

    const call = proto.Message.Call.fromObject({
        callReason: 'scheduled',
        reasonForCalling: { callId: 'call-1', revision: 2, reason: 'group meeting' }
    });
    assert.equal(call.callReason, 'scheduled');
    assert.equal(call.reasonForCalling.callId, 'call-1');
    assert.equal(call.reasonForCalling.revision, 2);
    assert.equal(call.reasonForCalling.reason, 'group meeting');

    const root = proto.GroupRootKey.fromObject({ createdTimestampMs: 123, keySource: 1 });
    assert.equal(Number(root.createdTimestampMs), 123);
    assert.equal(root.keySource, 1);
    assert.equal(proto.MsgOpaqueData.fromObject({ openingEncryptionNoticeOrigin: 2 }).openingEncryptionNoticeOrigin, 2);

    assert.equal(proto.BotMetadata.fromObject({ responsePartMetadata: { morePartsExpected: true } }).responsePartMetadata.morePartsExpected, true);
    assert.equal(proto.CompanionEphemeralIdentity.fromObject({ offeredSuite: 2 }).offeredSuite, 2);
    const primary = proto.PrimaryEphemeralIdentity.fromObject({ selectedSuite: 3, handoffSkip: true });
    assert.equal(primary.selectedSuite, 3);
    assert.equal(primary.handoffSkip, true);
    assert.ok(proto.ProloguePayload.fromObject({ shortcakeMessage1: Buffer.from([1]) }).shortcakeMessage1);
    assert.equal(proto.Message.RequestWelcomeMessageMetadata.fromObject({ activationVariant: 2 }).activationVariant, 2);
    assert.equal(proto.SyncActionValue.fromObject({ teeClusterAssignmentAction: { clusterId: Buffer.from([4]), tier: 'default' } }).teeClusterAssignmentAction.tier, 'default');

    // Android-only messages from bv2's superset must still exist.
    assert.ok(proto.Message.PaymentDetailsMessage);
    assert.ok(proto.Message.RequestLocationMessage);
});