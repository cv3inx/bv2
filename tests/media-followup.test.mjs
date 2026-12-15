import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MessageRetryManager } from '../lib/Utils/message-retry-manager.js';
import { NEWSLETTER_MEDIA_PATH_MAP } from '../lib/Defaults/index.js';
import { getVideoMetadata } from '../lib/Utils/messages-media.js';
import { makeNewsletterStatusSender } from '../lib/Utils/newsletter-status.js';
import { EventEmitter } from 'node:events';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child: () => logger };

test('retry cache keeps same message ID in different chats independent', () => {
    const manager = new MessageRetryManager(logger, 3, { maxMessages: 1 });
    manager.addRecentMessage('a@g.us', 'SAME', { text: 'A' });
    manager.addRecentMessage('b@g.us', 'SAME', { text: 'B' });
    manager.markRetrySuccess('SAME', 'b@g.us');
    assert.equal(manager.getRecentMessage('b@g.us', 'SAME'), undefined);
});

test('newsletter PTT PTV and GIF use real upload paths', () => {
    assert.ok(NEWSLETTER_MEDIA_PATH_MAP.ptt);
    assert.ok(NEWSLETTER_MEDIA_PATH_MAP.ptv);
    assert.ok(NEWSLETTER_MEDIA_PATH_MAP.gif);
});

const box = (type, payload) => {
    const data = Buffer.alloc(8 + payload.length);
    data.writeUInt32BE(data.length, 0);
    data.write(type, 4, 'ascii');
    payload.copy(data, 8);
    return data;
};

test('MP4 dimensions are relative to their track box and tolerate rotation', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bv2-mp4-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const mvhd = Buffer.alloc(20);
    mvhd.writeUInt32BE(1000, 12);
    mvhd.writeUInt32BE(3000, 16);
    const tkhd = Buffer.alloc(84);
    tkhd.writeInt32BE(65536, 40);
    tkhd.writeInt32BE(65536, 56);
    tkhd.writeInt32BE(0x40000000, 68);
    tkhd.writeUInt32BE(1920 * 65536, 76);
    tkhd.writeUInt32BE(1080 * 65536, 80);
    const hdlr = Buffer.alloc(12);
    hdlr.write('vide', 8, 'ascii');
    const trak = box('trak', Buffer.concat([box('tkhd', tkhd), box('mdia', box('hdlr', hdlr))]));
    const file = join(dir, 'video.mp4');
    await writeFile(file, Buffer.concat([box('free', Buffer.alloc(3)), box('moov', Buffer.concat([box('mvhd', mvhd), trak]))]));
    const metadata = await getVideoMetadata(file);
    assert.equal(metadata.width, 1920);
    assert.equal(metadata.height, 1080);
    assert.equal(metadata.seconds, 3);

    // 90° rotation: width/height must swap without reading outside tkhd.
    tkhd.writeInt32BE(0, 40);
    tkhd.writeInt32BE(65536, 44);
    tkhd.writeInt32BE(-65536, 48);
    tkhd.writeInt32BE(0, 52);
    const rotatedTrak = box('trak', Buffer.concat([box('tkhd', tkhd), box('mdia', box('hdlr', hdlr))]));
    await writeFile(file, Buffer.concat([box('free', Buffer.alloc(3)), box('moov', Buffer.concat([box('mvhd', mvhd), rotatedTrak]))]));
    const rotated = await getVideoMetadata(file);
    assert.equal(rotated.width, 1080);
    assert.equal(rotated.height, 1920);
});

test('newsletter status does not wait for an echo when the ACK already has its server id', async () => {
    const ws = new EventEmitter();
    const sock = {
        ws,
        authState: { creds: { me: { id: 'me@s.whatsapp.net' } } },
        waUploadToServer: async () => ({ directPath: '/media', mediaUrl: 'https://example.invalid/m' }),
        sendNode: async () => {},
        waitForMessage: async messageId => ({ tag: 'ack', attrs: { class: 'status', server_id: '1234', id: messageId } })
    };
    const started = Date.now();
    const result = await makeNewsletterStatusSender(sock, { logger })('123@newsletter', { text: 'hello' }, { serverIdTimeoutMs: 5_000 });
    assert.equal(result.newsletterStatusServerId, 1234);
    assert.ok(Date.now() - started < 1000, 'an ACK with an ID must not wait for an unnecessary echo');
    assert.equal(ws.listenerCount('CB:status'), 0);
});

test('newsletter status numeric attributes reject malformed values', async () => {
    const { parseNewsletterStatusAck } = await import('../lib/Utils/newsletter-status.js');
    assert.equal(parseNewsletterStatusAck({ tag: 'ack', attrs: { server_id: '123abc' } }).serverId, undefined);
    assert.equal(parseNewsletterStatusAck({ tag: 'ack', attrs: { t: '1.5' } }).t, undefined);
});
