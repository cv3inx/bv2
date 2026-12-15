import { Boom } from '@hapi/boom';
import { spawn } from 'child_process';
import * as Crypto from 'crypto';
import { once } from 'events';
import { createReadStream, createWriteStream, promises as fs, WriteStream } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { URL } from 'url';
import { proto } from '../../WAProto/index.js';
import { DEFAULT_ORIGIN, MEDIA_HKDF_INFO_OVERRIDES, MEDIA_HKDF_KEY_MAPPING, MEDIA_PATH_MAP, NEWSLETTER_MEDIA_PATH_MAP } from '../Defaults/index.js';
import { getBinaryNodeChild, getBinaryNodeChildBuffer, jidNormalizedUser } from '../WABinary/index.js';
import { aesDecryptGCM, aesEncryptGCM, hkdf } from './crypto.js';
import { generateMessageIDV2 } from './generics.js';
const getTmpFilesDirectory = () => tmpdir();
let imageProcessingLibrary;
export const getImageProcessingLibrary = async () => {
    if (imageProcessingLibrary) {
        return imageProcessingLibrary;
    }
    //@ts-ignore
    const [sharp, image, jimp] = await Promise.all([
        import('sharp').catch(() => { }),
        import('@napi-rs/image').catch(() => { }),
        import('jimp').catch(() => { })
    ]);
    if (sharp) {
        imageProcessingLibrary = { sharp };
    }
    else if (image) {
        imageProcessingLibrary = { image };
    }
    else if (jimp) {
        imageProcessingLibrary = { jimp };
    }
    else {
        throw new Boom('No image processing library available');
    }
    return imageProcessingLibrary;
};
export const hkdfInfoKey = (type) => {
    const override = MEDIA_HKDF_INFO_OVERRIDES[type];
    if (override) {
        return override;
    }
    const hkdfInfo = MEDIA_HKDF_KEY_MAPPING[type];
    return `WhatsApp ${hkdfInfo} Keys`;
};
export const getRawMediaUploadData = async (media, mediaType, logger) => {
    const { stream } = await getStream(media);
    logger?.debug('got stream for raw upload');
    const hasher = Crypto.createHash('sha256');
    const filePath = join(tmpdir(), mediaType + generateMessageIDV2());
    const fileWriteStream = createWriteStream(filePath);
    let fileLength = 0;
    try {
        for await (const data of stream) {
            fileLength += data.length;
            hasher.update(data);
            if (!fileWriteStream.write(data)) {
                await once(fileWriteStream, 'drain');
            }
        }
        fileWriteStream.end();
        await once(fileWriteStream, 'finish');
        stream.destroy();
        const fileSha256 = hasher.digest();
        logger?.debug('hashed data for raw upload');
        return {
            filePath: filePath,
            fileSha256,
            fileLength
        };
    }
    catch (error) {
        fileWriteStream.destroy();
        stream.destroy();
        try {
            await fs.unlink(filePath);
        }
        catch {
            //
        }
        throw error;
    }
};
/** generates all the keys required to encrypt/decrypt & sign a media message */
export async function getMediaKeys(buffer, mediaType, hkdfInfo) {
    if (!buffer) {
        throw new Boom('Cannot derive from empty media key');
    }
    if (typeof buffer === 'string') {
        buffer = Buffer.from(buffer.replace('data:;base64,', ''), 'base64');
    }
    // expand using HKDF to 112 bytes, also pass in the relevant app info
    const expandedMediaKey = hkdf(buffer, 112, { info: hkdfInfo ?? hkdfInfoKey(mediaType) });
    return {
        iv: expandedMediaKey.slice(0, 16),
        cipherKey: expandedMediaKey.slice(16, 48),
        macKey: expandedMediaKey.slice(48, 80)
    };
}
const videoThumbArgs = (path, time, filter) => [
    '-loglevel', 'error',
    '-ss', String(time),
    '-i', path,
    '-an', '-sn', '-dn',
    '-map_metadata', '-1',
    '-vf', filter,
    '-frames:v', '1',
    '-c:v', 'mjpeg',
    '-f', 'image2pipe',
    'pipe:1'
];
const runFfmpegImagePipe = async (args) => {
    const ffmpeg = spawn('ffmpeg', args, {
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let buffer = Buffer.alloc(0);
    const stderrChunks = [];
    ffmpeg.stdout.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
    });
    ffmpeg.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    const [code] = await once(ffmpeg, 'close');
    if (code !== 0) {
        throw new Boom(`FFmpeg failed (code ${code}):\n` +
            Buffer.concat(stderrChunks).toString('utf8'));
    }
    return buffer;
};
const extractVideoThumbAtMaxEdge = (path, time, maxEdge) => runFfmpegImagePipe(videoThumbArgs(path, time, `scale=${maxEdge}:${maxEdge}:force_original_aspect_ratio=decrease`));
const probeVideo = async (path) => {
    const ffprobe = spawn('ffprobe', [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,duration:format=duration',
        '-of', 'json',
        path
    ], {
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    const stderrChunks = [];
    ffprobe.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
    });
    ffprobe.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    const [code] = await once(ffprobe, 'close');
    if (code !== 0) {
        throw new Boom(`FFprobe failed (code ${code}):\n` +
            Buffer.concat(stderrChunks).toString('utf8'));
    }
    const info = JSON.parse(stdout);
    const stream = info.streams?.[0] || {};
    const width = Number(stream.width);
    const height = Number(stream.height);
    const duration = Number(stream.duration ?? info.format?.duration);
    return {
        width: Number.isFinite(width) && width > 0 ? width : undefined,
        height: Number.isFinite(height) && height > 0 ? height : undefined,
        duration: Number.isFinite(duration) && duration > 0 ? duration : undefined
    };
};
/** WebP header bytes needed to tell whether the file is animated */
const WEBP_ANIMATION_HEADER_LENGTH = 21;
/** Same check as WA Web: a RIFF/WEBP file whose first chunk is VP8X, with animation bit 0x02. */
export const isAnimatedWebp = (buffer) => buffer.length >= WEBP_ANIMATION_HEADER_LENGTH &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP' &&
    buffer.toString('latin1', 12, 16) === 'VP8X' &&
    (buffer[20] & 0x02) !== 0;
