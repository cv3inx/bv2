import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('a failing ffmpeg conversion removes its temporary output', { skip: process.platform === 'win32' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'bv2-ffmpeg-'));
    const bin = join(dir, 'bin');
    const ffmpeg = join(bin, 'ffmpeg');
    const script = join(dir, 'convert.mjs');
    try {
        mkdirSync(bin);
        writeFileSync(ffmpeg, '#!/bin/sh\nfor last do :; done\ntouch "$TMPDIR/ffmpeg-invoked"\nprintf partial > "$last"\nexit 1\n');
        chmodSync(ffmpeg, 0o755);
        writeFileSync(script, `
            import { prepareAudioStickerMessage } from ${JSON.stringify(new URL('../lib/Utils/audio-sticker.js', import.meta.url).href)};
            const mp4 = Buffer.alloc(32);
            mp4.write('ftyp', 4, 'ascii');
            try {
                await prepareAudioStickerMessage({ video: mp4, audio: 'from-video' });
            }
            catch {}
        `);
        const result = spawnSync(process.execPath, [script], {
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir },
            encoding: 'utf8'
        });
        assert.equal(result.status, 0, result.stderr);
        assert.ok(readdirSync(dir).includes('ffmpeg-invoked'), 'the fake ffmpeg must have run');
        assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('sticker-') && name.endsWith('.webp')), []);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});