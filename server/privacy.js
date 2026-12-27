// Same version and flag order as public/privacy-controls.js. This is a preference,
// never a credential. Absent, expired and malformed choices grant nothing.
export function privacy(req) {
    const saved = /^v1-([01])([01])([01])-(\d{13})$/.exec(req.cookies?.lx_privacy || '');
    if (!saved || +saved[4] <= Date.now()) return {};
    return { analytics: saved[1] === '1', replay: saved[2] === '1', ads: saved[3] === '1' };
}

export function clearTracking(req, res) {
    if (!req.is('application/json') || (req.get('Sec-Fetch-Site') && req.get('Sec-Fetch-Site') !== 'same-origin')) {
        return res.sendStatus(403);
    }
    const choices = privacy(req);
    if (!choices.analytics) {
        res.clearCookie('lx_campaign', { path: '/' }).clearCookie('lx_click', { path: '/api/newsletter' });
    }
    if (!choices.ads) res.clearCookie('lx_ref', { path: '/' });
    res.set('Cache-Control', 'no-store').sendStatus(204);
}