/** Reads the WebP header of a file on disk and checks it with isAnimatedWebp */
export const isAnimatedWebpFile = async (filePath) => {
    const file = await fs.open(filePath, 'r');
    try {
        const header = Buffer.alloc(WEBP_ANIMATION_HEADER_LENGTH);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        return isAnimatedWebp(header.subarray(0, bytesRead));
    }
    finally {
        await file.close();
    }
};

/** Extracts video thumb using FFMPEG */
export const extractVideoThumb = async (path, time, size) => runFfmpegImagePipe(videoThumbArgs(path, time, `scale=${size.width}:-1`));
/**
 * Shrinks an image to WhatsApp's SD size, the parent of an HD pair (HD 2160x3840 pairs with SD 720x1280).
 * Returns the source bytes when no image library is installed or the image is already that small.
 */
export const toSdImage = async (buffer, maxSide = 1280) => {
    try {
        const { original } = await extractImageThumb(buffer, 1);
        const scale = maxSide / Math.max(original.width, original.height);
        if (!(scale < 1)) {
            return buffer;
        }
        return (await extractImageThumb(buffer, Math.round(original.width * scale))).buffer;
    }
    catch {
        return buffer;
    }
};
export const extractImageThumb = async (bufferOrFilePath, width = 32) => {
    // TODO: Move entirely to sharp, removing jimp as it supports readable streams
    // This will have positive speed and performance impacts as well as minimizing RAM usage.
    if (bufferOrFilePath instanceof Readable) {
        bufferOrFilePath = await toBuffer(bufferOrFilePath);
    }
    const lib = await getImageProcessingLibrary();
    if ('sharp' in lib && lib.sharp?.default) {
        const img = lib.sharp.default(bufferOrFilePath);
        const dimensions = await img.metadata();
        const buffer = await img.resize(width).jpeg({ quality: 50 }).toBuffer();
        return {
            buffer,
            original: {
                width: dimensions.width,
                height: dimensions.height
            }
        };
    }
    else if ('image' in lib && lib.image?.Transformer) {
        if (!Buffer.isBuffer(bufferOrFilePath)) {
            bufferOrFilePath = await fs.readFile(bufferOrFilePath);
        }
        const img = new lib.image.Transformer(bufferOrFilePath);
        const dimensions = await img.metadata();
        const buffer = await img.resize(width, undefined, 0).jpeg(50);
        return {
            buffer,
            original: {
                width: dimensions.width,
                height: dimensions.height
            }
        };
    }
    else if ('jimp' in lib && lib.jimp?.Jimp) {
        const jimp = await lib.jimp.Jimp.read(bufferOrFilePath);
        const dimensions = {
            width: jimp.width,
            height: jimp.height
        };
        const buffer = await jimp
            .resize({ w: width, mode: lib.jimp.ResizeStrategy.BILINEAR })
            .getBuffer('image/jpeg', { quality: 50 });
        return {
            buffer,
            original: dimensions
        };
    }
    else {
        throw new Boom('No image processing library available');
    }
};
export const encodeBase64EncodedStringForUpload = (b64) => encodeURIComponent(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/\=+$/, ''));
export const generateProfilePicture = async (mediaUpload, dimensions) => {
    let buffer;
    const { width: w = 720, height: h = 720 } = dimensions || {};
    if (Buffer.isBuffer(mediaUpload)) {
        buffer = mediaUpload;
    }
    else {
        // Use getStream to handle all WAMediaUpload types (Buffer, Stream, URL)
        const { stream } = await getStream(mediaUpload);
        // Convert the resulting stream to a buffer
        buffer = await toBuffer(stream);
    }
    const lib = await getImageProcessingLibrary();
    let img;
    if ('sharp' in lib && lib.sharp?.default) {
        img = lib.sharp
            .default(buffer)
            .resize(w, h)
            .jpeg({
            quality: 80
        })
            .toBuffer();
    }
    else if ('image' in lib && lib.image?.Transformer) {
        img = new lib.image
            .Transformer(buffer)
            .resize(w, h, 0)
            .jpeg(80);
    }
    else if ('jimp' in lib && lib.jimp?.Jimp) {
        const jimp = await lib.jimp.Jimp.read(buffer);
        const min = Math.min(jimp.width, jimp.height);
        const cropped = jimp.crop({ x: 0, y: 0, w: min, h: min });
        img = cropped.resize({ w, h, mode: lib.jimp.ResizeStrategy.BILINEAR }).getBuffer('image/jpeg', { quality: 80 });
    }
    else {
        throw new Boom('No image processing library available');
    }
    return {
        img: await img
    };
};
const readVorbisComment = (data) => {
    for (let i = 0; i + 8 <= data.length; i++) {
        if (data.toString('ascii', i, i + 7) === '\u0003vorbis') {
            const len = data.readUInt32LE(i + 7);
            if (i + 11 + len <= data.length) {
                const sampleRate = data.readUInt32LE(i + 11 + 12);
                return sampleRate > 0 ? { sampleRate } : undefined;
            }
        }
    }
    return undefined;
};
const readOggPage = (data, offset) => {
    if (offset + 27 > data.length || data.toString('latin1', offset, offset + 4) !== 'OggS') return undefined;
    const segments = data[offset + 26];
    const headerEnd = offset + 27 + segments;
    if (headerEnd > data.length) return undefined;
    let payloadSize = 0;
    for (let i = 0; i < segments; i++) payloadSize += data[offset + 27 + i];
    return { headerEnd, payloadSize, next: headerEnd + payloadSize };
};
const probeOggDuration = (data) => {
    let offset = 0;
    let serial;
    let lastGranule;
    let sampleRate;
    let preSkip = 0;
    let pages = 0;
    while (offset < data.length && pages++ < 4096) {
        const page = readOggPage(data, offset);
        if (!page) break;
        const pageSerial = data.readUInt32LE(offset + 14);
        if (serial === undefined) serial = pageSerial;
        if (pageSerial === serial) {
            const granule = Number(data.readBigInt64LE(offset + 6));
            if (granule >= 0) lastGranule = granule;
            if (!sampleRate) {
                const head = data.subarray(page.headerEnd, Math.min(page.next, page.headerEnd + 64));
                if (head.toString('latin1', 0, 8) === 'OpusHead' && head.length >= 19) {
                    // Opus granules always use 48 kHz, regardless of the input sample rate.
                    sampleRate = 48000;
                    preSkip = head.readUInt16LE(10);
                }
                else if (head[0] === 1 && head.toString('latin1', 1, 7) === 'vorbis') {
                    sampleRate = head.length >= 16 ? head.readUInt32LE(12) : undefined;
                }
                else if (head.toString('latin1', 0, 4) === 'fLaC') {
                    const info = readVorbisComment(head);
                    sampleRate = info?.sampleRate;
                }
            }
        }
        offset = page.next;
    }
    if (sampleRate && lastGranule !== undefined && lastGranule > preSkip) {
        return (lastGranule - preSkip) / sampleRate;
    }
    return undefined;
};
const probeMp4Duration = (data) => {
    let offset = 0;
    let moov;
    while (offset + 8 <= data.length) {
        const size = data.readUInt32BE(offset);
        const type = data.toString('latin1', offset + 4, offset + 8);
        if (size < 8 || offset + size > data.length) break;
        if (type === 'moov') { moov = { start: offset + 8, end: offset + size }; break; }
        offset += size;
    }
    if (!moov) return undefined;
    const scan = (start, end, wanted, depth = 0) => {
        if (depth > 6) return undefined;
        for (let pos = start; pos + 8 <= end;) {
            const size = data.readUInt32BE(pos);
            const type = data.toString('latin1', pos + 4, pos + 8);
            if (size < 8 || pos + size > end) break;
            if (wanted.includes(type)) return { type, start: pos + 8, end: pos + size };
            if (type === 'trak' || type === 'mdia' || type === 'minf' || type === 'stbl' || type === 'edts') {
                const found = scan(pos + 8, pos + size, wanted, depth + 1);
                if (found) return found;
            }
            pos += size;
        }
        return undefined;
    };
    const mvhd = scan(moov.start, moov.end, ['mvhd']);
    if (mvhd) {
        const version = data[mvhd.start];
        const timescaleOffset = mvhd.start + (version === 1 ? 20 : 12);
        const durationOffset = mvhd.start + (version === 1 ? 24 : 16);
        const timescale = data.readUInt32BE(timescaleOffset);
        const duration = version === 1 ? Number(data.readBigUInt64BE(durationOffset)) : data.readUInt32BE(durationOffset);
        if (timescale > 0 && duration > 0) return Math.ceil(duration / timescale);
    }
    return undefined;
};
const probeMp3Duration = (data) => {
    let offset = 0;
    let frames = 0;
    let samples = 0;
    while (offset + 4 <= data.length && frames++ < 65536) {
        if (data[offset] !== 0xff || (data[offset + 1] & 0xe0) !== 0xe0) { offset++; continue; }
        const versionBits = (data[offset + 1] >> 3) & 3;
        const layerBits = (data[offset + 1] >> 1) & 3;
        const bitrateIndex = (data[offset + 2] >> 4) & 15;
        const sampleRateIndex = (data[offset + 2] >> 2) & 3;
        const rates = [44100, 48000, 32000];
        const sampleRate = rates[sampleRateIndex];
        if (versionBits === 3 || layerBits !== 1 || !sampleRate || bitrateIndex === 15) { offset++; continue; }
        const bitrateTable = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
        const bitrate = bitrateTable[bitrateIndex] * 1000;
        const padding = (data[offset + 2] >> 1) & 1;
        const frameLength = Math.floor(144 * bitrate / sampleRate) + padding;
        if (frameLength <= 4) { offset++; continue; }
        samples += 1152;
        offset += frameLength;
    }
    return samples > 0 ? samples / 44100 : undefined;
};
const probeWavDuration = (data) => {
    if (data.toString('latin1', 0, 4) !== 'RIFF' || data.toString('latin1', 8, 12) !== 'WAVE') return undefined;
    let offset = 12;
    let sampleRate;
    let byteRate;
    let dataSize;
    while (offset + 8 <= data.length) {
        const id = data.toString('latin1', offset, offset + 4);
        const size = data.readUInt32LE(offset + 4);
        if (offset + 8 + size > data.length) break;
        if (id === 'fmt ') {
            sampleRate = data.readUInt32LE(offset + 12);
            byteRate = data.readUInt32LE(offset + 16);
        }
        else if (id === 'data') {
            dataSize = size;
            break;
        }
        offset += 8 + size + (size % 2);
    }
    return byteRate > 0 && dataSize > 0 ? dataSize / byteRate : undefined;
};
const probeAudioDuration = (data) => {
    if (data.length < 16) return undefined;
    const ogg = probeOggDuration(data);
    if (ogg !== undefined) return ogg;
    const mp4 = probeMp4Duration(data);
    if (mp4 !== undefined) return mp4;
    const wav = probeWavDuration(data);
    if (wav !== undefined) return wav;
    return probeMp3Duration(data);
};

