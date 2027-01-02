import express from 'express';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { BRAND, DLNA_FRIENDLY_NAME } from '../brand.js';
import { buildLibrary, localPathFor, MEDIA_DIR } from './library.js';
import { GUIDES, guidePath, publishedGuides } from './guides.js';
import { channelSlugs, getDb, sessions } from './db/index.js';
import { getStorage, assertSafeKey } from './storage/index.js';
import { attachUser } from './auth/middleware.js';
import { clearTracking } from './privacy.js';
import { newsletter } from './newsletter/routes.js';
import { startNewsletter } from './newsletter/queue.js';
import { mountAffiliates } from './routes/affiliates.js';
import { mountAuth } from './auth/routes.js';
import { configureSuperuser } from './auth/superuser.js';
import { assertSigningKeyConfigured } from './auth/tokens.js';
import { mountIdentity } from './identity/routes.js';
import { mountIdentityReturn } from './identity/return-page.js';
import { mountVisitorGate } from './identity/visitor-gate.js';
import { assertIdentityConfigured, getProvider, identityEnforced, identityGaps } from './identity/providers.js';
import { jurisdictionBanner } from './identity/jurisdiction.js';
import { runIdentitySweep } from './identity/retention.js';
import { mountCreator } from './routes/creator.js';
import { mountViewer } from './routes/viewer.js';
import { mountProfiles } from './routes/profiles.js';
import { mountChannels } from './routes/channels.js';
import { resolveChannel } from './channels/index.js';
import { mountRecordings } from './routes/recordings.js';
import { mountStars } from './routes/stars.js';
import { mountCams } from './routes/cams.js';
import { mountBang } from './routes/bang.js';
import { mountScenePreviews } from './routes/scene-previews.js';
import { mountVrPorn } from './routes/vrporn.js';
import { mountAebn } from './routes/aebn.js';
import { mountMedia } from './routes/media.js';
import { mountHouseAds } from './routes/house.js';
import { mountCredits } from './credits/index.js';
import { paymentsBanner } from './credits/providers.js';
import { mountUnsubscribe } from './mail/unsubscribe.js';
import { mailBanner } from './mail/providers.js';
import { mountDeoVR } from './deovr.js';
import { mountPlaylist } from './playlist.js';
import { mountArt } from './art.js';
import { DlnaServer, lanAddress } from './dlna.js';
import { queueStats } from './media/jobs.js';
import { mountLive, startLive, stopLive, liveBanner, sessions as liveSessions } from './live/index.js';
import { recorders } from './live/recording.js';
import {
    mountTranscode,
    startTranscode,
    stopTranscode,
    transcodeBanner
} from './transcode/index.js';

/**
 * ProjectAVR application server.
 *
 * Stateless by construction: no sessions in memory, no catalog owned by a
 * particular node, no upload state that only one machine knows about. Any
 * request can be served by any node, which is the precondition for scaling
 * horizontally rather than buying a bigger box.
 *
 * See the README's scaling section for what that does and does not buy you.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const PORT = Number(process.env.PORT || 8080);
const TRUST_PROXY = process.env.AVR_TRUST_PROXY ?? '1';

/**
 * DLNA binds UDP port 1900 for SSDP, which exactly one process can own.
 *
 * Under the cluster supervisor only the first worker advertises; the rest serve
 * HTTP only. All workers can still answer the DLNA HTTP routes, because those
 * are stateless and the load balancer (or the OS, for cluster) spreads them.
 */
const ENABLE_DLNA = process.env.AVR_DLNA !== '0' && (process.env.AVR_WORKER_INDEX ?? '0') === '0';

const app = express();

app.disable('x-powered-by');

// Behind a load balancer, req.ip and req.protocol are only correct with this
// set - and the rate limiter keys on req.ip, so getting it wrong would bucket
// every user together under the balancer's address.
app.set('trust proxy', TRUST_PROXY === '0' ? false : TRUST_PROXY);

let canonicalCache = { key: null, hostname: null, origin: null };

/**
 * The one address this site answers to, from `AVR_PUBLIC_URL`.
 *
 * Read per request rather than at import, because the tests set the variable
 * after this module has loaded and {@link credentialedOrigins} already has to
 * do the same. The parse is cached on the raw string, so the steady state is a
 * string compare. `hostname` drops any port, which is what `req.hostname` is
 * also going to have done by the time the two are compared.
 *
 * @returns {{hostname: string|null, origin: string|null}}
 */
