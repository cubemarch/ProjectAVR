import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-partner-'));
Object.assign(process.env, {
    AVR_DB: path.join(tmp, 'db'), AVR_MEDIA_DIR: tmp, AVR_TRANSCODE_DIR: tmp,
    AVR_IDENTITY_PROVIDER: 'mock', AVR_DISABLE_RATE_LIMIT: '1', AVR_DLNA: '0',
    AVR_JWT_SECRET: 'unit-test-only-very-long-secret-key-00001', AVR_MAIL_PROVIDER: 'log',
    NODE_ENV: 'test', AVR_PUBLIC_URL: '', AVR_AFFILIATE_ORIGINALS: '', AVR_AFFILIATE_EXCLUSIVES: ''
});
const { app } = await import('../server/index.js');
const { getDb, users, creatorSettings, titles, closeDb } = await import('../server/db/index.js');
const { getMailProvider } = await import('../server/mail/providers.js');
const { videoApi } = await import('../server/routes/affiliate-video.js');
const { rooms } = await import('../server/live/rooms.js');
const { TERMS_VERSION } = await import('../server/auth/agreements.js');
const { __setStorage } = await import('../server/storage/index.js');
const db = getDb();
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const root = origin + '/api/affiliates/';
const request = (endpoint, cookie = '', body) => fetch(root + endpoint, {
    method: body ? 'POST' : 'GET', headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
});
const read = async (...args) => {
    const r = await request(...args);
    assert.ok(r.ok, r.url + ' ' + r.status);
    return r.json();
};
const cookieOf = r => r.headers.get('set-cookie').split(';')[0];
const admin = (...args) => execFileSync(process.execPath, ['server/affiliate-admin.js', ...args], { stdio: 'pipe' });
let otp;
getMailProvider().send = async ({ text, subject }) => {
    if (subject.endsWith('affiliate sign-in')) otp = text.match(/\d{8}/)[0];
    return { providerRef: 'test-delivery' };
};
async function login(email, join = true) {
    const { id } = await read('code', '', { email, join, name: 'Publisher', accept: true });
    const r = await request('verify', '', { id, code: otp });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('set-cookie'), /HttpOnly/);
    assert.equal((await request('verify', '', { id, code: otp })).status, 400);
    return cookieOf(r);
}
test.after(() => {
    server.close();
    closeDb();
    fs.rmSync(tmp, { recursive: true, force: true });
});

test('confirmation, attempt cap, expiration, profile, payout history isolation and logout', async () => {
    const email = 'partner@example.test';
    assert.equal((await request('me')).status, 401);
    assert.equal((await request('code', '', { email, join: true, name: 'test' })).status, 400);
    const { id } = await read('code', '', { email, join: true, name: 'test', accept: true });
    for (let i = 0; i < 5; i++) await request('verify', '', { id, code: '00000000' });
    assert.equal((await request('verify', '', { id, code: otp })).status, 400);
    const expired = await read('code', '', { email, join: true, name: 'test', accept: true });
    db.exec('UPDATE affiliate_challenges SET created=0');
    assert.equal((await request('verify', '', { id: expired.id, code: otp })).status, 400);
    const cookie = await login(email);
    const { code } = await read('me', cookie);
    assert.equal((await request('profile', cookie, { name: 'A', website: 'javascript:x' })).status, 400);
    await read('profile', cookie, { name: 'Updated', website: 'https://example.test' });
    await read('payout', cookie, { email: 'payout@example.test' });
    admin('paid', code, '1500', 'TX1');
    assert.throws(() => admin('paid', code, '1500', 'TX1'));
    assert.equal((await read('payments', cookie)).payments[0].cents, 1500);
    assert.equal((await read('payments', await login('other@example.test'))).payments.length, 0);
    await read('logout', cookie, {});
    assert.equal((await request('me', cookie)).status, 401);
    const me = await read('me', await login(email, false));
    assert.equal(me.code, code);
    assert.equal(me.name, 'Updated');
    assert.equal(me.total, 1500);
});