/** Reads duration and display size of an MP4/MOV video from its boxes, without ffmpeg. */
export async function getVideoMetadata(filePath) {
    const file = await fs.open(filePath, 'r');
    try {
        const data = await fs.readFile(filePath);
        const moov = readMp4Boxes(data, 0, data.length).find(box => box.type === 'moov');
        if (!moov) return undefined;
        const moovChildren = readMp4Boxes(data, moov.start, moov.end);
        const metadata = {};
        const mvhd = moovChildren.find(box => box.type === 'mvhd');
        if (mvhd) {
            const version = data[mvhd.start];
            const timescale = data.readUInt32BE(mvhd.start + (version === 1 ? 20 : 12));
            const duration = version === 1
                ? Number(data.readBigUInt64BE(mvhd.start + 24))
                : data.readUInt32BE(mvhd.start + 16);
            if (timescale > 0 && duration > 0) {
                metadata.seconds = Math.ceil(duration / timescale);
            }
        }
        for (const trak of moovChildren.filter(box => box.type === 'trak')) {
            const trakChildren = readMp4Boxes(data, trak.start, trak.end);
            const mdia = trakChildren.find(box => box.type === 'mdia');
            const hdlr = mdia && readMp4Boxes(data, mdia.start, mdia.end).find(box => box.type === 'hdlr');
            const tkhd = trakChildren.find(box => box.type === 'tkhd');
            if (!hdlr || !tkhd) continue;
            if (data.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'vide') continue;
            const isV1 = data[tkhd.start] === 1;
            const matrixOffset = tkhd.start + (isV1 ? 52 : 40);
            if ((data[tkhd.start] !== 0 && !isV1) || trak.end < matrixOffset + 44) continue;
            const width = Math.round(data.readUInt32BE(matrixOffset + 36) / 0x10000);
            const height = Math.round(data.readUInt32BE(matrixOffset + 40) / 0x10000);
            if (!width || !height) continue;
            const isRotated = data.readInt32BE(matrixOffset) === 0 && data.readInt32BE(matrixOffset + 4) !== 0 && data.readInt32BE(matrixOffset + 16) !== 0;
            metadata.width = isRotated ? height : width;
            metadata.height = isRotated ? width : height;
            break;
        }
        return metadata.seconds || metadata.width || metadata.height ? metadata : undefined;
    }
    finally {
        await file.close();
    }
}

