import assert from 'node:assert/strict';
import test from 'node:test';
import { generateWAMessageContent } from '../lib/Utils/messages.js';
import { getImageProcessingLibrary } from '../lib/Utils/messages-media.js';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const webp = Buffer.from('RIFF\x1a\0\0\0WEBPVP8L\x0d\0\0\0\x2f\0\0\0\x10\x07\x10\x11\x11\x88\x88\xfe\x07\0', 'latin1');

test('sticker-pack cache never reuses another name or cover', async t => {
    try {
        await getImageProcessingLibrary();
    }
    catch {
        t.skip('no image processor installed');
        return;
    }
    const cache = new Map();
    const mediaCache = {
        get: async key => cache.get(key),
        set: async (key, value) => { cache.set(key, value); }
    };
    const options = {
        logger,
        mediaCache,
        upload: async () => ({ directPath: '/pack', mediaUrl: 'https://example.invalid/pack' })
    };
    const stickers = [{ data: { url: 'https://example.invalid/sticker.webp' } }];
    const first = await generateWAMessageContent({ stickers, cover: webp, name: 'first-private-name' }, options);
    assert.equal(first.stickerPackMessage.name, 'first-private-name');
    const second = await generateWAMessageContent({ stickers, cover: webp, name: 'second-private-name' }, options);
    assert.equal(second.stickerPackMessage.name, 'second-private-name');
    assert.equal(cache.size, 2, 'different pack identities have separate cache entries');
});
