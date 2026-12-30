// Runs a copy of the real server in a temp directory and probes GET /download/:filename.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let root, app, port, server;

const freePort = () => new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject);
    s.listen(0, '127.0.0.1', () => {
        const { port: p } = s.address();
        s.close(() => resolve(p));
    });
});

// Raw http.request: fetch() would normalise "../" away before sending.
const request = (method, rawPath, { body, headers } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.setTimeout(3000, () => req.destroy(new Error(`no response: ${method} ${rawPath}`)));
    req.on('error', reject);
    req.end(body);
});

const upload = async (name, body, headers) => {
    const res = await request('PUT', `/${name}`, { body, headers });
    assert.equal(res.status, 200);
    return res.text.match(/\/download\/(\S+)/)[1];
};

const waitFor = async (check, what) => {
    for (let i = 0; i < 100; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`timed out waiting for ${what}`);
};

before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'trash-upload-test-'));
    app = path.join(root, 'app');
    fs.mkdirSync(path.join(app, 'ssl'), { recursive: true });
    for (const f of ['server.mjs', 'index.html', 'package.json']) {
        fs.copyFileSync(path.join(repo, f), path.join(app, f));
    }
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(app, 'node_modules'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
        '-keyout', path.join(app, 'ssl/key.pem'), '-out', path.join(app, 'ssl/cert.pem')], { stdio: 'ignore' });

    port = await freePort();
    server = spawn(process.execPath, ['server.mjs'], {
        cwd: app,
        env: { ...process.env, HTTP_PORT: String(port), HTTPS_PORT: String(await freePort()) },
        stdio: ['ignore', 'ignore', 'inherit'],
    });
    await waitFor(() => request('GET', '/').then(() => true, () => false), 'server start');
});

after(() => {
    server?.kill();
    if (root) fs.rmSync(root, { recursive: true, force: true });
});

test('paths outside uploads/ are neither served nor deleted', async () => {
    const secret = path.join(root, 'secret.txt');
    const sibling = path.join(app, 'uploads-old');
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, 'a.txt'), 'TOP-SECRET');

    for (const p of [
        '..%2F..%2Fsecret.txt',
        '..%2f..%2fsecret.txt',
        '%2e%2e%2F%2e%2e%2Fsecret.txt',
        'x%2F..%2F..%2F..%2Fsecret.txt',
        '..%2Fssl%2Fkey.pem',
        '..%2Fserver.mjs',
        '..%2Fuploads-old%2Fa.txt',
        encodeURIComponent(secret),
    ]) {
        fs.writeFileSync(secret, 'TOP-SECRET');
        const res = await request('GET', `/download/${p}`);
        assert.equal(res.status, 404, p);
        assert.equal(res.text, 'File not found', p);
    }
    for (const f of [secret, path.join(app, 'ssl/key.pem'), path.join(app, 'server.mjs'), path.join(sibling, 'a.txt')]) {
        assert.ok(fs.existsSync(f), `${f} must survive`);
    }
});

test('odd names, directories and symlinks give 404', async () => {
    const uploads = path.join(app, 'uploads');
    fs.mkdirSync(path.join(uploads, 'dir'));
    fs.symlinkSync(path.join(app, 'ssl/key.pem'), path.join(uploads, 'link'));
    for (const p of ['%2e%2e', '%2e', 'a%00b', '..%5Cserver.mjs', 'dir', 'link', 'missing', 'a'.repeat(300)]) {
        assert.equal((await request('GET', `/download/${p}`)).status, 404, p);
    }
});

test('default upload is served once, then deleted', async () => {
    const name = await upload('once.txt', 'hello');
    const res = await request('GET', `/download/${name}`);
    assert.deepEqual(res, { status: 200, text: 'hello' });
    await waitFor(() => !fs.existsSync(path.join(app, 'uploads', name)), 'deletion');
    assert.equal((await request('GET', `/download/${name}`)).status, 404);
});

test('24h upload can be downloaded repeatedly', async () => {
    const name = await upload('keep.txt', 'again', { 'Trash-Upload-Expire': '24h' });
    for (let i = 0; i < 2; i++) {
        assert.deepEqual(await request('GET', `/download/${name}`), { status: 200, text: 'again' });
    }
});

test('parallel downloads of a single-use file are all answered', async () => {
    const name = await upload('race.txt', 'x'.repeat(1000));
    const results = await Promise.all(Array.from({ length: 50 }, () => request('GET', `/download/${name}`)));
    for (const { status } of results) assert.ok(status === 200 || status === 404, `status ${status}`);
    assert.equal((await request('GET', '/')).status, 200);
    assert.equal(server.exitCode, null);
});