const readMp4Boxes = (data, start, end) => {
    const boxes = [];
    let offset = start;
    while (offset + 8 <= end) {
        let size = data.readUInt32BE(offset);
        let headerSize = 8;
        if (size === 1) {
            size = Number(data.readBigUInt64BE(offset + 8));
            headerSize = 16;
        }
        else if (size === 0) {
            size = end - offset;
        }
        if (size < headerSize || offset + size > end) break;
        boxes.push({ type: data.toString('latin1', offset + 4, offset + 8), start: offset + headerSize, end: offset + size });
        offset += size;
    }
    return boxes;
};

/** gets the SHA256 of the given media message */
export const mediaMessageSHA256B64 = (message) => {
    const media = Object.values(message)[0];
    return media?.fileSha256 && Buffer.from(media.fileSha256).toString('base64');
};
export async function getAudioDuration(buffer) {
    // Dependency-free duration probing for the formats Baileys produces.
    const bytes = Buffer.isBuffer(buffer)
        ? buffer
        : typeof buffer === 'string'
            ? await fs.readFile(buffer)
            : await toBuffer(buffer);
    const probed = probeAudioDuration(bytes);
    if (probed !== undefined) {
        return probed;
    }
    return undefined;
}
/**
  referenced from and modifying https://github.com/wppconnect-team/wa-js/blob/main/src/chat/functions/prepareAudioWaveform.ts
 */
export async function getAudioWaveform(buffer, logger) {
    try {
        // @ts-ignore
        const { default: decoder } = await import('audio-decode');
        let audioData;
        if (Buffer.isBuffer(buffer)) {
            audioData = buffer;
        }
        else if (typeof buffer === 'string') {
            const rStream = createReadStream(buffer);
            audioData = await toBuffer(rStream);
        }
        else {
            audioData = await toBuffer(buffer);
        }
        const audioBuffer = await decoder(audioData);
        const rawData = audioBuffer.getChannelData(0); // We only need to work with one channel of data
        const samples = 64; // Number of samples we want to have in our final data set
        const blockSize = Math.floor(rawData.length / samples); // the number of samples in each subdivision
        const filteredData = [];
        for (let i = 0; i < samples; i++) {
            const blockStart = blockSize * i; // the location of the first sample in the block
            let sum = 0;
            for (let j = 0; j < blockSize; j++) {
                sum = sum + Math.abs(rawData[blockStart + j]); // find the sum of all the samples in the block
            }
            filteredData.push(sum / blockSize); // divide the sum by the block size to get the average
        }
        // This guarantees that the largest data point will be set to 1, and the rest of the data will scale proportionally.
        const multiplier = Math.pow(Math.max(...filteredData), -1);
        const normalizedData = filteredData.map(n => n * multiplier);
        // Generate waveform like WhatsApp
        const waveform = new Uint8Array(normalizedData.map(n => Math.floor(100 * n)));
        return waveform;
    }
    catch (e) {
        logger?.debug('Failed to generate waveform: ' + e);
    }
}
export const toReadable = (buffer) => {
    const readable = new Readable({ read: () => { } });
    readable.push(buffer);
    readable.push(null);
    return readable;
};
export const toBuffer = async (stream, { maxBytes = 0 } = {}) => {
    const chunks = [];
    let total = 0;
    try {
        for await (const chunk of stream) {
            total += chunk.length;
            if (maxBytes > 0 && total > maxBytes) {
                const error = new Error(`stream exceeds the ${maxBytes} byte limit`);
                error.statusCode = 413;
                throw error;
            }
            chunks.push(chunk);
        }
        return Buffer.concat(chunks);
    }
    finally {
        stream.destroy?.();
    }
};
export const getStream = async (item, opts) => {
    if (Buffer.isBuffer(item)) {
        return { stream: toReadable(item), type: 'buffer' };
    }
    // A bare path or URL string is accepted, and the reason is the error it used to produce. The
    // contract below is `Buffer | { stream } | { url }`, so `'stream' in item` throws on a string —
    // and it throws with the path interpolated:
    //
    //   TypeError: Cannot use 'in' operator to search for 'stream' in /tmp/8cktb7o7x.webp
    //
    // Measured on a production fleet, 2026-10-10: five of those under [SEND_STICKER]. The message
    // names a file, so it reads as a missing or unreadable one, while the real fault is the SHAPE of
    // the argument — and the file was perfectly readable: `createReadStream(item.url)` at the end of
    // this function handles exactly that string. Widening here costs nothing and removes the whole
    // class, for every caller rather than the one that was caught.
    if (typeof item === 'string') {
        item = { url: item };
    }
    if (!item || typeof item !== 'object') {
        throw new Boom(`media source must be a Buffer, a string, { stream } or { url }, got ${item === null ? 'null' : typeof item}`);
    }
    if ('stream' in item) {
        return { stream: item.stream, type: 'readable' };
    }
    // Named rather than left to throw "Cannot read properties of undefined (reading 'toString')",
    // which says nothing about which field is missing.
    if (item.url === undefined || item.url === null) {
        throw new Boom('media source object has neither `stream` nor `url`');
    }
    const urlStr = item.url.toString().trim();
    if (urlStr.toLowerCase().startsWith('data:')) {
        const buffer = Buffer.from(urlStr.split(',')[1], 'base64');
        return { stream: toReadable(buffer), type: 'buffer' };
    }
    if (/^https?:\/\//i.test(urlStr)) {
        return { stream: await getHttpStream(urlStr, opts), type: 'remote' };
    }
    return { stream: createReadStream(urlStr), type: 'file' };
};
/** generates a thumbnail for a given media, if required */
export async function generateThumbnail(file, mediaType, options) {
    let thumbnail;
    let originalImageDimensions;
    let duration;
    if (mediaType === 'image') {
        const { buffer, original } = await extractImageThumb(file);
        thumbnail = buffer.toString('base64');
        if (original.width && original.height) {
            originalImageDimensions = {
                width: original.width,
                height: original.height
            };
        }
    }
    else if (mediaType === 'video') {
        try {
            const buff = await extractVideoThumbAtMaxEdge(file, '00:00:00', 480);
            thumbnail = buff.toString('base64');
        }
        catch (err) {
            options.logger?.debug('could not generate video thumb: ' + err);
        }
        try {
            const info = await probeVideo(file);
            if (info.width && info.height) {
                originalImageDimensions = {
                    width: info.width,
                    height: info.height
                };
            }
            duration = info.duration;
        }
        catch (err) {
            options.logger?.debug('could not probe video: ' + err);
        }
    }
    return {
        thumbnail,
        originalImageDimensions,
        duration
    };
}
export const getHttpStream = async (url, options = {}) => {
    const response = await fetch(url.toString(), {
        dispatcher: options.dispatcher,
        method: 'GET',
        headers: options.headers,
        signal: options.signal
    });
    if (!response.ok) {
        if (response.body instanceof Readable) {
            response.body.destroy();
        }
        else {
            await response.body?.cancel().catch(() => { });
        }
        throw new Boom(`Failed to fetch stream from ${url}`, { statusCode: response.status, data: { url } });
    }
    // @ts-ignore Node18+ Readable.fromWeb exists
    return response.body instanceof Readable ? response.body : Readable.fromWeb(response.body);
};
const SIDECAR_CHUNK_SIZE = 65536;
const SIDECAR_HMAC_SIZE = 10;
const SIDECAR_IV_SIZE = 16;
const CONTAINER_SCAN_MAX_BYTES = 1024;
const SIDECAR_MEDIA_TYPES = new Set(['video', 'audio', 'ptt', 'gif']);
const readU32 = (bytes, offset) => ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
/**
 * Walks the top-level ISO-BMFF boxes (mp4/mov/3gp/m4a) in the leading bytes. A file is
 * streamable only when `moov` precedes `mdat`; advertising a non-faststart mp4 as seekable
 * (by attaching a sidecar) makes the recipient's player fail instead of falling back to a
 * plain download. Non-ISO-BMFF payloads (ogg/opus voice notes) are streamable.
 * Returns true / false, or null while `head` is too short to decide.
 */
