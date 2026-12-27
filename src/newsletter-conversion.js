// The attribution ID stays in an HttpOnly cookie. Never put it in analytics or a page URL.
export function newsletterConversion() {
    if (!window.lxConsent?.analytics || !document.cookie.split('; ').includes('lx_campaign=1')) return;
    fetch('/api/newsletter/conversion', {
        method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: '{}'
    }).catch(() => {});
}
