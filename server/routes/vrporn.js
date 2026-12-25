import { rateLimit } from '../auth/middleware.js';
import { isVrPornPoster, signedMediaUrl } from '../media/proxy.js';
import { viewFor } from '../media/view.js';

const HOME = 'https://vrporn.com/';
const MAX_BYTES = 4 * 1024 * 1024;

function attribute(tag, name) {
    const value = tag?.match(new RegExp('\\s' + name + '="([^"]*)"', 'i'))?.[1] || '';
    const entities = { amp: '&', quot: '"', lt: '<', gt: '>', apos: "'", nbsp: ' ' };
    return value.replace(/&(amp|quot|lt|gt|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (_, key) => {
        if (key[0] !== '#') return entities[key.toLowerCase()];
        const code = Number(key.slice(1).replace(/^x/i, '0x'));
        return code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function durationOf(card) {
    const clock = card.match(/ui-video-card__time"[^>]*>\s*<span[^>]*>([\d:]{4,8})<\/span>/)?.[1];
    if (!clock || !/^(?:\d{1,2}:)?\d{1,2}:[0-5]\d$/.test(clock)) return undefined;
    return clock.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0) * 1000;
}

// Read only the server-rendered VR video cards on the public landing page.
// Never relay partner markup, preview media, model cards, or arbitrary links.
export function parseVrPorn(html) {
    const items = new Map();
    for (const section of html.split(/<article\s+/i).slice(1)) {
        const end = section.indexOf('</article>');
        if (end < 0 || end > 50000 || !/^class="ui-video-card(?:\s|")/.test(section)) continue;
        const card = section.slice(0, end);
        const link = card.match(/<a\s[^>]*>/i)?.[0];
        const img = card.match(/<img\s[^>]*>/i)?.[0];
        const path = attribute(link, 'href');
        const title = attribute(link, 'title').trim().slice(0, 180);
        // The automatic format can negotiate AVIF that the deployed censor
        // cannot decode. Request a JPEG at the same dimensions instead.
        const image = attribute(img, 'src').replace(',f=auto,', ',f=jpeg,');
        if (!/^\/[a-z0-9][a-z0-9-]{0,239}\/$/.test(path) || !title || items.has(path)) continue;
        if (!/\bvr porn video\b/i.test(attribute(img, 'alt')) || !isVrPornPoster(image)) continue;
        items.set(path, { path, title, image, durationMs: durationOf(card) });
        if (items.size === 48) break;
    }
    return [...items.values()];
}

async function load(fetchImpl) {
    const response = await fetchImpl(HOME, {
        headers: { Accept: 'text/html' }, redirect: 'error', signal: AbortSignal.timeout(8000)
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) {
        throw Error('Unexpected catalogue response ' + response.status);
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) throw Error('Catalogue too large');
        chunks.push(chunk);
    }
    const items = parseVrPorn(Buffer.concat(chunks).toString('utf8'));
    if (!items.length) throw Error('No matching video cards');
    return items;
}

export function mountVrPorn(app, fetchImpl = (...args) => fetch(...args)) {
    // Cache only the source list. Decide which images to serve on every request.
    let cached = [];
    let lastSuccess = 0;
    let refreshAt = 0;
    let pending;
    async function refresh() {
        try {
            cached = await load(fetchImpl);
            lastSuccess = Date.now();
            refreshAt = lastSuccess + 15 * 60_000;
        } catch (error) {
            console.warn('[vrporn] ' + error.message);
            refreshAt = Date.now() + 60_000;
        } finally {
            pending = undefined;
        }
    }
    app.get('/api/vrporn', rateLimit({ windowMs: 60_000, max: 120 }), async (req, res) => {
        if (Date.now() >= refreshAt) pending ??= refresh();
        if (!cached.length || Date.now() - lastSuccess >= 6 * 3600_000) await pending;
        const items = Date.now() - lastSuccess < 6 * 3600_000 ? cached : [];
        const { covered } = viewFor(req);
        res.set('Cache-Control', 'private, no-store');
        res.status(items.length ? 200 : 503).json({
            covered,
            items: covered ? items.map((item) => ({ ...item, image: signedMediaUrl(item.image) })) : items
        });
    });
}