export const scanStreamable = (head) => {
    if (head.length < 8) {
        return null;
    }
    if (readU32(head, 4) !== 0x66747970 /* ftyp */) {
        return true;
    }
    let offset = 0;
    while (offset + 8 <= head.length) {
        const type = readU32(head, offset + 4);
        if (type === 0x6d6f6f76 /* moov */) {
            return true;
        }
        if (type === 0x6d646174 /* mdat */) {
            return false;
        }
        let size = readU32(head, offset);
        let headerSize = 8;
        if (size === 1) {
            if (offset + 16 > head.length) {
                return null;
            }
            if (readU32(head, offset + 8) !== 0) {
                return true;
            }
            size = readU32(head, offset + 12);
            headerSize = 16;
        }
        else if (size === 0) {
            return true;
        }
        if (size < headerSize) {
            return true;
        }
        offset += size;
        if (offset > CONTAINER_SCAN_MAX_BYTES) {
            return true;
        }
    }
    return offset > CONTAINER_SCAN_MAX_BYTES ? true : null;
};
/**
 * Streaming sidecar as WhatsApp Web builds it: HMAC-SHA256(macKey) truncated to 10 bytes over
 * each 64 KiB window of iv+ciphertext+mac, with the last 16 bytes of the previous window
 * prepended, so the recipient can verify and play a range without the whole file.
 */
