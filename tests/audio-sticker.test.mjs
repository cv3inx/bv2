import test from 'node:test';
import assert from 'node:assert/strict';
import { Boom } from '@hapi/boom';
import { prepareAudioStickerMessage } from '../lib/Utils/audio-sticker.js';

test('audio: "from-video" rejects sticker source before any media read', async () => {
    await assert.rejects(
        async () => await prepareAudioStickerMessage({ sticker: { url: 'dummy.webp' }, audio: 'from-video' }),
        (err) => err instanceof Boom && err.message.includes('from-video'),
        'should throw Boom mentioning from-video'
    );
});

test('audio: missing audio source rejects', async () => {
    await assert.rejects(
        async () => await prepareAudioStickerMessage({ sticker: { url: 'dummy.webp' }, audio: null }),
        (err) => err instanceof Boom && err.message.includes('needs { audio } or { audioUrl }'),
        'should throw Boom when no audio source is provided'
    );
});