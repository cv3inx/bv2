import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getWAUploadToServer, uploadWithNodeHttp } from '../lib/Utils/messages-media.js';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

test('Node media upload reports HTTP failures instead of returning undefined', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bv2-upload-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const filePath = join(dir, 'image');
    await writeFile(filePath, 'image-bytes');
    const server = http.createServer((req, res) => {
        req.resume();
        res.writeHead(403, { 'Content-Type': 'text/html' });
        res.end('<html>forbidden</html>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const { port } = server.address();
    await assert.rejects(uploadWithNodeHttp({ url: `http://127.0.0.1:${port}/upload`, filePath, headers: {}, timeoutMs: 1000 }), error => {
        assert.equal(error.output.statusCode, 403);
        assert.match(error.data.body, /forbidden/);
        return true;
    });
});

test('media upload tries every host before failing with the real error', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bv2-upload-hosts-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const filePath = join(dir, 'image');
    await writeFile(filePath, 'image-bytes');
    const hits = [];
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', key, '-out', cert, '-days', '1'], { stdio: 'ignore' });
    const server = https.createServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
        hits.push(req.url);
        req.resume();
        res.writeHead(503, { 'Content-Type': 'text/html' });
        res.end('unavailable');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const { port } = server.address();
    let refresh = 0;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    t.after(() => { process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1'; });
    const upload = getWAUploadToServer({ customUploadHosts: [], logger, options: {} }, async force => {
        if (force) refresh++;
        return { hosts: [{ hostname: `127.0.0.1:${port}` }, { hostname: `127.0.0.1:${port}` }], auth: 'auth' };
    });
    const failure = await upload(filePath, { mediaType: 'image', fileEncSha256B64: Buffer.from('x').toString('base64'), timeoutMs: 1000 }).catch(error => error);
    assert.equal(failure.output?.statusCode || failure.code, 503, String(failure));
    assert.equal(hits.length, 6, 'two hosts are tried on each of three attempts');
    assert.equal(refresh, 2, 'media connection refreshes between attempts, not between hosts');
});