class SidecarAccumulator {
    constructor(macKey) {
        this.macKey = macKey;
        this.window = Buffer.alloc(SIDECAR_IV_SIZE + SIDECAR_CHUNK_SIZE);
        this.windowOffset = 0;
        this.totalPushed = 0;
        this.nextChunkStart = 0;
        this.digests = [];
    }
    push(data) {
        let srcOffset = 0;
        while (srcOffset < data.length) {
            const windowEnd = this.nextChunkStart + SIDECAR_IV_SIZE + SIDECAR_CHUNK_SIZE;
            const toCopy = Math.min(windowEnd - this.totalPushed, data.length - srcOffset);
            this.window.set(data.subarray(srcOffset, srcOffset + toCopy), this.windowOffset);
            this.windowOffset += toCopy;
            this.totalPushed += toCopy;
            srcOffset += toCopy;
            if (this.totalPushed === windowEnd) {
                this.flushChunk();
            }
        }
    }
    finish() {
        if (this.windowOffset > 0) {
            this.flushChunk();
        }
        return Buffer.concat(this.digests);
    }
    flushChunk() {
        const digest = Crypto.createHmac('sha256', this.macKey).update(this.window.subarray(0, this.windowOffset)).digest();
        this.digests.push(digest.subarray(0, SIDECAR_HMAC_SIZE));
        this.nextChunkStart += SIDECAR_CHUNK_SIZE;
        this.window.copyWithin(0, this.windowOffset - SIDECAR_IV_SIZE, this.windowOffset);
        this.windowOffset = SIDECAR_IV_SIZE;
    }
}
export const encryptedStream = async (media, mediaType, { logger, saveOriginalFileIfRequired, opts, mediaKey: givenMediaKey } = {}, hkdfInfo) => {
    const { stream, type } = await getStream(media, opts);
    logger?.debug('fetched media stream');
    // sticker-pack thumbnails must reuse the pack's key, the message carries only that one
    const mediaKey = givenMediaKey ?? Crypto.randomBytes(32);
    const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, mediaType, hkdfInfo);
    const encFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-enc');
    const encFileWriteStream = createWriteStream(encFilePath);
    let originalFileStream;
    let originalFilePath;
    if (saveOriginalFileIfRequired) {
        originalFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-original');
        originalFileStream = createWriteStream(originalFilePath);
    }
    let fileLength = 0;
    const aes = Crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
    const hmac = Crypto.createHmac('sha256', macKey).update(iv);
    const sha256Plain = Crypto.createHash('sha256');
    const sha256Enc = Crypto.createHash('sha256');
    const sidecar = SIDECAR_MEDIA_TYPES.has(mediaType) ? new SidecarAccumulator(macKey) : undefined;
    sidecar?.push(iv);
    let streamableVerdict = sidecar ? null : false;
    let head = Buffer.alloc(0);
    const onChunk = async (buff) => {
        sha256Enc.update(buff);
        hmac.update(buff);
        sidecar?.push(buff);
        // Handle backpressure: if write returns false, wait for drain
        if (!encFileWriteStream.write(buff)) {
            await once(encFileWriteStream, 'drain');
        }
    };
    try {
        for await (const data of stream) {
            fileLength += data.length;
            if (type === 'remote' &&
                opts?.maxContentLength &&
                fileLength > opts.maxContentLength) {
                throw new Boom(`content length exceeded when encrypting "${type}"`, {
                    data: { media, type }
                });
            }
            if (originalFileStream) {
                if (!originalFileStream.write(data)) {
                    await once(originalFileStream, 'drain');
                }
            }
            sha256Plain.update(data);
            if (streamableVerdict === null) {
                head = Buffer.concat([head, data]);
                streamableVerdict = scanStreamable(head);
                if (streamableVerdict === null && head.length > CONTAINER_SCAN_MAX_BYTES) {
                    streamableVerdict = true;
                }
            }
            await onChunk(aes.update(data));
        }
        await onChunk(aes.final());
        const mac = hmac.digest().slice(0, 10);
        sha256Enc.update(mac);
        sidecar?.push(mac);
        // a non-faststart mp4 (mdat before moov) must not advertise seekability
        const streamingSidecar = sidecar && streamableVerdict !== false ? sidecar.finish() : undefined;
        const fileSha256 = sha256Plain.digest();
        const fileEncSha256 = sha256Enc.digest();
        encFileWriteStream.write(mac);
        const encFinishPromise = once(encFileWriteStream, 'finish');
        const originalFinishPromise = originalFileStream ? once(originalFileStream, 'finish') : Promise.resolve();
        encFileWriteStream.end();
        originalFileStream?.end?.();
        stream.destroy();
        // Wait for write streams to fully flush to disk
        // This helps reduce memory pressure by allowing OS to release buffers
        await encFinishPromise;
        await originalFinishPromise;
        logger?.debug('encrypted data successfully');
        return {
            mediaKey,
            originalFilePath,
            encFilePath,
            mac,
            fileEncSha256,
            fileSha256,
            fileLength,
            streamingSidecar
        };
    }
    catch (error) {
        // destroy all streams with error
        encFileWriteStream.destroy();
        originalFileStream?.destroy?.();
        aes.destroy();
        hmac.destroy();
        sha256Plain.destroy();
        sha256Enc.destroy();
        stream.destroy();
        try {
            await fs.unlink(encFilePath);
            if (originalFilePath) {
                await fs.unlink(originalFilePath);
            }
        }
        catch (err) {
            logger?.error({ err }, 'failed deleting tmp files');
        }
        throw error;
    }
};
export const DEF_MEDIA_HOST = 'mmg.whatsapp.net';
const PLACEHOLDER_MEDIA_HOST = 'a.whatsapp.net';
const AES_CHUNK_SIZE = 16;
export const getUrlFromDirectPath = (directPath, host = DEF_MEDIA_HOST) => `https://${host}${directPath}`;
const extractHost = (url) => {
    if (!url)
        return undefined;
    try {
        const host = new URL(url).host;
        return host === PLACEHOLDER_MEDIA_HOST ? undefined : host;
    }
    catch {
        return undefined;
    }
};
export const downloadContentFromMessage = async ({ mediaKey, directPath, url }, type, opts = {}) => {
    // Fallback host: explicit opt > host parsed from `url` > DEF_MEDIA_HOST.
    // Lets us honor a non-default host carried by the proto without forcing callers to thread it through.
    const fallbackHost = opts.host ?? extractHost(url);
    const downloadUrl = directPath ? getUrlFromDirectPath(directPath, fallbackHost) : url;
    if (!downloadUrl) {
        throw new Boom('No valid media URL or directPath present in message', { statusCode: 400 });
    }
    const keys = await getMediaKeys(mediaKey, type);
    return downloadEncryptedContent(downloadUrl, keys, opts);
};
/**
 * Authenticates the complete iv+ciphertext against its trailing 10-byte HMAC before
 * returning plaintext. Downloads are spooled to a private temporary file, keeping
 * memory bounded. Ranges use an inclusive startByte and exclusive endByte and are
 * sliced after full authentication; they still download the complete media.
 * Consume or destroy the returned stream to remove its temporary file.
 * */
