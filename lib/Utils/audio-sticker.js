import { Boom } from '@hapi/boom';
import { spawn } from 'child_process';
import { PassThrough } from 'stream';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { downloadContentFromMessage, getImageProcessingLibrary, getStream, toBuffer } from './messages-media.js';
import { normalizeMessageContent } from './messages.js';
import { randomBytes } from 'crypto';
import { proto } from '../../WAProto/index.js';
import { prepareWAMessageMedia } from './messages.js';
const AUDIO_MIMETYPES = new Set(['audio/ogg; codecs=opus', 'audio/mp4', 'audio/m4a', 'audio/x-m4a']);
const STICKER_MIMETYPES = new Set(['image/webp', 'application/was']);
const mediaInput = (value) => (typeof value === 'string' || value instanceof URL ? { url: value } : value);
const isWebp = (buffer) => buffer.length >= 12
    && buffer.toString('ascii', 0, 4) === 'RIFF'
    && buffer.toString('ascii', 8, 12) === 'WEBP';
const isAnimatedWebp = (buffer) => {
    let offset = 12;
    while (offset + 8 <= buffer.length) {
        const chunk = buffer.toString('ascii', offset, offset + 4);
        const size = buffer.readUInt32LE(offset + 4);
        if (chunk === 'ANIM' || chunk === 'ANMF') {
            return true;
        }
        if (chunk === 'VP8X' && offset + 8 < buffer.length && (buffer[offset + 8] & 0x02)) {
            return true;
        }
        offset += 8 + size + (size % 2);
    }
    return false;
};
const runFfmpeg = async (source, outputOptions, errorMessage, { seekable = false } = {}) => {
    if (seekable) {
        const tempFile = path.join(os.tmpdir(), `sticker-${crypto.randomUUID()}.webp`);
        try {
            const args = ['-loglevel', 'error', '-i', 'pipe:0', ...outputOptions, tempFile];
            const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
            proc.stdout.on('error', () => {});
            proc.stdin.on('error', () => {});
            proc.stdin.end(source);
            const stderrChunks = [];
            proc.stderr.on('data', (chunk) => stderrChunks.push(chunk));
            const finished = new Promise((resolve, reject) => {
                proc.on('error', reject);
                proc.on('close', (code) => {
                    try {
                        if (code !== 0) {
                            reject(new Boom(`${errorMessage}: ${Buffer.concat(stderrChunks).toString('utf8')}`, { statusCode: 400 }));
                            return;
                        }
                        if (!fs.existsSync(tempFile)) {
                            reject(new Boom(`${errorMessage}: ffmpeg wrote empty output`, { statusCode: 400 }));
                            return;
                        }
                        const fileBuffer = fs.readFileSync(tempFile);
                        if (!fileBuffer.length) {
                            reject(new Boom(`${errorMessage}: ffmpeg produced empty sticker`, { statusCode: 400 }));
                            return;
                        }
                        resolve(fileBuffer);
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            return await finished;
        }
        finally {
            // non-zero exits, spawn errors and read failures must not leave a partial file
            try { fs.unlinkSync(tempFile); } catch { }
        }
    }
    const proc = spawn('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', ...outputOptions, 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const output = new PassThrough();
    const chunks = [];
    output.on('data', (chunk) => chunks.push(chunk));
    const stderrChunks = [];
    proc.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    const finished = new Promise((resolve, reject) => {
        proc.on('error', reject);
        proc.on('close', (code) => {
            const buffer = Buffer.concat(chunks);
            try {
                if (code !== 0) {
                    reject(new Boom(`${errorMessage}: ${Buffer.concat(stderrChunks).toString('utf8')}`, { statusCode: 400 }));
                    return;
                }
                if (!buffer.length) {
                    reject(new Boom(`${errorMessage}: ffmpeg produced empty output`, { statusCode: 400 }));
                    return;
                }
                resolve(buffer);
            } catch (e) { reject(e); }
        });
    });
    proc.stdout.pipe(output);
    proc.stdin.on('error', () => {});
    proc.stdin.end(source);
    await finished;
    return Buffer.concat(chunks);
};
const videoToWebp = (video, options) => runFfmpeg(video, [
    '-vf', 'format=rgba,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
    '-c:v', 'libwebp_anim',
    '-lossless', '0',
    '-q:v', '75',
    '-loop', '0',
    '-an',
    '-f', 'webp'
], 'ffmpeg produced an empty animated sticker', { seekable: true });
const isMp4 = (buffer) => buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp';
const extractAudioFromVideo = (source) => runFfmpeg(source, [
    '-vn',
    '-c:a', 'libopus',
    '-b:a', '64k',
    '-f', 'ogg'
], 'ffmpeg could not extract audio from the video: it has no audio track, or is not an MP4', { seekable: true });
const readMedia = async (media, options) => {
    const { stream } = await getStream(mediaInput(media), options.options);
    return toBuffer(stream);
};
const imageToWebp = async (image, options) => {
    const source = await readMedia(image, options);
    if (isWebp(source)) {
        return { buffer: source, isAnimated: isAnimatedWebp(source), isVideo: false };
    }
    if (source.length >= 12 && source.toString('ascii', 4, 8) === 'ftyp') {
        return { buffer: await videoToWebp(source, options), isAnimated: true, isVideo: true };
    }
    const lib = await getImageProcessingLibrary();
    let buffer;
    if (lib.sharp?.default) {
        buffer = await lib.sharp.default(source, { animated: true })
            .resize(512, 512, { fit: 'inside' })
            .webp({ quality: 80 })
            .toBuffer();
    }
    else if (lib.image?.Transformer) {
        buffer = await new lib.image.Transformer(source)
            .resize(512, 512)
            .webp(80);
    }
    else {
        throw new Boom('image conversion needs sharp or @napi-rs/image', { statusCode: 400 });
    }
    buffer = Buffer.from(buffer);
    return { buffer, isAnimated: isAnimatedWebp(buffer) };
};
const prepareAudio = async (audio, audioOptions, options) => {
    const source = await readMedia(audio, options);
    if (!source.length) {
        throw new Boom('audio sticker audio is empty', { statusCode: 400 });
    }
    if (source.toString('ascii', 0, 4) === 'OggS' && source.includes(Buffer.from('OpusHead'))) {
        audioOptions.mimetype = 'audio/ogg; codecs=opus';
        return { media: source, audioOptions };
    }
    if (source.length >= 12 && source.toString('ascii', 4, 8) === 'ftyp') {
        if (!AUDIO_MIMETYPES.has(audioOptions.mimetype?.toLowerCase()) || audioOptions.mimetype === 'audio/ogg; codecs=opus') {
            audioOptions.mimetype = 'audio/mp4';
        }
        return { media: source, audioOptions };
    }
    const media = await runFfmpeg(source, [
        '-vn',
        '-c:a', 'libopus',
        '-b:a', '64k',
        '-f', 'ogg'
    ], 'ffmpeg produced empty ogg/opus audio');
    audioOptions.mimetype = 'audio/ogg; codecs=opus';
    return { media, audioOptions };
};
const withMediaDomainInfo = message => {
    if (!message?.mediaKey) {
        return message;
    }
    message.contextInfo = {
        ...(message.contextInfo || {}),
        mediaDomainInfo: {
            mediaKeyDomain: proto.MediaKeyDomain.MEDIA_KEY_DOMAIN_E2EE,
            e2EeMediaKey: message.mediaKey
        }
    };
    return message;
};
const isBinary = value => Buffer.isBuffer(value) || value instanceof Uint8Array;
const isStream = value => !!value && typeof value === 'object' && typeof value.pipe === 'function';
const isMessageLike = value => !!value && typeof value === 'object' && !isBinary(value) && !isStream(value) && !(value instanceof URL);
const messageContent = value => {
    if (!isMessageLike(value)) {
        return undefined;
    }
    const message = value.message ?? value;
    if (!message || typeof message !== 'object' || isBinary(message) || isStream(message)) {
        return undefined;
    }
    return normalizeMessageContent(message);
};
const mediaField = (value, field) => {
    const content = messageContent(value);
    return content && typeof content === 'object' ? content[field] : undefined;
};
const downloadMessageMedia = async (message, type, options) => {
    if (!message?.mediaKey || !(message.directPath || message.url)) {
        throw new Boom(`quoted ${type} has no mediaKey/url; pass the media itself instead`, { statusCode: 400 });
    }
    const stream = await downloadContentFromMessage(message, type, { options: options.options ?? {} });
    return toBuffer(stream);
};
const reuseSticker = stickerMessage => {
    if (!stickerMessage?.mediaKey || !(stickerMessage.directPath || stickerMessage.url)) {
        throw new Boom('quoted sticker has no mediaKey/url; pass the sticker media itself instead', { statusCode: 400 });
    }
    return {
        ...stickerMessage,
        stickerSentTs: stickerMessage.stickerSentTs ?? Date.now()
    };
};
const reusableAudio = audioMessage => {
    if (!audioMessage?.mediaKey || !(audioMessage.directPath || audioMessage.url)) {
        return undefined;
    }
    return {
        ...audioMessage,
        ptt: false,
        viewOnce: false
    };
};
const directMedia = (value, mimetype) => isMessageLike(value)
    && value.mediaKey
    && (value.url || value.directPath)
    && (!mimetype || String(value.mimetype ?? '').toLowerCase().startsWith(mimetype))
    ? value
    : undefined;
const directSticker = value => isMessageLike(value)
    && value.mediaKey
    && (value.url || value.directPath)
    && STICKER_MIMETYPES.has(String(value.mimetype ?? 'image/webp').toLowerCase())
    ? value
    : undefined;
const quotedAudioOf = value => directMedia(value, 'audio/')
    ?? mediaField(value, 'audioMessage')
    ?? mediaField(value, 'stickerMessage')?.audioMessage;

export const buildAudioStickerMessage = (stickerMessage, audioMessage, options = {}) => {
    if (!stickerMessage || !audioMessage) {
        throw new Boom('buildAudioStickerMessage needs stickerMessage and audioMessage', { statusCode: 400 });
    }
    const sticker = {
        ...stickerMessage,
        emojis: stickerMessage.emojis ?? '🔊',
        audioMessage: withMediaDomainInfo(audioMessage)
    };
    withMediaDomainInfo(sticker);
    return {
        messageContextInfo: {
            messageSecret: options.messageSecret || randomBytes(32)
        },
        audioStickerMessage: {
            message: { stickerMessage: sticker }
        }
    };
};

export const prepareAudioStickerMessage = async (input, options = {}) => {
    const content = { ...input };
    const quoted = content.quoted ?? content.reply;
    if (quoted != null) {
        const inner = messageContent(quoted) ?? {};
        if (content.sticker == null && content.image == null && content.video == null) {
            if (inner.stickerMessage) {
                content.sticker = quoted;
            }
            else if (inner.imageMessage) {
                content.image = quoted;
            }
            else if (inner.videoMessage) {
                content.video = quoted;
            }
        }
        if (content.audio == null && content.audioUrl == null && (inner.audioMessage || inner.stickerMessage?.audioMessage)) {
            content.audio = quoted;
        }
    }
    const kinds = ['sticker', 'image', 'video'].filter(kind => content?.[kind] != null);
    if (kinds.length !== 1) {
        throw new Boom('sendStAudioMessage needs exactly one of { sticker, image, video }', { statusCode: 400 });
    }
    const audioSource = content.audio ?? content.audioUrl;
    const stickerOptions = { ...content.stickerOptions };
    const audioOptions = { ...content.audioOptions };
    stickerOptions.mimetype ||= 'image/webp';
    if (!STICKER_MIMETYPES.has(stickerOptions.mimetype.toLowerCase())) {
        throw new Boom('audio sticker media must be image/webp or application/was', { statusCode: 400 });
    }
    const kind = kinds[0];
    const source = content[kind];
    if (audioSource === 'from-video' && kind !== 'video') {
        throw new Boom('audio: "from-video" needs a video source', { statusCode: 400 });
    }
    let stickerMessage;
    let audioMessage;
    let isAnimated = true;
    let derivedAudio = audioSource;
    if (kind === 'sticker') {
        const existing = mediaField(source, 'stickerMessage') ?? directSticker(source);
        if (existing) {
            stickerMessage = reuseSticker(existing);
        }
        else {
            if (audioSource == null) {
                throw new Boom('sendStAudioMessage needs { audio } or { audioUrl }', { statusCode: 400 });
            }
            const visual = mediaInput(source);
            stickerMessage = (await prepareWAMessageMedia({
                sticker: visual,
                isAnimated,
                ...stickerOptions
            }, options)).stickerMessage;
        }
    }
    else if (kind === 'video') {
        let videoBuffer;
        const existing = mediaField(source, 'videoMessage');
        if (existing) {
            videoBuffer = await downloadMessageMedia(existing, 'video', options);
            isAnimated = true;
        }
        const visual = await videoToWebp(videoBuffer ?? source, options);
        stickerOptions.mimetype = 'image/webp';
        stickerOptions.width = 512;
        stickerOptions.height = 512;
        stickerMessage = (await prepareWAMessageMedia({
            sticker: visual,
            isAnimated,
            ...stickerOptions
        }, options)).stickerMessage;
        if (derivedAudio == null) {
            derivedAudio = videoBuffer ?? source;
        }
    }
    else {
        const existing = mediaField(source, 'imageMessage');
        if (audioSource == null && !existing) {
            throw new Boom('sendStAudioMessage needs { audio } or { audioUrl }', { statusCode: 400 });
        }
        const image = existing ? await downloadMessageMedia(existing, 'image', options) : source;
        const converted = await imageToWebp(image, options);
        isAnimated = converted.isAnimated;
        stickerOptions.mimetype = 'image/webp';
        if (converted.isVideo) {
            stickerOptions.width = 512;
            stickerOptions.height = 512;
        }
        stickerMessage = (await prepareWAMessageMedia({
            sticker: converted.buffer,
            isAnimated,
            ...stickerOptions
        }, options)).stickerMessage;
    }
    if (derivedAudio == null) {
        const attached = stickerMessage.audioMessage;
        const reused = reusableAudio(attached);
        if (!reused) {
            throw new Boom('sendStAudioMessage needs { audio }, { audioUrl }, a quoted audio, or a video to take the sound from', { statusCode: 400 });
        }
        audioMessage = reused;
    }
    else {
        const reused = reusableAudio(quotedAudioOf(derivedAudio));
        if (reused) {
            audioMessage = reused;
        }
        else {
            const videoMessage = mediaField(derivedAudio, 'videoMessage');
            const audio = videoMessage ? await downloadMessageMedia(videoMessage, 'video', options) : derivedAudio;
            const preparedAudio = await prepareAudio(audio, audioOptions, options);
            audioMessage = (await prepareWAMessageMedia({
                audio: preparedAudio.media,
                ...preparedAudio.audioOptions,
                ptt: false
            }, options)).audioMessage;
        }
    }
    return buildAudioStickerMessage(stickerMessage, audioMessage);
};