function canonical() {
    const key = process.env.AVR_PUBLIC_URL ?? '';
    if (canonicalCache.key === key) return canonicalCache;

    let hostname = null;
    let origin = null;

    try {
        const url = new URL(key);
        hostname = url.hostname;
        origin = url.origin;
    } catch {
        // Unset or malformed means no canonical address is known, and the
        // redirect below turns itself off rather than inventing one. That is
        // the dev and test case, where there is no `www` to send anywhere.
    }

    canonicalCache = { key, hostname, origin };
    return canonicalCache;
}

/**
 * Paths that serve public bytes with no cookie behind them.
 *
 * `*` with no credentials is the combination the specification makes safe: the
 * browser will not attach cookies to such a request, so another origin gets
 * exactly what it would get by fetching the address from its own server and
 * nothing more. Everything here is already open to whoever knows the address —
 * `/stream` is key-based, `/playlist.m3u` and `/deovr/u` carry their token in
 * the query, `/dlna` is a LAN protocol — so CORS was never what protected them.
 *
 * And the cross-origin read here is real rather than hypothetical: HLS is
 * fronted by a CDN, so a page on this origin loading `/live/hls` is loading it
 * from an edge hostname, which is what {@link docs/LIVE.md} means when it says
 * those segments are served with `Access-Control-Allow-Origin: *`. A headset
 * browser or a DeoVR shell is the same case.
 *
 * `/live/transcode` is deliberately *not* here. It shares the prefix but it is
 * a diagnostics endpoint, not media.
 *
 * Two pieces of middleware below read this, which is why it sits ahead of
 * both: it is also the list of paths the `www` redirect must leave alone.
 */
const PUBLIC_MEDIA = /^\/playlist\.m3u$|^\/(?:stream|media|art|dlna|deovr|delivery|live\/hls)(?:\/|$)/;

/**
 * Send `www` to the apex, once and permanently.
 *
 * Both names resolve here and the proxy serves them from a single block, so
 * `https://www.lustxr.com/` and `https://lustxr.com/` were two live addresses
 * for one page. Google indexed them separately and split the ranking signals
 * between them — Search Console has impressions recorded against each. Every
 * page already declares the apex canonical and Google usually honours that in
 * the end, but a hint it is free to overrule is weaker than a redirect, and
 * the cheapest time to consolidate is while the numbers are still small.
 *
 * It closes a smaller gap too: `AVR_PUBLIC_URL` is the apex, so `www` was
 * never in the credentialed-origin set and a visitor who landed there was on
 * an address the rest of this server does not recognise as itself.
 *
 * Deliberately narrow, on three counts:
 *
 * - `GET` and `HEAD` only. Much of the world re-sends a 301'd `POST` as a
 *   `GET` and drops the body, and nothing is gained by risking that — a
 *   crawler only ever asks for these two, and so does a browser that is
 *   reading a page.
 * - Never an upgrade request. The live relay is a WebSocket through this same
 *   proxy, and a socket client is under no obligation to follow a redirect
 *   issued in the middle of a handshake.
 * - Never {@link PUBLIC_MEDIA}. Those paths are the ones answered to things
 *   that are not browsers — a DLNA renderer, a DeoVR or Play'a shell, a CDN
 *   edge pulling HLS — and a redirect on a ranged read is the kind of thing
 *   such a client is entitled to handle badly. They are also bytes rather
 *   than pages, so no search engine was going to rank them and there is
 *   nothing to consolidate.
 *
 * None of the three gives anything up, because nothing machine-facing is ever
 * issued on `www` in the first place: every address this server hands out is
 * built from `AVR_PUBLIC_URL`, and {@link docs/LIVE.md} pairing URLs are no
 * exception. The carve-outs are there so that stays true by construction
 * rather than by everyone remembering it.
 */
app.use((req, res, next) => {
    const { hostname, origin } = canonical();
    const redirectable = req.method === 'GET' || req.method === 'HEAD';

    if (
        hostname &&
        origin &&
        redirectable &&
        !req.headers.upgrade &&
        !PUBLIC_MEDIA.test(req.path) &&
        req.hostname === `www.${hostname}`
    ) {
        return res.redirect(301, `${origin}${req.originalUrl}`);
    }

    next();
});

