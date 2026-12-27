// Run after npm run build with node test/smoke-newsletter.mjs.
// Local assets and mocked APIs only. Never submits a signup or a real age declaration.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
async function check(mode) {
    const page = await browser.newPage({ viewport: { width: 1320, height: 800 } });
    const errors = [];
    let lookups = 0, passedGate = false;
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(scenario => {
        if (scenario === 'returning' || scenario === 'gate') {
            localStorage.setItem('avr:cams', '1');
            localStorage.setItem('lx:invited', '1');
            document.cookie = 'avr_session=1; path=/';
        }
        if (scenario === 'signup') document.cookie = 'lx_news=1; path=/';
        window.openedAt = 0;
        new MutationObserver(() => {
            if (!window.openedAt && document.querySelector('.news-invite[open]')) window.openedAt = Date.now();
        }).observe(document, { subtree: true, childList: true, attributes: true });
    }, mode);
    await page.route('**/*', route => {
        const { hostname, pathname } = new URL(route.request().url());
        if (hostname !== 'newsletter.test') return route.abort();
        if (pathname === '/api/newsletter/invitation') {
            lookups++;
            return route.fulfill({ json: { show: mode !== 'known' } });
        }
        if (pathname === '/api/identity/gate/attest') passedGate = true;
        if (pathname === '/api/identity/gate') {
            return route.fulfill({ json: { ok: passedGate, owes: 'attestation', jurisdiction: null } });
        }
        if (pathname.startsWith('/api/')) return route.fulfill({ json: { items: [], rooms: [], stars: [], scenes: [] } });
        if (pathname === '/' || pathname.startsWith('/assets/') ||
            ['/site-metrics.js', '/privacy-controls.js', '/privacy-controls.css'].includes(pathname)) {
            return route.fulfill({ path: 'dist' + (pathname === '/' ? '/index.html' : pathname) });
        }
        return route.abort();
    });
    await page.goto('https://newsletter.test/', { waitUntil: 'domcontentloaded' });
    const start = await page.evaluate(() => performance.timeOrigin);
    await page.waitForSelector('[data-newsletter]');
    if (mode === 'gate') {
        await page.waitForTimeout(1200);
        await Promise.all([page.waitForEvent('load'), page.click('#age-banner-root [data-verify]')]);
        assert.ok(passedGate);
    }
    const popup = page.locator('.news-invite[open]');
    if (mode === 'known' || mode === 'signup') {
        await page.waitForTimeout(5500);
        assert.equal(await popup.count(), 0);
        assert.equal(lookups, mode === 'known' ? 1 : 0);
        await page.click('[data-newsletter]');
        await popup.waitFor();
    } else {
        await popup.waitFor({ timeout: 7500 });
        const elapsed = Math.round((await page.evaluate(() => window.openedAt)) - start);
        console.log(mode, elapsed, 'ms from original navigation');
        assert.ok(elapsed >= 4995 && elapsed < 6100);
        assert.equal(lookups, 1);
        await page.keyboard.press('Escape');
        await popup.waitFor({ state: 'detached' });
        assert.equal(await page.evaluate(() => sessionStorage.getItem('lx:newsletter-dismissed')), '1');
    }
    assert.deepEqual(errors, []);
    await page.close();
}

try {
    await Promise.all(['fresh', 'returning', 'gate', 'known', 'signup'].map(check));
} finally {
    await browser.close();
}