const creator = users.create({ email: 'creator@example.test', passwordHash: 'x', displayName: 'Creator', role: 'creator' });
test('referral redirect counts one signup per visit', async () => {
    const cookie = await login('referrer@example.test');
    const { code } = await read('me', cookie);
    const untracked = await fetch(origin + '/r/' + code, { redirect: 'manual' });
    assert.equal(untracked.headers.get('set-cookie'), null);
    const consent = 'lx_privacy=v1-001-' + (Date.now() + 600000);
    const redirect = await fetch(origin + '/r/' + code, { redirect: 'manual', headers: { Cookie: consent } });
    assert.equal(redirect.headers.get('location'), '/');
    for (const email of ['first@example.test', 'second@example.test']) {
        const response = await fetch(origin + '/api/auth/register', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookieOf(redirect) + '; ' + consent },
            body: JSON.stringify({ email, password: 'test-only-12345', displayName: 'Viewer', acceptedTerms: TERMS_VERSION })
        });
        assert.equal(response.status, 201);
    }
    const me = await read('me', cookie);
    assert.equal(me.signups, 1);
    assert.equal(me.visits, 1);
});

test('authenticated catalog, approval, ranges, revocation, rate limits and unpublishing', async () => {
    const cookie = await login('api@example.test');
    const { code } = await read('me', cookie);
    const { key } = await read('key', cookie, {});
    const get = (url, headers = {}) => fetch(origin + url, { headers: { Authorization: 'Bearer ' + key, ...headers } });
    const title = titles.create({ creatorId: creator.id, slug: 'movie', title: 'Movie', visibility: 'public' });
    const file = 'example.mp4';
    fs.writeFileSync(path.join(tmp, file), '0123456789');
    titles.update(title.id, { renditions: JSON.stringify({ renditions: [{ height: 720, mp4Key: file }] }) });
    titles.setStatus(title.id, 'published');
    const route = '/api/affiliates/v1/videos';
    assert.equal((await fetch(origin + route + '?key=' + key)).status, 401);
    assert.equal((await (await get(route)).json()).total, 0);
    process.env.AVR_AFFILIATE_EXCLUSIVES = title.id;
    assert.equal((await (await get(route)).json()).videos[0].formats[0].stream, null);
    assert.equal((await get(route + '/' + title.id + '/stream/0')).status, 403);
    admin('stream', code, 'on');
    const movie = await (await get(route + '/' + title.id)).json();
    assert.ok(movie.exclusive);
    assert.ok(!JSON.stringify(movie).includes(file));
    const url = movie.formats[0].stream;
    const part = await get(url, { Range: 'bytes=2-4' });
    assert.equal(part.status, 206);
    assert.equal(await part.text(), '234');
    assert.equal((await get(url, { Range: 'bytes=90-100' })).status, 416);
    __setStorage({ isRemote: true, deliveryUrl: () => origin + url });
    try {
        const realFetch = globalThis.fetch;
        globalThis.fetch = (input, options) => options.signal
            ? Promise.resolve(new Response('567', { status: 206, headers: { 'Content-Range': 'bytes 5-7/10' } }))
            : realFetch(input, options);
        try { assert.equal(await (await get(url, { Range: 'bytes=5-7' })).text(), '567'); }
        finally { globalThis.fetch = realFetch; }
    } finally { __setStorage(null); }
    titles.setStatus(title.id, 'draft');
    assert.equal((await get(url)).status, 404);
    db.prepare('UPDATE affiliates SET window_calls=600,window_start=? WHERE code=?').run(Math.floor(Date.now()/60000), code);
    assert.equal((await get(route)).status, 429);
    const rotated = await read('key', cookie, {});
    assert.equal((await get(route)).status, 401);
    await read('revoke', cookie, {});
    assert.equal((await get(route, { Authorization: 'Bearer ' + rotated.key })).status, 401);
});