// Compress JSON and manifests. Video is already compressed, and running it
// through gzip would burn CPU for nothing.
app.use(
    compression({
        filter: (req, res) => {
            const type = res.getHeader('Content-Type') ?? '';
            if (/^(video|image)\//.test(String(type))) return false;
            return compression.filter(req, res);
        }
    })
);

app.use(cookieParser());

let originCache = { key: null, set: null };

/**
 * The origins allowed to make *credentialed* cross-origin requests.
 *
 * Same origin needs no entry: a browser does not apply CORS to a page reading
 * its own server. This set is only for a *different* origin reading a response
 * that was produced with this visitor's cookies, so every entry is a site
 * trusted to act as them. `AVR_PUBLIC_URL` is the canonical address and is
 * always in; `AVR_CORS_ORIGINS` is a comma-separated list for anything else.
 *
 * Both unset means nothing is allowed, which is the right answer for a
 * deployment whose only client is its own page — and that is this one, where
 * every request `src/` makes is a relative path.
 *
 * @returns {Set<string>}
 */
function credentialedOrigins() {
    const key = `${process.env.AVR_PUBLIC_URL ?? ''}|${process.env.AVR_CORS_ORIGINS ?? ''}`;
    if (originCache.key === key) return originCache.set;

    const set = new Set();
    const configured = [process.env.AVR_PUBLIC_URL, ...String(process.env.AVR_CORS_ORIGINS ?? '').split(',')];

    for (const entry of configured) {
        const value = String(entry ?? '').trim();
        if (!value) continue;

        try {
            set.add(new URL(value).origin);
        } catch {
            // A typo drops that one entry rather than throwing. This runs per
            // request, and the failure direction is the safe one: an origin
            // that cannot be parsed is an origin that is not trusted.
        }
    }

    originCache = { key, set };
    return set;
}

/**
 * CORS, split by what the response is allowed to contain.
 *
 * This used to reflect whatever `Origin` arrived and send
 * `Access-Control-Allow-Credentials: true` alongside it, which is the one
 * combination that means "any website on the internet may read this visitor's
 * private responses". It was a permissive default from the first commit rather
 * than a decision, and nothing ever needed it: no browser client of this server
 * is cross-origin. The cookies are all `SameSite=Lax`, which is what kept the
 * reflection from being exploitable in a current browser — but that is one
 * mitigation deep, and it does not cover a bearer token or a shared cache.
 *
 * So: public bytes get `*` and no credentials; a recognised origin gets itself
 * and credentials; anything else gets no `Access-Control-*` header at all.
 */
app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');

    if (PUBLIC_MEDIA.test(req.path)) {
        res.set('Access-Control-Allow-Origin', '*');
        res.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
        // `Range` is not a safelisted request header, so a byte-range read from
        // a browser preflights; `SOAPAction` is how a DLNA control point names
        // the action it is invoking.
        res.set('Access-Control-Allow-Headers', 'Range, Content-Type, SOAPAction');
        res.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    } else {
        // The answer below depends on who asked, so it must not be cached as
        // though it did not. Without this a shared cache can hand one origin's
        // approval to the next origin that asks for the same URL.
        res.vary('Origin');

        const origin = req.headers.origin;

        if (origin && credentialedOrigins().has(origin)) {
            res.set('Access-Control-Allow-Origin', origin);
            res.set('Access-Control-Allow-Credentials', 'true');
            res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
            // Short on purpose. `X-AVR-Consent-Version` is absent deliberately:
            // the selfie routes put the consent version in a header precisely so
            // that posting a photograph preflights, and leaving that header
            // un-allowed is what makes the preflight refuse. See the age-check
            // section of docs/STATE-AGE-LAWS.md. Do not add it here.
            res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        }

        // Otherwise nothing. A simple cross-origin request still reaches the
        // route — CORS governs whether the response may be *read*, not whether
        // it is sent — but the page that made it cannot see what came back, and
        // anything carrying JSON or a custom header never gets past preflight.
    }

    if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
    }
    next();
});

// SOAP bodies arrive as XML; keep them raw for the DLNA control endpoint.
app.use('/dlna/control', express.raw({ type: () => true, limit: '512kb' }));

// Every route below can read req.auth; none of them require it.
app.use(attachUser);

// Fail fast on misconfiguration rather than at the first sign-in.
assertSigningKeyConfigured();
assertIdentityConfigured();
getDb();