export const downloadEncryptedContent = async (downloadUrl, { cipherKey, iv, macKey }, { startByte = 0, endByte, options } = {}) => {
    if (!macKey) {
        throw new Boom('Media MAC key is required', { statusCode: 400 });
    }
    if (!Number.isSafeInteger(startByte) || startByte < 0 ||
        (endByte !== undefined && (!Number.isSafeInteger(endByte) || endByte < startByte))) {
        throw new Boom('Invalid media byte range', { statusCode: 400 });
    }
    const headers = new Headers(options?.headers);
    headers.set('Origin', DEFAULT_ORIGIN);
    // A caller-supplied Range would prevent verification of the full-file MAC.
    headers.delete('Range');
    let fetched;
    let tempDirectory;
    let filePath;
    const cleanup = async () => {
        if (filePath) {
            await fs.rm(filePath, { force: true });
        }
        if (tempDirectory) {
            await fs.rmdir(tempDirectory);
        }
    };
    try {
        tempDirectory = await fs.mkdtemp(join(getTmpFilesDirectory(), 'baileys-media-'));
        filePath = join(tempDirectory, 'media');
        fetched = await getHttpStream(downloadUrl, { ...options, headers });
        const hmac = Crypto.createHmac('sha256', macKey).update(iv);
        let trailingMac = Buffer.alloc(0);
        let ciphertextLength = 0;
        const authenticate = new Transform({
            transform(chunk, _, callback) {
                const data = Buffer.concat([trailingMac, chunk]);
                const length = Math.max(data.length - 10, 0);
                trailingMac = data.subarray(length);
                const ciphertext = data.subarray(0, length);
                ciphertextLength += length;
                hmac.update(ciphertext);
                callback(null, ciphertext);
            },
            flush(callback) {
                if (trailingMac.length !== 10 || ciphertextLength === 0 || ciphertextLength % AES_CHUNK_SIZE !== 0) {
                    callback(new Boom('Invalid or truncated media payload', { statusCode: 400 }));
                }
                else if (!Crypto.timingSafeEqual(hmac.digest().subarray(0, 10), trailingMac)) {
                    callback(new Boom('Media MAC verification failed', { statusCode: 400 }));
                }
                else {
                    callback();
                }
            }
        });
        await pipeline(fetched, authenticate, Crypto.createDecipheriv('aes-256-cbc', cipherKey, iv),
            createWriteStream(filePath, { flags: 'wx', mode: 0o600 }), { signal: options?.signal });
        const { size } = await fs.stat(filePath);
        const end = Math.min(endByte ?? size, size);
        if (startByte >= end) {
            await cleanup();
            return Readable.from([]);
        }
        const output = createReadStream(filePath, { start: startByte, end: end - 1, signal: options?.signal });
        output.once('close', () => {
            void cleanup().catch(() => { });
        });
        return output;
    }
    catch (error) {
        fetched?.destroy();
        await cleanup().catch(() => { });
        throw error;
    }
};
export function extensionForMediaMessage(message) {
    const getExtension = (mimetype) => mimetype.split(';')[0]?.split('/')[1];
    const type = Object.keys(message)[0];
    let extension;
    if (type === 'locationMessage' || type === 'liveLocationMessage' || type === 'productMessage') {
        extension = '.jpeg';
    }
    else {
        const messageContent = message[type];
        extension = getExtension(messageContent.mimetype);
    }
    return extension;
}
const isNodeRuntime = () => {
    return (typeof process !== 'undefined' &&
        process.versions?.node !== null &&
        typeof process.versions.bun === 'undefined' &&
        typeof globalThis.Deno === 'undefined');
};
export const uploadWithNodeHttp = async ({ url, filePath, headers, timeoutMs, agent }, redirectCount = 0) => {
    if (redirectCount > 5) {
        throw new Error('Too many redirects');
    }
    const parsedUrl = new URL(url);
    const httpModule = parsedUrl.protocol === 'https:' ? await import('https') : await import('http');
    const fileStats = await fs.stat(filePath);
    const fileSize = fileStats.size;
    return new Promise((resolve, reject) => {
        let settled = false;
        let req;
        const stream = createReadStream(filePath);
        const finish = (callback, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            callback(value);
        };
        const fail = error => finish(reject, error);
        const timer = setTimeout(() => {
            stream.destroy();
            req?.destroy();
            fail(new Boom('Media upload timed out', { statusCode: 408 }));
        }, Math.max(1, timeoutMs || 60000));
        timer.unref?.();
        try {
            req = httpModule.request({
                hostname: parsedUrl.hostname,
                port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
                path: parsedUrl.pathname + parsedUrl.search,
                method: 'POST',
                headers: {
                    ...headers,
                    'Content-Length': fileSize
                },
                agent,
                timeout: timeoutMs
            }, res => {
                if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    const newUrl = new URL(res.headers.location, url).toString();
                    uploadWithNodeHttp({
                        url: newUrl,
                        filePath,
                        headers,
                        timeoutMs,
                        agent
                    }, redirectCount + 1).then(value => finish(resolve, value), fail);
                    return;
                }
                let body = '';
                res.on('data', chunk => (body += chunk));
                res.on('end', () => {
                    if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
                        fail(new Boom(`Media upload HTTP ${res.statusCode}`, { statusCode: res.statusCode, data: { body: body.slice(0, 512) } }));
                        return;
                    }
                    try {
                        const json = JSON.parse(body);
                        finish(resolve, json);
                    }
                    catch {
                        fail(new Boom('Media upload returned an invalid response', { statusCode: res.statusCode || 502, data: { body: body.slice(0, 512) } }));
                    }
                });
                res.on('error', fail);
            });
            req.on('error', fail);
            req.on('timeout', () => {
                req.destroy();
                fail(new Boom('Media upload timed out', { statusCode: 408 }));
            });
            stream.on('error', fail);
            stream.pipe(req);
        }
        catch (error) {
            fail(error);
        }
    });
};
const uploadWithFetch = async ({ url, filePath, headers, timeoutMs, agent }) => {
    // Convert Node.js Readable to Web ReadableStream
    const nodeStream = createReadStream(filePath);
    const webStream = Readable.toWeb(nodeStream);
    // Native fetch only accepts Undici-style dispatchers, not generic https Agents.
    const dispatcher = typeof agent?.dispatch === 'function' ? agent : undefined;
    const response = await fetch(url, {
        ...(dispatcher ? { dispatcher } : {}),
        method: 'POST',
        body: webStream,
        headers,
        duplex: 'half',
        signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
    });
    try {
        if (!response.ok) {
            const body = await response.text().catch(() => '');
            throw new Boom(`Media upload HTTP ${response.status}`, { statusCode: response.status, data: { body: body.slice(0, 512) } });
        }
        return (await response.json());
    }
    catch (error) {
        if (error?.isBoom) throw error;
        throw new Boom('Media upload returned an invalid response', { statusCode: 502, data: { cause: error?.message } });
    }
};
/**
 * Uploads media to WhatsApp servers.
 *
 * ## Why we have two upload implementations:
 *
 * Node.js's native `fetch` (powered by undici) has a known bug where it buffers
 * the entire request body in memory before sending, even when using streams.
 * This causes memory issues with large files (e.g., 1GB file = 1GB+ memory usage).
 * See: https://github.com/nodejs/undici/issues/4058
 *
 * Other runtimes (Bun, Deno, browsers) correctly stream the request body without
 * buffering, so we can use the web-standard Fetch API there.
 *
 * ## Future considerations:
 * Once the undici bug is fixed, we can simplify this to use only the Fetch API
 * across all runtimes. Monitor the GitHub issue for updates.
 */
