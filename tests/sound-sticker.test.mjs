import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
    assert.ok(content.stickerMessage.stickerSentTs, 'clients need the sticker send timestamp');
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

test('real Ogg Opus uses 48 kHz granules minus preSkip and enforces 30 seconds', async t => {
    try {
        execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    } catch {
        t.skip('ffmpeg is unavailable');
        return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sound-sticker-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const make = (name, seconds) => {
        const file = path.join(dir, `${name}.ogg`);
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:a', 'libopus', '-b:a', '64k', file]);
        return file;
    };
    const valid = readStickerSound(make('valid', 2));
    await assert.doesNotReject(valid);
    assert.equal((await valid).seconds, 2);
    assert.equal((await valid).mimetype, 'audio/ogg; codecs=opus');
    await assert.rejects(readStickerSound(make('long', 32)), error => error.data?.duration > 30 && error.data.duration < 33);
});
