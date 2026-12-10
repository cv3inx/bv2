import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { proto } from '../WAProto/index.js';
import { generateWAMessageContent } from '../lib/Utils/messages.js';

/**
 * Status video metadata has to travel even when the caller already supplied a
 * poster, because the client reads width/height/seconds to size the preview.
 * Fake ffmpeg/ffprobe keep this test runnable on machines that have neither.
 */
test('video status fills dimensions and seconds from the file', async () => {
    const tools = mkdtempSync(join(tmpdir(), 'bv2-video-probe-'));
    const shim = (name, body) => writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    shim('ffmpeg', "printf '\\377\\330\\377\\331'");
    shim('ffprobe', "printf '%s' '{\"streams\":[{\"width\":1080,\"height\":1920,\"duration\":\"9.6\"}],\"format\":{\"duration\":\"9.6\"}}' ");
    const originalPath = process.env.PATH;
    process.env.PATH = tools + ':' + (originalPath || '');
    const options = {
        upload: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' }),
        logger: { debug() {}, warn() {}, info() {} }
    };
    try {
        const computed = await generateWAMessageContent({ video: Buffer.alloc(4096, 3) }, options);
        assert.equal(computed.videoMessage.width, 1080, 'full width, not the 480 px poster edge');
        assert.equal(computed.videoMessage.height, 1920);
        assert.equal(computed.videoMessage.seconds, 10, 'duration rounded to whole seconds');
        assert.equal(Buffer.from(computed.videoMessage.jpegThumbnail).length, 4, 'poster came from the video');

        const supplied = await generateWAMessageContent({
            video: Buffer.alloc(4096, 3),
            jpegThumbnail: Buffer.from([1, 2, 3]).toString('base64')
        }, options);
        assert.equal(supplied.videoMessage.width, 1080, 'metadata is still filled when a poster is supplied');
        assert.equal(supplied.videoMessage.height, 1920);
        assert.equal(supplied.videoMessage.seconds, 10);
        assert.equal(Buffer.from(supplied.videoMessage.jpegThumbnail).length, 3, 'the supplied poster is not replaced');

        const grouped = await generateWAMessageContent({
            video: Buffer.alloc(4096, 3),
            groupStatus: true
        }, options);
        const groupedVideo = grouped.groupStatusMessageV2.message.videoMessage;
        assert.equal(groupedVideo.width, 1080, 'group status keeps the full video width');
        assert.equal(groupedVideo.height, 1920);
        assert.equal(groupedVideo.seconds, 10);
        assert.equal(groupedVideo.contextInfo.isGroupStatus, true);
        assert.equal(Buffer.from(groupedVideo.jpegThumbnail).length, 4);

        const wire = proto.Message.decode(proto.Message.encode(proto.Message.fromObject(grouped)).finish());
        const wireVideo = wire.groupStatusMessageV2.message.videoMessage;
        assert.equal(wireVideo.width, 1080, 'metadata survives the wire');
        assert.equal(wireVideo.height, 1920);
        assert.equal(wireVideo.seconds, 10);
        assert.equal(wireVideo.contextInfo.isGroupStatus, true);
    }
    finally {
        process.env.PATH = originalPath;
        rmSync(tools, { recursive: true, force: true });
    }
});