const uploadMedia = async (params, logger) => {
    if (isNodeRuntime()) {
        logger?.debug('Using Node.js https module for upload (avoids undici buffering bug)');
        return uploadWithNodeHttp(params);
    }
    else {
        logger?.debug('Using web-standard Fetch API for upload');
        return uploadWithFetch(params);
    }
};
export const getWAUploadToServer = ({ customUploadHosts, fetchAgent, logger, options }, refreshMediaConn) => {
    return async (filePath, { mediaType, fileEncSha256B64, timeoutMs, newsletter }) => {
        const uploadTimeoutMs = timeoutMs === undefined ? 60000 : timeoutMs;
        // send a query JSON to obtain the url & auth token to upload our media
        const MAX_UPLOAD_RETRIES = 3;
        for (let attempt = 1; attempt <= MAX_UPLOAD_RETRIES; attempt++) {
            let uploadInfo = await refreshMediaConn(attempt > 1);
            let urls;
            const hosts = [...customUploadHosts, ...uploadInfo.hosts];
            fileEncSha256B64 = encodeBase64EncodedStringForUpload(fileEncSha256B64);
            const customHeaders = (() => {
                const hdrs = options?.headers;
                if (!hdrs)
                    return {};
                return Array.isArray(hdrs) ? Object.fromEntries(hdrs) : hdrs;
            })();
            const headers = {
                ...customHeaders,
                'Content-Type': 'application/octet-stream',
                Origin: DEFAULT_ORIGIN
            };
            let lastError;
            for (const { hostname } of hosts) {
                logger.debug(`uploading to "${hostname}"`);
                const auth = encodeURIComponent(uploadInfo.auth);
                const mediaPathMap = newsletter ? NEWSLETTER_MEDIA_PATH_MAP : MEDIA_PATH_MAP;
                const serverThumb = newsletter && (mediaType === 'image' || mediaType === 'video') ? '&server_thumb_gen=1' : '';
                const url = `https://${hostname}${mediaPathMap[mediaType]}/${fileEncSha256B64}?auth=${auth}&token=${fileEncSha256B64}${serverThumb}`;
                let result;
                try {
                    result = await uploadMedia({
                        url,
                        filePath,
                        headers,
                        timeoutMs: uploadTimeoutMs,
                        agent: fetchAgent
                    }, logger);
                    if (result?.url || result?.direct_path) {
                        urls = {
                            mediaUrl: result.url,
                            directPath: result.direct_path,
                            meta_hmac: result.meta_hmac,
                            fbid: result.fbid,
                            ts: result.ts,
                            thumbnailDirectPath: result.thumbnail_info?.thumbnail_direct_path,
                            thumbnailSha256: result.thumbnail_info?.thumbnail_sha256
                        };
                        break;
                    }
                    lastError = new Boom('Media upload returned no media URL or direct path', { statusCode: 502, data: { result, hostname } });
                    logger.warn({ uploadResult: result, hostname }, 'Media upload returned no URL, trying the next host');
                }
                catch (error) {
                    lastError = error;
                    const isLast = hostname === hosts[hosts.length - 1]?.hostname;
                    logger.warn({ trace: error?.stack, uploadResult: result }, `Error in uploading to ${hostname} ${isLast ? '' : ', retrying...'}`);
                }
            }
            if (!urls) {
                if (attempt < MAX_UPLOAD_RETRIES) {
                    logger.warn(`Media upload failed on all hosts, refreshing media connection (${attempt}/${MAX_UPLOAD_RETRIES})...`);
                    await new Promise(r => setTimeout(r, 2000));
                    continue;
                }
                logger.error({ error: lastError }, `Media upload failed on all hosts after ${MAX_UPLOAD_RETRIES} attempts`);
                throw lastError || new Boom('Media upload failed on all hosts', { statusCode: 502 });
            }
            return urls;
        }
    };
};
const getMediaRetryKey = (mediaKey) => {
    return hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' });
};
/**
 * Generate a binary node that will request the phone to re-upload the media & return the newly uploaded URL
 */
export const encryptMediaRetryRequest = (key, mediaKey, meId) => {
    const recp = { stanzaId: key.id };
    const recpBuffer = proto.ServerErrorReceipt.encode(recp).finish();
    const iv = Crypto.randomBytes(12);
    const retryKey = getMediaRetryKey(mediaKey);
    const ciphertext = aesEncryptGCM(recpBuffer, retryKey, iv, Buffer.from(key.id));
    const req = {
        tag: 'receipt',
        attrs: {
            id: key.id,
            to: jidNormalizedUser(meId),
            type: 'server-error'
        },
        content: [
            // this encrypt node is actually pretty useless
            // the media is returned even without this node
            // keeping it here to maintain parity with WA Web
            {
                tag: 'encrypt',
                attrs: {},
                content: [
                    { tag: 'enc_p', attrs: {}, content: ciphertext },
                    { tag: 'enc_iv', attrs: {}, content: iv }
                ]
            },
            {
                tag: 'rmr',
                attrs: {
                    jid: key.remoteJid,
                    from_me: (!!key.fromMe).toString(),
                    // @ts-ignore
                    participant: key.participant || undefined
                }
            }
        ]
    };
    return req;
};
export const decodeMediaRetryNode = (node) => {
    const rmrNode = getBinaryNodeChild(node, 'rmr');
    const event = {
        key: {
            id: node.attrs.id,
            remoteJid: rmrNode.attrs.jid,
            fromMe: rmrNode.attrs.from_me === 'true',
            participant: rmrNode.attrs.participant
        }
    };
    const errorNode = getBinaryNodeChild(node, 'error');
    if (errorNode) {
        const errorCode = +errorNode.attrs.code;
        event.error = new Boom(`Failed to re-upload media (${errorCode})`, {
            data: errorNode.attrs,
            statusCode: getStatusCodeForMediaRetry(errorCode)
        });
    }
    else {
        const encryptedInfoNode = getBinaryNodeChild(node, 'encrypt');
        const ciphertext = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_p');
        const iv = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_iv');
        if (ciphertext && iv) {
            event.media = { ciphertext, iv };
        }
        else {
            event.error = new Boom('Failed to re-upload media (missing ciphertext)', { statusCode: 404 });
        }
    }
    return event;
};
export const decryptMediaRetryData = ({ ciphertext, iv }, mediaKey, msgId) => {
    const retryKey = getMediaRetryKey(mediaKey);
    const plaintext = aesDecryptGCM(ciphertext, retryKey, iv, Buffer.from(msgId));
    return proto.MediaRetryNotification.decode(plaintext);
};
export const getStatusCodeForMediaRetry = (code) => MEDIA_RETRY_STATUS_MAP[code];
const MEDIA_RETRY_STATUS_MAP = {
    [proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
    [proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
    [proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
    [proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418
};
//# sourceMappingURL=messages-media.js.map