// After `getDb()`, because it writes to the users table, and at boot because
// the environment is the only place this role can come from.
configureSuperuser();

/* --------------------------------------------------------------- streaming -- */

/**
 * The delivery path.
 *
 * With remote storage this is a 302 to a CDN edge or a presigned bucket URL,
 * and the app is out of the data path for the rest of the stream - that is the
 * property that makes concurrency someone else's problem.
 *
 * With local storage it falls back to serving the bytes itself, which works but
 * puts a hard ceiling on concurrent viewers equal to what one machine's disk
 * and NIC can sustain.
 */
app.get('/stream/*', async (req, res) => {
    const key = decodeURIComponent(String(req.params[0] ?? ''));

    try {
        assertSafeKey(key);
    } catch {
        res.status(400).send('Bad key');
        return;
    }

    const storage = getStorage();

    if (storage.isRemote) {
        // Short cache so the redirect itself is cheap but a signed URL never
        // outlives its signature in a shared cache.
        res.set('Cache-Control', 'private, max-age=60');
        res.redirect(302, storage.deliveryUrl(key));
        return;
    }

    const file = storage.localPath(key);

    if (!file || !fs.existsSync(file)) {
        res.status(404).send('Not found');
        return;
    }

    res.set('Cache-Control', 'public, max-age=86400, immutable');
    res.sendFile(file, { acceptRanges: true });
});

/* ------------------------------------------------------------------- media -- */

/**
 * Byte-range serving for the filesystem library.
 *
 * Range support is not optional: every native VR player seeks by requesting
 * byte ranges, and one that gets a 200 with the whole file will either refuse
 * to scrub or restart the download on every seek.
 */
app.use(
    '/media',
    express.static(MEDIA_DIR, {
        acceptRanges: true,
        cacheControl: true,
        maxAge: '1h',
        dotfiles: 'ignore'
    })
);

/**
 * Alias presenting a file under its conventional name, so SkyBox, Pigasus and
 * Whirligig can read the layout from the last path segment.
 *
 * `?rendition=<name>` picks one rung of the packaged ladder. The filename in
 * the path is decoration for the player's benefit and is never resolved against
 * the filesystem - which is also what keeps this route from being a traversal
 * primitive. Without it, the request means the whole title, as before.
 */
app.get('/media/by-name/:id/:filename', async (req, res) => {
    const { items } = await buildLibrary();
    const item = items.find((i) => i.id === req.params.id);

    if (!item) {
        res.status(404).send('Not found');
        return;
    }

    const wanted = req.query.rendition ? String(req.query.rendition) : null;
    if (wanted) {
        const codec = req.query.codec ? String(req.query.codec) : null;
        const rendition = (item.renditions ?? []).find(
            (r) => r.name === wanted && (!codec || r.codec === codec)
        );
        const url = rendition?.mp4 || rendition?.hls;

        if (!url) {
            res.status(404).send('No such rendition');
            return;
        }

        res.redirect(302, url);
        return;
    }

    if (!item.local || !item.filename) {
        res.redirect(302, item.src);
        return;
    }

    const file = localPathFor(item);
    if (!file || !fs.existsSync(file)) {
        res.status(404).send('Not found');
        return;
    }

    res.sendFile(file, { acceptRanges: true, headers: { 'Content-Type': item.mime || 'video/mp4' } });
});

/* --------------------------------------------------------------------- api -- */

