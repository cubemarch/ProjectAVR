// Shared by the app, player and static pages. The flag order is also read by server/privacy.js.
(() => {
    const key = 'lx_privacy';
    const lifetime = 180 * 86400;
    const purposes = ['analytics', 'replay', 'ads'];
    function read() {
        const record = document.cookie.split('; ').find(c => c.startsWith(key + '='));
        const match = /^lx_privacy=v1-([01])([01])([01])-(\d{13})$/.exec(record || '');
        if (!match || +match[4] <= Date.now()) return null;
        return { analytics: match[1] === '1', replay: match[2] === '1', ads: match[3] === '1', expires: +match[4] };
    }
    const initial = read();
    let canPersist = true;
    window.lxConsent = initial || {};
    let replayLoaded = false;
    function apply() {
        const consent = window.lxConsent;
        document.documentElement.classList.toggle('lx-ads-ok', !!consent.ads);
        if (consent.replay && !replayLoaded && ['lustxr.com', 'www.lustxr.com'].includes(location.hostname)) {
            replayLoaded = true;
            const script = document.createElement('script');
            script.referrerPolicy = 'no-referrer';
            script.src = 'https://t.contentsquare.net/uxa/2e3ccfd49a95d.js';
            document.head.appendChild(script);
        }
    }
    apply();

    function removeOptionalData(choices) {
        for (const item of document.cookie.split('; ')) {
            const name = item.split('=')[0];
            if ((!choices.analytics && /^(?:_ga(?:_|$)|_gid$|_gat|lx_campaign$)/.test(name)) ||
                (!choices.replay && /^_(?:cs_|hj)/.test(name))) {
                for (const domain of ['', '; Domain=' + location.hostname, '; Domain=lustxr.com']) {
                    document.cookie = name + '=; Max-Age=0; Path=/' + domain;
                }
            }
        }
        try {
            if (!choices.analytics) localStorage.removeItem('avr:internal');
            if (!choices.replay) {
                for (const store of [localStorage, sessionStorage]) {
                    for (const name of Object.keys(store)) if (/^_(?:cs_|hj)/.test(name)) store.removeItem(name);
                }
            }
        } catch { /* Storage is disabled. */ }
        if (!choices.analytics || !choices.ads) {
            fetch('/api/privacy/clear', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: '{}' })
                .catch(() => {});
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        const bar = document.createElement('section');
        bar.id = 'lx-privacy';
        bar.setAttribute('aria-label', 'Cookie choices');
        bar.innerHTML = `
            <div class="lx-privacy-row">
                <div class="lx-privacy-copy"><strong>Your privacy</strong>
                    Essential cookies keep the site working. With your permission, we also measure visits, record interactions and show third-party ads.
                    <a href="/privacy" target="_blank" rel="noopener">Privacy policy</a>
                </div>
                <div class="lx-actions">
                    <button type="button" data-choose="manage">Customize</button>
                    <button type="button" data-choose="reject">Reject all</button>
                    <button type="button" data-choose="accept">Accept all</button>
                </div>
            </div>`;
        const dialog = document.createElement('dialog');
        dialog.id = 'lx-preferences';
        dialog.setAttribute('aria-labelledby', 'lx-privacy-title');
        dialog.innerHTML = `
            <button class="lx-close" aria-label="Close cookie settings" type="button">×</button>
            <h2 id="lx-privacy-title">Cookie settings</h2>
            <p>Choose which optional tools LustXR can use. You can change your mind at any time. <a href="/privacy" target="_blank" rel="noopener">Privacy policy</a></p>
            <div class="lx-purpose"><span><b>Essential</b>Sign-in, age checks, security and remembered settings.</span><strong>Always on</strong></div>
            <label class="lx-purpose"><span><b>Analytics</b>Google Analytics measures visits and site usage. LustXR can also attribute playback and partner clicks to newsletter links.</span><input type="checkbox" name="analytics"></label>
            <label class="lx-purpose"><span><b>Session recording</b>Contentsquare records scrolling, taps and clicks to help us improve the site.</span><input type="checkbox" name="replay"></label>
            <label class="lx-purpose"><span><b>Advertising</b>JuicyAds can load ads and measure engagement. LustXR can remember which affiliate referred you.</span><input type="checkbox" name="ads"></label>
            <p>Your choices last 180 days. Withdrawing permission reloads the page to stop tools already running.</p>
            <div class="lx-actions">
                <button type="button" data-choose="reject">Reject all</button>
                <button type="button" data-choose="accept">Accept all</button>
                <button type="button" data-choose="save">Save choices</button>
            </div>`;
        const reopen = document.createElement('button');
        reopen.type = 'button';
        reopen.className = 'lx-settings-link';
        reopen.textContent = 'Cookie settings';
        const footer = document.querySelector('footer nav,nav.foot');
        if (footer && !document.querySelector('#browse-root')) footer.append(reopen);
        else if (!document.querySelector('#browse-root, #browse')) {
            reopen.classList.add('lx-floating');
            document.body.append(reopen);
        }
        bar.hidden = !!initial;
        document.body.append(bar, dialog);
        function measure() {
            document.documentElement.style.setProperty('--privacy-h', bar.offsetHeight + 'px');
            document.body.classList.toggle('lx-privacy-visible', !bar.hidden);
        }
        measure();
        if (window.ResizeObserver) new ResizeObserver(measure).observe(bar);
        else window.addEventListener('resize', measure);

        function open() {
            document.querySelector('#directory-menu[open]')?.close();
            for (const name of purposes) dialog.querySelector('[name=' + name + ']').checked = !!window.lxConsent[name];
            if (!dialog.open) dialog.showModal();
        }
        function save(which) {
            const prior = window.lxConsent;
            const choices = { expires: Date.now() + lifetime * 1000 };
            for (const name of purposes) {
                choices[name] = which === 'accept' || (which === 'save' && dialog.querySelector('[name=' + name + ']').checked);
            }
            const flags = purposes.map(k => Number(choices[k])).join('');
            document.cookie = key + '=v1-' + flags + '-' + choices.expires +
                '; Max-Age=' + lifetime + '; Path=/; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
            canPersist = read()?.expires === choices.expires;
            window.lxConsent = choices;
            if (dialog.open) dialog.close();
            bar.hidden = true;
            measure();
            removeOptionalData(choices);
            if (purposes.some(k => prior[k] && !choices[k])) {
                window['ga-disable-G-HK6Q0JBGTC'] = true;
                location.reload();
                return;
            }
            apply();
            window.dispatchEvent(new Event('lx-consent'));
        }
        document.addEventListener('click', e => {
            const button = e.target.closest?.('[data-choose],.lx-settings-link,[data-cookie-settings]');
            if (!button) return;
            const action = button.dataset.choose;
            if (!action || action === 'manage') open();
            else if (['reject','accept','save'].includes(action)) save(action);
        });
        dialog.querySelector('.lx-close').onclick = () => dialog.close();
        // Honour withdrawal in another tab, including restores from the back/forward cache.
        function sync() {
            const latest = read();
            if (canPersist && window.lxConsent.expires && (!latest || purposes.some(k => window.lxConsent[k] && !latest[k]))) {
                location.reload();
            }
        }
        window.addEventListener('pageshow', e => { if (e.persisted) sync(); });
        document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
    }, { once: true });
})();
