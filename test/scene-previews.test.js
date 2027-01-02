import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { FPS } from '../services/censor/src/video.js';
import { mountScenePreviews, parseDirectory } from '../server/routes/scene-previews.js';

const row = {
    id: 'UZ-0012', title: 'Test scene', brand: 'VR Bangers', duration: 9.25,
    href: 'https://vrbangers.com/video/test?link_data=tracked',
    video: 'Trailers/VR Bangers/title-123.mp4', poster: 'Covers/VR Bangers/UZ-0012.jpg'
};
test('directory rejects arbitrary partner redirects, duplicate IDs and unrelated S3 paths', () => {
    assert.throws(() => parseDirectory([row, row]));
    for (const change of [{ href: 'https://example.org/video/test?link_data=x' }, { href: 'https://vrbangers.com/video/test' },
        { video: 'Trailers/VR Bangers/../secret.mp4' }, { poster: 'Covers/VR Bangers/other.jpg' }, { duration: -1 }]) {
        assert.throws(() => parseDirectory([{ ...row, ...change }]));
    }
});
test('gated and verified requests share only the directory cache, including byte range requests', async t => {
    const app = express();
    let calls = 0;
    const store = {
        sign: async key => { assert.equal(key, row.video); return 'private'; },
        read: async (key, { headers } = {}) => {
            if (key === 'Directory/scenes.json') return Response.json([row]);
            if (key === row.video) {
                assert.equal(headers.Range, 'bytes=0-2');
                return new Response('abc', { status: 206, headers: { 'content-range': 'bytes 0-2/17', 'accept-ranges': 'bytes' } });
            }
            return new Response(key);
        }
    };
    mountScenePreviews(app, {
        store, view: req => ({ covered: req.headers.cookie !== 'test=pass' }),
        render: async (source, part) => {
            calls++;
            assert.equal(source, 'private');
            if (part.start === 3 * FPS) throw Error('no model');
            return Buffer.from('masked-' + part.start);
        }
    });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/api/scene-previews';
    const get = (path, headers = {}) => fetch(base + '/' + row.id + '/' + path, { headers, redirect: 'manual' });
    const auth = { cookie: 'test=pass' };
    const list = await (await fetch(base)).json();
    assert.equal(list.covered, true);
    for (const field of ['href', 'poster', 'video']) assert.ok(!(field in list.items[0]));
    assert.equal((await get('stream')).headers.get('location'), '/api/scene-previews/UZ-0012/masked.m3u8');
    assert.equal((await get('stream', auth)).headers.get('location'), '/api/scene-previews/UZ-0012/original.mp4');
    assert.equal(await (await get('cover', auth)).text(), row.poster);
    assert.equal(await (await get('cover')).text(), 'Covered/v1/UZ-0012.jpg');
    const paid = await get('full', auth);
    assert.equal(paid.headers.get('location'), row.href);
    assert.equal((await get('full')).status, 403);
    const original = await get('original.mp4', { ...auth, range: 'bytes=0-2' });
    assert.equal(original.status, 206);
    assert.equal(original.headers.get('content-range'), 'bytes 0-2/17');
    assert.equal(await original.text(), 'abc');
    assert.equal((await get('original.mp4?ok=true', { range: 'bytes=0-2' })).status, 403);
    assert.equal((await get('ORIGINAL.MP4/')).status, 403);
    assert.equal((await get('original.mp4', { ...auth, range: 'bytes=0-5,9-10' })).status, 416);
    const manifest = await (await get('masked.m3u8')).text();
    assert.ok(manifest.includes('#EXTINF:' + (Math.ceil(FPS / 4) / FPS).toFixed(6) + ',\n3.ts\n#EXT-X-ENDLIST'));
    assert.doesNotMatch(manifest, /original|private|amazonaws/);
    for (const headers of [auth, {}]) {
        const segment = await get('3.ts', headers);
        assert.match(segment.headers.get('cache-control'), /private, no-store/);
        assert.equal(await segment.text(), 'masked-' + (9 * FPS));
    }
    assert.equal(calls, 1);
    assert.equal((await get('1.ts')).status, 503);
    assert.equal((await get('4.ts')).status, 404);
    assert.equal((await fetch(base + '/UZ-9999/stream')).status, 404);
});