mountAuth(app);
mountAffiliates(app);
app.post('/api/privacy/clear', clearTracking);
app.use('/api/newsletter', newsletter);
app.get('/marketing', (req, res) => {
    res.set({ 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
    res.sendFile(path.join(ROOT, 'public', 'marketing.html'));
});
mountIdentity(app);

// The signed-out half of the age gate. Separate from `mountIdentity` because
// nothing under it requires an account and the front page needs it before it
// has one - see `server/identity/visitor-gate.js`.
mountVisitorGate(app);
mountViewer(app);
mountCreator(app);
mountProfiles(app);
mountChannels(app);
mountCredits(app);
mountRecordings(app);
mountStars(app);
mountCams(app);
mountBang(app);
mountVrPorn(app);
mountScenePreviews(app);
mountAebn(app);

// Covers partner artwork for a visitor who has not verified. Mounted beside
// the routes that mint its URLs rather than with the static handlers: it
// serves images, but what it is is the other half of `mountBang`, `mountAebn`
// and the star pages - see `server/media/proxy.js`.
mountMedia(app);
mountHouseAds(app);

mountLive(app);

// Claims `/live/hls` and `/live/transcode`, so it has to come before the
// `/live/:sessionId` monitor route further down or the catch-all takes them.
mountTranscode(app);

app.get('/api/health', async (req, res) => {
    const { items } = await buildLibrary();

    res.json({
        ok: true,
        lan: lanAddress(),
        port: PORT,
        pid: process.pid,
        titles: items.length,
        storage: getStorage().isRemote ? 's3' : 'local',
        dlna: ENABLE_DLNA,
        live: liveSessions.size,
        worker: queueStats(),
        uptime: Math.round(process.uptime())
    });
});

mountArt(app);
mountDeoVR(app);
mountPlaylist(app);

// Where the identity provider returns the popup. Not under `/api`, and like
// DLNA below it has to claim its path before the SPA fallback - if the
// catch-all answers it with index.html the popup shows the front page, which
// is the bug this page exists to fix.
mountIdentityReturn(app);

// The unsubscribe link in a marketing email. Also not under `/api`, because
// it is a URL a mail client opens rather than something the app calls, and
// also above the fallback for the same reason.
mountUnsubscribe(app);

// DLNA must claim its routes before the SPA fallback, or the catch-all answers
// device discovery with index.html.
const dlna = ENABLE_DLNA ? new DlnaServer({ port: PORT }) : null;
dlna?.mount(app);

/* -------------------------------------------------------------- static app -- */

const DIST = path.join(ROOT, 'dist');

app.get('/affiliates', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(DIST, 'partners.html'));
});

