// Run after building the site and installing the pinned censor model.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { chromium } from 'playwright';
import { mountScenePreviews } from '../server/routes/scene-previews.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-preview-'));
const fixture = path.join(tmp, 'fixture.mp4');
execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x320:duration=7.25:rate=24',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fixture]);
Object.assign(process.env, {
    AVR_DB: path.join(tmp, 'db'), AVR_MEDIA_DIR: tmp, AVR_TRANSCODE_DIR: tmp, AVR_DLNA: '0',
    AVR_IDENTITY_PROVIDER: 'mock', AVR_DISABLE_RATE_LIMIT: '1', AVR_JWT_SECRET: 'browser-test-only-do-not-use-in-production',
    NODE_ENV: 'test', AVR_PUBLIC_URL: ''
});
const { app } = await import('../server/index.js');
const host = express();
const rows = Array.from({ length: 36 }, (_, i) => {
    const id = 'UZ-' + String(i + 1).padStart(4, '0');
    const brand = i % 2 ? 'VR Bangers' : 'VRB Trans';
    return { id, title: 'Studio sample ' + (i + 1), brand, video: 'Trailers/' + brand + '/sample.mp4',
        poster: 'Covers/' + brand + '/' + id + '.jpg', duration: 7.25,
        href: 'https://' + (i % 2 ? 'vrbangers.com' : 'vrbtrans.com') + '/video/test-' + i + '?link_data=demo' };
});
mountScenePreviews(host, { store: {
    sign: async () => fixture,
    read: async key => key === 'Directory/scenes.json' ? Response.json(rows) : new Response(Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+Xw4YoAAAAABJRU5ErkJggg==','base64'))
}, view: () => ({ covered: true }) });
host.use(app);
const server = host.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ channel: 'chrome' });
try {
    for (const width of [1440, 375]) {
        const page = await browser.newPage({ viewport: { width, height: 860 } });
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.route('**/*', route => {
            const url = route.request().url();
            if (url.startsWith('blob:') || url.startsWith('data:')) return route.continue();
            if (!url.startsWith(base)) return route.abort();
            if (/\/api\/(vrporn|cams|stars|aebn|bang|chaturbate)/.test(url)) return route.fulfill({ json: { items: [], rooms: [] } });
            return route.continue();
        });
        await page.goto(base, { waitUntil: 'domcontentloaded' });
        const shelf = page.locator('#full-scene-previews');
        await shelf.locator('.preview-play').first().waitFor({ timeout: 10000 });
        assert.equal(await page.locator('.directory-sections a').nth(1).textContent(), 'Full Scene Previews');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await shelf.locator('select').selectOption('VR Bangers');
        await shelf.locator('input').fill('sample 36');
        assert.equal(await shelf.locator('.preview-card').count(), 1);
        await shelf.locator('.preview-play').click({ timeout: 5000 });
        await page.waitForFunction(() => document.querySelector('.preview-player video')?.currentTime > 0, null, { timeout: 22000 });
        const video = shelf.locator('video');
        await video.evaluate(v => { v.currentTime = 6.2; });
        await page.waitForFunction(() => document.querySelector('.preview-player video').currentTime > 6.3, null, { timeout: 12000 });
        assert.equal(await video.evaluate(v => v.muted), true);
        await shelf.locator('[data-close]').click();
        await page.waitForFunction(() => !document.querySelector('.preview-player video').getAttribute('src'));
        assert.deepEqual(errors, []);
        console.log('Passed browser check at', width);
        await page.close();
    }
} finally {
    await browser.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}
