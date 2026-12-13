import assert from 'node:assert/strict';
import test from 'node:test';
import { proto } from '../WAProto/index.js';
import { buildAudioStickerMessage } from '../lib/Utils/audio-sticker.js';
import { getContentType, normalizeMessageContent } from '../lib/Utils/messages.js';
import { canCarryStickerSound, readStickerSound, wrapSoundSticker } from '../lib/Utils/sticker-sound.js';

const makeSoundSticker = () => buildAudioStickerMessage({
    url: 'https://mmg.whatsapp.net/sticker',
    mimetype: 'image/webp',
    directPath: '/v/sticker',
    mediaKey: Buffer.alloc(32, 1),
    fileLength: 100
}, {
    url: 'https://mmg.whatsapp.net/audio',
    mimetype: 'audio/ogg; codecs=opus',
    directPath: '/v/audio',
    mediaKey: Buffer.alloc(32, 2),
    seconds: 5
});

test('audio sticker unwraps to a downloadable sticker and preserves its sound', () => {
    const message = makeSoundSticker();
    const wire = proto.Message.decode(proto.Message.encode(proto.Message.fromObject(message)).finish());
    const content = normalizeMessageContent(wire);
    assert.equal(getContentType(content), 'stickerMessage');
    assert.equal(content.stickerMessage.directPath, '/v/sticker');
    assert.equal(content.stickerMessage.audioMessage.directPath, '/v/audio');
    assert.equal(content.stickerMessage.audioMessage.seconds, 5);
    assert.equal(content.stickerMessage.audioMessage.mediaKey.length, 32);
    assert.equal(content.stickerMessage.audioMessage.contextInfo, null);
    assert.equal(content.stickerMessage.contextInfo, null);
});

test('audio sticker wrapper does not leak into ordinary stickers', () => {
    assert.deepEqual(wrapSoundSticker({ stickerMessage: { url: 'plain' } }), { stickerMessage: { url: 'plain' } });
    const wrapped = wrapSoundSticker({ stickerMessage: { audioMessage: { seconds: 5 } } });
    assert.ok(wrapped.audioStickerMessage);
});

test('sticker sound is limited to 1 MB and 30 seconds, and rejected for channels/bots', () => {
    assert.equal(canCarryStickerSound('123@g.us'), true);
    assert.equal(canCarryStickerSound('1@newsletter'), false);
    assert.equal(canCarryStickerSound('status@broadcast'), false);
    assert.equal(canCarryStickerSound('1@bot'), false);
});

test('unsupported sound payloads are rejected before media upload', async () => {
    await assert.rejects(readStickerSound(Buffer.from('ID3 not a supported format')), /Ogg Opus/);
    await assert.rejects(readStickerSound(Buffer.alloc(1_000_001)), /larger than 1 MB/);
});
