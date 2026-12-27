// Do not queue interactions or touch analytics storage before an explicit opt-in.
(() => {
    if (!window.lxConsent?.analytics) {
        window.addEventListener('lx-consent', function grant() {
            if (!window.lxConsent?.analytics) return;
            window.removeEventListener('lx-consent', grant);
            startAnalytics();
        });
        return;
    }
    startAnalytics();

    function startAnalytics() {
        const id = 'G-HK6Q0JBGTC';
        const production = ['lustxr.com', 'www.lustxr.com'].includes(location.hostname);
        const params = new URLSearchParams(location.search);
        const path = location.pathname.replace(/\.html$/, '').replace(/^\/legal\//, '/');
        const pages = new Map([
            ['/', 'Home'], ['/index', 'Home'], ['/creator', 'Creator'], ['/profile', 'Profile'],
            ['/guides/vr-headsets', 'Headset guide'], ['/guides/xr-porn', 'VR format guide'], ['/terms', 'Terms'], ['/privacy', 'Privacy'],
            ['/2257', '2257'], ['/dmca', 'DMCA'], ['/support', 'Support']
        ]);
        // Never report a channel handle, live room, title, pairing code or fragment.
        const route = pages.has(path) ? (path === '/index' ? '/' : path)
            : /^\/live(?:\/|$)/.test(path) ? '/live'
            : '/other';
        const group = pages.get(path) || (route === '/live' ? 'Live' : 'Other');
        const landing = new URL(route, location.origin);
        // Keep campaign labels for acquisition reports. No utm_term, ad click IDs,
        // search fields or arbitrary parameters. Use short, non-personal slugs.
        for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_id']) {
            const label = params.get(key);
            if (label && /^[a-z0-9][a-z0-9_-]{0,47}$/i.test(label) && !/\d{7}/.test(label)) {
                landing.searchParams.set(key, label);
            }
        }
        let referrer = '';
        try {
            const ref = new URL(document.referrer);
            if (['http:', 'https:'].includes(ref.protocol)) {
                referrer = ref.origin + (ref.origin === location.origin && pages.has(ref.pathname) ? ref.pathname : '/');
            }
        } catch { /* Direct navigation. */ }

        window.dataLayer = window.dataLayer || [];
        const gtag = window.gtag = function () { window.dataLayer.push(arguments); };
        gtag('js', new Date());
        let internal = params.get('internal');
        try {
            if (internal === '1' || internal === '0') localStorage.setItem('avr:internal', internal);
            else internal = localStorage.getItem('avr:internal');
        } catch { /* Private browsing can disable storage. */ }
        if (internal === '1') gtag('set', { traffic_type: 'internal' });
        gtag('config', id, {
            page_location: landing.href,
            page_referrer: referrer,
            page_title: 'LustXR | ' + group,
            content_group: group,
            // API exposure only. No hardware enumeration or headset inference.
            webxr_api: window.navigator?.xr ? 'available' : 'unavailable',
            allow_google_signals: false,
            allow_ad_personalization_signals: false
        });
        // Enhanced site search can read the real URL before applying page_location.
        // Never let defaults (including the live monitor's ?s=) become search terms,
        // even while a stream settings change is still propagating.
        const automaticSearch = [...params.keys()].some((key) => /^(q|s|search|query|keyword)$/i.test(key));
        if (production && !automaticSearch) {
            const tag = document.createElement('script');
            tag.async = true;
            tag.referrerPolicy = 'no-referrer';
            tag.src = 'https://www.googletagmanager.com/gtag/js?id=' + id;
            document.head.appendChild(tag);
        }
    }
})();
