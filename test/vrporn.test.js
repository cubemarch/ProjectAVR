import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VRPORN, VRPORN_URL, fetchAffiliateRow } from '../src/catalog/affiliates.js';

const temp = mkdtempSync(join(tmpdir(), 'avr-vrporn-'));
Object.assign(process.env, {
    AVR_DB: join(temp, 'db'), AVR_MEDIA_DIR: join(temp, 'media'), AVR_DLNA: '0',
    AVR_JWT_SECRET: 'only-a-test-secret-at-least-32-characters', NODE_ENV: 'test',
    AVR_DISABLE_RATE_LIMIT: '1', AVR_CENSOR_ENDPOINT: 'https://censor.invalid', AVR_CENSOR_TOKEN: 'test'
});
const { app } = await import('../server/index.js');
const { parseVrPorn } = await import('../server/routes/vrporn.js');
const { signedMediaUrl } = await import('../server/media/proxy.js');
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const realFetch = globalThis.fetch;
test.after(() => {
    globalThis.fetch = realFetch;
    server.close();
    rmSync(temp, { recursive: true, force: true });
});

const poster = 'https://vrporn.com/cdn-cgi/image/w=756,h=424,f=jpeg,q=85,fit=cover/https://cdn.vrporn.com/videos/example/poster.jpg';
const card = `<article class="ui-video-card ui-card-effect"><header><a href="/example/" title="A &amp; B">
    <img alt="Example vr porn video" src="${poster.replace('f=jpeg', 'f=auto')}"></a>
    <div class="ui-time ui-video-card__time"><span>1:02:03</span></div></header></article>`;

test('only unique VR titles with approved posters and clean scene paths survive', () => {
    assert.deepEqual(parseVrPorn(card + card), [{ path: '/example/', title: 'A & B', durationMs: 3723000, image: poster }]);
    for (const bad of [card.replace('vr porn video', 'flat video'), card.replace('/example/', '//other.test/'),
        card.replace('ui-video-card ', 'ui-card-model '), card.replace('cdn.vrporn.com', 'other.test')]) {
        assert.deepEqual(parseVrPorn(bad), []);
    }
    for (const bad of [poster + '?redirect=evil', poster.replace('cdn.vrporn.com', 'other.test'),
        poster.replace('/videos/', '/account/'), poster.replace('vrporn.com/', 'vrporn.com.evil/')]) {
        assert.equal(signedMediaUrl(bad), null);
    }
});

test('the affiliate parameter survives title navigation and no partner HTML reaches cards', async () => {
    const [item] = await fetchAffiliateRow(VRPORN, { fetchImpl: async () => Response.json({ items: parseVrPorn(card) }) });
    assert.equal(item.href, VRPORN_URL.replace('/?', '/example/?'));
    assert.equal(item.title, 'A & B');
    assert.equal(item.sceneId, undefined);
    assert.equal(new URL(item.href).searchParams.get('link_data'), new URL(VRPORN_URL).searchParams.get('link_data'));
});

test('one cached feed serves separate gate states, AI results and fail-closed posters', async () => {
    let loads = 0;
    let scans = 0;
    const headers = { 'x-geo-country': 'US', 'x-geo-region': 'OR' };
    const get = (path) => realFetch(base + path, { headers });
    globalThis.fetch = async (url) => {
        if (url === 'https://vrporn.com/') {
            loads++;
            return new Response(card + card.replaceAll('example', 'second'), { headers: { 'Content-Type': 'text/html' } });
        }
        if (url === 'https://censor.invalid/scan') {
            scans++;
            return scans === 1 ? new Response('covered') : new Response(null, { status: 503 });
        }
        if (url === poster || url === poster.replace('example', 'second')) {
            return new Response(Buffer.from([255,216,255,224,1,2,3]), { headers: { 'Content-Type': 'image/jpeg' } });
        }
        throw Error('Unexpected fetch');
    };
    const response = await get('/api/vrporn');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const body = await response.json();
    assert.equal(body.covered, true);
    assert.equal(body.items[0].image, signedMediaUrl(poster));
    assert.equal(await (await get(body.items[0].image)).text(), 'covered');
    assert.match(await (await get(body.items[1].image)).text(), /<svg/);
    assert.equal(scans, 2);
    const gate = await (await get('/api/identity/gate')).json();
    const verified = await realFetch(base + '/api/identity/gate/attest', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, version: gate.jurisdiction.attestation.version })
    });
    const cookie = verified.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
    const allowed = await realFetch(base + '/api/vrporn', { headers: { ...headers, cookie } });
    assert.equal((await allowed.json()).items[0].image, poster);
    assert.equal((await (await get('/api/vrporn')).json()).items[0].image, signedMediaUrl(poster));
    assert.equal(loads, 1);
});