if (fs.existsSync(DIST)) {
    // Hashed asset filenames are safe to cache forever; index.html never is.
    app.use(
        express.static(DIST, {
            setHeaders(res, filePath) {
                if (/\/assets\//.test(filePath)) {
                    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                } else {
                    res.setHeader('Cache-Control', 'no-cache');
                }
            }
        })
    );
    app.use(express.static(path.join(ROOT, 'public')));

    // The live monitor is its own document rather than a route inside the SPA:
    // it holds WebCodecs decoders and a WebGL context that have nothing to do
    // with the browse experience, and a viewer watching a broadcast should not
    // be carrying the catalog, the portal and PlayCanvas along with it.
    app.get(['/live', '/live/:sessionId'], (req, res) => {
        res.set('Cache-Control', 'no-cache');
        res.sendFile(path.join(DIST, 'live.html'));
    });

    /* ------------------------------------------------------------ policy -- */

    // Plain documents, served as files rather than as routes into the app.
    //
    // Three audiences read these and none of them run JavaScript willingly: a
    // Safe Browsing reviewer, a payment processor's compliance desk, and the
    // crawlers that feed generative answers. Routing them through the SPA
    // would mean all three get an empty div and a 2MB download, and would tie
    // a legally required notice to the application booting correctly.
    //
    // Extension-less addresses because that is what gets linked, printed and
    // typed. The files live under `public/legal/` so the static middleware
    // above still serves the stylesheet next to them.
    const POLICY_PAGES = {
        '/terms': 'terms.html',
        '/privacy': 'privacy.html',
        '/2257': '2257.html',
        '/dmca': 'dmca.html',
        '/support': 'support.html'
    };

    for (const [route, file] of Object.entries(POLICY_PAGES)) {
        app.get(route, (_req, res) => {
            res.set('Cache-Control', 'public, max-age=3600');
            res.sendFile(path.join(ROOT, 'public', 'legal', file));
        });
    }

    // Guides, the same way. Routed while still drafts; see `guides.js` for
    // what decides when one is listed.
    for (const [route, file] of Object.entries(GUIDES)) {
        app.get(route, (_req, res) => {
            res.set('Cache-Control', 'public, max-age=3600');
            res.sendFile(guidePath(file));
        });
    }

    /**
     * The sitemap.
     *
     * Generated rather than checked in, because half of it is channel names
     * and those are rows in a database — a static file would be stale the
     * first time somebody claimed one, and a sitemap listing addresses that
     * 404 is worse than no sitemap at all.
     *
     * Primary names only, and only for accounts that are not disabled. Both
     * of those are enforced in the query (`publicPrimaries`) rather than here.
     *
     * Deliberately absent: `/live` and `/live/:id`, which robots.txt already
     * disallows and which stop existing when a broadcast ends, and `/creator`
     * and `/profile`, which render nothing without a session.
     */
    app.get('/sitemap.xml', (_req, res) => {
        const base = 'https://lustxr.com';

        // The policy pages are listed, at a low priority, on purpose. They
        // are not traffic and they are not meant to be, but they are the
        // pages that answer "is this site what it says it is" - and a crawler
        // that has never fetched them cannot weigh them.
        const urls = [
            { loc: '/', priority: '1.0', changefreq: 'hourly' },
            { loc: '/terms', priority: '0.4', changefreq: 'yearly' },
            { loc: '/privacy', priority: '0.4', changefreq: 'yearly' },
            { loc: '/2257', priority: '0.4', changefreq: 'yearly' },
            { loc: '/dmca', priority: '0.4', changefreq: 'yearly' },
            { loc: '/support', priority: '0.5', changefreq: 'monthly' }
        ];

        for (const route of publishedGuides()) {
            urls.push({ loc: route, priority: '0.7', changefreq: 'monthly' });
        }

        let channels = [];
        try {
            channels = channelSlugs.publicPrimaries();
        } catch (err) {
            // A sitemap missing its channels is still a useful sitemap, and a
            // 500 here would teach a crawler to stop asking for it.
            console.warn(`[sitemap] could not list channels: ${err.message}`);
        }

        for (const { slug } of channels) {
            urls.push({ loc: `/${slug}`, priority: '0.8', changefreq: 'daily' });
        }

        const body =
            '<?xml version="1.0" encoding="UTF-8"?>\n' +
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
            urls
                .map(
                    (u) =>
                        `    <url><loc>${base}${u.loc}</loc>` +
                        `<changefreq>${u.changefreq}</changefreq>` +
                        `<priority>${u.priority}</priority></url>`
                )
                .join('\n') +
            '\n</urlset>\n';

        res.set('Content-Type', 'application/xml; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=3600');
        res.send(body);
    });

    // Addresses the site actually answers for. Must agree with `APP_PATHS` and
    // `channelSlugFrom` in `src/main.js`: that pair decides what the page does
    // with a path, this pair decides whether the path was ever real.
    const APP_PATHS = new Set(['/', '/index.html', '/creator', '/profile']);
    const CHANNEL_SLUG = /^\/([a-z0-9][a-z0-9-]{1,28}[a-z0-9])\/?$/;

    function isRealAddress(pathname) {
        if (APP_PATHS.has(pathname)) return true;

        const match = CHANNEL_SLUG.exec(pathname.toLowerCase());
        return match ? Boolean(resolveChannel(match[1])) : false;
    }

    // The SPA still boots on a miss - an unrecognised name is supposed to land
    // on the catalogue, not on an error page - but the *status* has to tell the
    // truth, and until now it did not. Answering every invented path with 200
    // means `lustxr.com/<anything an attacker types>` is a live page on this
    // domain: not just a soft-404 that confuses a crawler, but the signature
    // Safe Browsing's social-engineering classifier looks for, because it is
    // what a host serving somebody else's phishing kit looks like from outside.
    // Status and body are independent, so a 404 costs the visitor nothing.
    app.get('*', (req, res) => {
        res.set('Cache-Control', 'no-cache');
        res.status(isRealAddress(req.path) ? 200 : 404);
        res.sendFile(path.join(DIST, 'index.html'));
    });
} else {
    app.use(express.static(path.join(ROOT, 'public')));
}

/* ------------------------------------------------------------ error handler -- */

app.use((err, req, res, next) => {
    if (res.headersSent) {
        next(err);
        return;
    }

    console.error('[error]', req.method, req.path, err.message);

    // Never leak internals to the client; the log above has the detail.
    res.status(err.status || 500).json({ error: err.expose ? err.message : 'Internal server error' });
});

/* ------------------------------------------------------------------- start -- */