test('HLS master, variant and segment recheck the key, pricing and private turns', async () => {
    const cookie = await login('live@example.test');
    const { key } = await read('key', cookie, {});
    admin('stream', (await read('me', cookie)).code, 'on');
    const session = { id: 'ROOM', creatorId: creator.id, live: true, stereo: 'mono', name: 'Example' };
    const registry = { list: () => [session], get: () => session };
    process.env.AVR_AFFILIATE_MODELS = creator.id;
    const live = express().use('/api/affiliates/v1', videoApi({ registry, ready: () => true })).listen(0, '127.0.0.1');
    await new Promise(resolve => live.once('listening', resolve));
    try {
        const url = 'http://127.0.0.1:' + live.address().port + '/api/affiliates/v1/live';
        const get = suffix => fetch(url + suffix, { headers: { authorization: 'Bearer ' + key } });
        fs.mkdirSync(path.join(tmp, 'ROOM/540p'), { recursive: true });
        for (const name of ['master.m3u8','540p/stream.m3u8','540p/seg_00001.ts']) {
            fs.writeFileSync(path.join(tmp, 'ROOM', name), 'fixture');
            assert.equal((await fetch(url + '/ROOM/' + name)).status, 401);
            assert.equal(await (await get('/ROOM/' + name)).text(), 'fixture');
        }
        assert.equal((await (await get('')).json()).live.length, 1);
        creatorSettings.update(creator.id, { public2dPerMin: 5 });
        assert.equal((await get('/ROOM/master.m3u8')).status, 404);
        creatorSettings.update(creator.id, { public2dPerMin: 0 });
        const room = rooms.takeOver(session, { creatorId: creator.id, userId: 'viewer' });
        assert.equal((await get('/ROOM/540p/seg_00001.ts')).status, 404);
        rooms.close(room);
        assert.equal((await get('/ROOM/master.m3u8')).status, 404);
    } finally { live.close(); }
});

// Optional decoding smoke test. Pass AVR_TEST_PLAYBACK=1 with FFmpeg and
// ffprobe installed. Only synthetic test patterns are used.
if (process.env.AVR_TEST_PLAYBACK === '1') test('ffprobe reads authenticated MP4 and nested HLS', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const cookie = await login('probe@example.test');
    const { key } = await read('key', cookie, {});
    admin('stream', (await read('me', cookie)).code, 'on');
    const clip = path.join(tmp, 'synthetic.mp4');
    const hls = path.join(tmp, 'PROBE');
    fs.mkdirSync(path.join(hls, '144p'), { recursive: true });
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
        'testsrc2=size=256x144:rate=24', '-t', '3', '-c:v', 'libx264', '-g', '24', clip]);
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', clip, '-c', 'copy', '-f', 'hls',
        '-hls_time', '1', '-hls_segment_filename', hls + '/144p/seg_%05d.ts', hls + '/144p/stream.m3u8']);
    fs.writeFileSync(hls + '/master.m3u8', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000\n144p/stream.m3u8\n');
    const movie = titles.create({ creatorId: creator.id, slug: 'synthetic', title: 'Synthetic', visibility: 'public' });
    titles.update(movie.id, { renditions: JSON.stringify({ renditions: [{ height: 144, mp4Key: 'synthetic.mp4' }] }) });
    titles.setStatus(movie.id, 'published');
    process.env.AVR_AFFILIATE_ORIGINALS = movie.id;
    process.env.AVR_AFFILIATE_MODELS = creator.id;
    const session = { id: 'PROBE', creatorId: creator.id, live: true, stereo: 'mono' };
    const registry = { get: () => session, list: () => [session] };
    const srv = express().use('/api/affiliates/v1', videoApi({ registry, ready: () => true })).listen(0, '127.0.0.1');
    await new Promise(resolve => srv.once('listening', resolve));
    try {
        for (const endpoint of ['/videos/' + movie.id + '/stream/0', '/live/PROBE/master.m3u8']) {
            const url = 'http://127.0.0.1:' + srv.address().port + '/api/affiliates/v1' + endpoint;
            const { stdout } = await run('ffprobe', ['-v', 'error', '-headers', 'Authorization: Bearer ' + key + '\r\n',
                '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'json', url], { timeout: 15000 });
            assert.equal(Number(JSON.parse(stdout).streams[0].nb_read_frames), 72);
        }
    } finally { srv.close(); }
});
