// Run after npm run build with Playwright Chromium installed.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-portal-'));
Object.assign(process.env, {
    AVR_DB: path.join(tmp, 'db'), AVR_MEDIA_DIR: tmp, AVR_TRANSCODE_DIR: tmp,
    AVR_IDENTITY_PROVIDER: 'mock', AVR_DISABLE_RATE_LIMIT: '1', AVR_DLNA: '0',
    AVR_JWT_SECRET: 'browser-test-only-do-not-use-in-production', AVR_MAIL_PROVIDER: 'log',
    NODE_ENV: 'test', AVR_PUBLIC_URL: ''
});
const { app } = await import('../server/index.js');
const { getMailProvider } = await import('../server/mail/providers.js');
let code;
getMailProvider().send = async ({ text }) => { code = text.match(/\d{8}/)[0]; };
const browser = await chromium.launch();
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
try {
    for (const width of [1366, 375]) {
        const page = await browser.newPage({ viewport: { width, height: 840 } });
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        page.setDefaultTimeout(4000);
        const button = name => page.getByRole('button', { name, exact: true }).click();
        const fill = (name, value) => page.locator('input[name="' + name + '"]').fill(value);
        const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        const email = 'test' + width + '@example.test';
        await page.goto('http://127.0.0.1:' + server.address().port + '/affiliates');
        await page.waitForSelector('#access');
        await fits();
        if (process.env.PARTNER_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.PARTNER_SCREENSHOTS, width + '.png') });
        await fill('name', 'Example Studio');
        await fill('email', email);
        await page.locator('[type=checkbox]').check();
        async function verify() {
            await button('Send email code →');
            await page.waitForSelector('#verify');
            await fill('code', code);
            await button('Confirm and sign in →');
            await page.waitForSelector('.metrics');
        }
        await verify();
        await fits();
        const link = await page.locator('input[readonly]').inputValue();
        assert.match(link, /\/r\/[\w-]{16}$/);
        await button('Profile');
        await fill('name', 'New Name');
        await button('Save profile');
        await page.getByRole('heading', { name: 'New Name' }).waitFor();
        await button('Payments');
        await fill('email', 'pay@example.test');
        await button('Save payout details');
        await page.waitForSelector('[data-action=remove]');
        await fits();
        await button('API access');
        await button('Generate key');
        await page.waitForSelector('input[readonly]');
        await fits();
        const key = await page.locator('input[readonly]').inputValue();
        const response = await page.request.get(new URL('/api/affiliates/v1/live', link).href, {
            headers: { Authorization: 'Bearer ' + key }
        });
        assert.equal(response.status(), 200);
        await button('Sign out');
        await page.waitForSelector('#access');
        await fill('email', email);
        await verify();
        assert.equal(await page.locator('input[readonly]').inputValue(), link);
        assert.deepEqual(errors, []);
        console.log('Passed portal flow at width', width);
        await page.close();
    }
} finally {
    await browser.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}