export function start() {
    // No host, so the bind is dual-stack: a headset or a phone that resolves
    // this machine over IPv6 reaches the same listener as one using the LAN
    // IPv4. Binding `0.0.0.0` refuses the IPv6 half outright.
    const server = app.listen(PORT, async () => {
        const lan = lanAddress();
        const { items } = await buildLibrary();
        const storage = getStorage();

        // Probes for FFmpeg and starts watching the session registry. Awaited
        // here only so the banner can report what it found.
        await startTranscode();

        // The recorder needs the same binary and its own scratch directory.
        // Sweeping is safe here and only here: nothing is recording yet, so
        // anything left behind is an unfinalised file from a crash.
        await recorders.probeFfmpeg();
        await recorders.sweepScratch();

        console.log(`\n  ${BRAND}  (pid ${process.pid})`);
        console.log(`  ─────────────────────────────────────────────`);
        console.log(`  Library      ${items.length} title${items.length === 1 ? '' : 's'}`);
        console.log(`  Storage      ${storage.isRemote ? 's3 / cdn (bytes bypass this process)' : 'local disk (bytes proxied)'}`);
        console.log(`  Worker       ${queueStats().workerEnabled ? 'enabled in-process' : 'disabled (external worker expected)'}`);
        console.log(`  Web app      http://${lan}:${PORT}/`);
        console.log(`  Creators     http://${lan}:${PORT}/creator`);
        console.log(`  DeoVR/Play'a http://${lan}:${PORT}/deovr`);
        console.log(`  Playlist     http://${lan}:${PORT}/playlist.m3u`);
        if (ENABLE_DLNA) console.log(`  DLNA         "${DLNA_FRIENDLY_NAME}" (SkyBox, Pigasus)`);
        // Deliberately localhost rather than the LAN address every other line
        // uses. The monitor decodes with WebCodecs, which browsers expose only
        // in a secure context, so `http://<lan>:<port>/live` fails with an
        // unsupported-browser-looking error even on this machine. localhost is
        // treated as secure; watching from another device needs HTTPS.
        console.log(`  Live monitor http://localhost:${PORT}/live  (localhost: WebCodecs needs a secure context)`);
        for (const [label, value] of liveBanner()) {
            console.log(`  ${label.padEnd(12)} ${value}`);
        }
        for (const line of transcodeBanner()) console.log(line);

        // Said out loud, every start. A stub that approves every document and
        // every face is indistinguishable from a working identity gate from
        // the outside - that is the whole reason it is useful in tests, and
        // the whole reason running one unannounced is dangerous.
        const provider = getProvider();
        console.log(
            `  Identity     ${provider.name}${identityEnforced() ? ', enforced' : ''}` +
                (provider.isMock ? '  ⚠ STUB — approves every document and every face' : '')
        );
        if (provider.isMock) {
            console.log(`               set AVR_PERSONA_API_KEY + template ids for real checks; see docs/IDENTITY.md`);
        }
        for (const gap of identityGaps()) {
            console.log(`               ⚠ ${gap} is not set — that check cannot run`);
        }

        // Which viewers get a document check and which get a button, said out
        // loud for the third time on the same reasoning: a deployment with no
        // geolocation in front of it looks, from in here, exactly like one that
        // has it and is seeing only traffic from states with no statute.
        console.log(`  ${jurisdictionBanner()}`);

        // Same reasoning, for the same reason: a payment provider that grants
        // credits without taking money looks exactly like one that works.
        console.log(`  ${paymentsBanner()}`);

        // And again: a mailer that delivers nothing reports every send as a
        // success, so the only way to notice is to be told at boot.
        console.log(`  ${mailBanner()}`);

        console.log('');
    });

    // Long-lived video responses must not be cut off mid-stream by a short
    // default timeout.
    server.requestTimeout = 0;
    server.headersTimeout = 65_000;
    server.keepAliveTimeout = 61_000;

    dlna?.start();

    // The relay attaches to this server's `upgrade` event, so it can only be
    // started once the server exists.
    startLive(server);

    // Housekeeping. Safe to run on every node; the delete is idempotent.
    const prune = setInterval(() => {
        try {
            sessions.pruneExpired();
            runIdentitySweep();
        } catch (err) {
            console.warn('[prune] failed:', err.message);
        }
    }, 3600_000);
    prune.unref();

    const shutdown = () => {
        dlna?.stop();
        stopTranscode();
        stopLive();

        // Every recording in progress is finished rather than dropped. FFmpeg
        // writes the MP4 index on its way out, so a killed recorder costs the
        // creator the whole file - a deploy should not do that.
        recorders.stopAll().catch(() => {});
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 5000).unref();
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    server.once('close', startNewsletter());
    return server;
}

// Start when this module is the entry point. The cluster supervisor forks this
// same file, so workers take this branch too; importing it for tests does not.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
    start();
}

export { app };
