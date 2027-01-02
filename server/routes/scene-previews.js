import { Router } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { presignUrl } from '../storage/sigv4.js';
import { rateLimit } from '../auth/middleware.js';
import { viewFor } from '../media/view.js';
import { FPS, SEGMENT_SECONDS, timeline, renderSegment } from '../../services/censor/src/video.js';

const ROOT = '/api/scene-previews';
const PARTNERS = new Map([['VR Bangers', 'vrbangers.com'], ['VRB Trans', 'vrbtrans.com'], ['VRB Gay', 'vrbgay.com']]);

export function parseDirectory(rows) {
    const scenes = new Map();
    if (!Array.isArray(rows) || !rows.length || rows.length > 10000) throw Error('Invalid preview directory');
    for (const row of rows) {
        const { id, title, brand, video, poster, duration, href } = row;
        const dest = new URL(href);
        if (!/^UZ-\d{4}$/.test(id) || scenes.has(id) || typeof title !== 'string' || !title.trim() ||
            !Number.isFinite(duration) || duration <= 0 || duration > 900 ||
            !PARTNERS.has(brand) || dest.origin !== 'https://' + PARTNERS.get(brand) ||
            dest.username || dest.password || !dest.pathname.startsWith('/video/') || !dest.searchParams.get('link_data') ||
            !video.startsWith('Trailers/' + brand + '/') || !/^[a-zA-Z0-9_-]+\.mp4$/.test(video.split('/')[2]) || video.split('/').length !== 3 ||
            !['jpg','png','webp'].some(ext => poster === 'Covers/' + brand + '/' + id + '.' + ext)) {
            throw Error('Invalid preview entry');
        }
        scenes.set(id, { id, title, brand, video, poster, duration, href });
    }
    return scenes;
}

function archive() {
    const credentials = defaultProvider();
    const region = process.env.AVR_PREVIEW_REGION || 'us-east-2';
    const bucket = process.env.AVR_PREVIEW_BUCKET || 'lustxr-unzipvr-f157ce26bf';
    const host = bucket + '.s3.' + region + '.amazonaws.com';
    const sign = async key => presignUrl({ ...await credentials(), host, region, key, expiresIn: 180 });
    const read = async (key, options = {}) => fetch(await sign(key), {
        ...options, redirect: 'error', signal: options.signal || AbortSignal.timeout(15000)
    });
    return { sign, read };
}

export function playlist(scene) {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS',
        '#EXT-X-TARGETDURATION:' + SEGMENT_SECONDS, '#EXT-X-MEDIA-SEQUENCE:0'];
    for (const [i, part] of timeline(scene.duration).entries()) {
        lines.push('#EXTINF:' + (part.count / FPS).toFixed(6) + ',', i + '.ts');
    }
    return [...lines, '#EXT-X-ENDLIST', ''].join('\n');
}

// Only masked segments enter this cache. Limit both resident memory and
// concurrent native jobs, including requests for many different scene IDs.
function segmentPool(store, render) {
    const cache = new Map();
    const inflight = new Map();
    let bytes = 0;
    return async (scene, index, part) => {
        const key = scene.video + '/' + index;
        if (cache.has(key)) return cache.get(key);
        if (inflight.has(key)) return inflight.get(key);
        if (inflight.size >= 2) throw Error('Censor busy');
        const task = (async () => {
            const result = await render(await store.sign(scene.video), part);
            cache.set(key, result);
            bytes += result.length;
            while (bytes > 48 * 1024 * 1024) {
                const oldest = cache.keys().next().value;
                bytes -= cache.get(oldest).length;
                cache.delete(oldest);
            }
            return result;
        })();
        inflight.set(key, task);
        try { return await task; } finally { inflight.delete(key); }
    };
}

export function mountScenePreviews(app, { store = archive(), view = viewFor, render = renderSegment } = {}) {
    const router = Router();
    const segment = segmentPool(store, render);
    let directory, expires = 0, loading;
    async function load() {
        const response = await store.read('Directory/scenes.json');
        if (!response.ok || Number(response.headers.get('content-length')) > 8_000_000) throw Error('Directory unavailable');
        directory = parseDirectory(await response.json());
        expires = Date.now() + 15 * 60_000;
    }
    router.use((req, res, next) => {
        res.set({ 'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
            'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
        res.vary('Cookie');
        next();
    });
    router.use(rateLimit({ windowMs: 60000, max: 360 }));
    const route = (fn) => async (req, res) => {
        try {
            const { covered } = view(req);
            if (Date.now() >= expires) {
                loading ??= load().finally(() => { loading = undefined; });
                await loading;
            }
            const scene = directory.get(req.params.id);
            if (req.params.id && !scene) return res.sendStatus(404);
            await fn(req, res, scene, covered);
        } catch {
            if (!res.headersSent && !res.destroyed) res.set('Retry-After', '3').sendStatus(503);
            else if (!res.destroyed) res.destroy();
        }
    };
    router.get('/', route((req, res, _, covered) => {
        res.json({ covered, items: Array.from(directory.values(), ({ id, title, brand, duration }) =>
            ({ id, title, brand, duration })) });
    }));
    router.get('/:id/full', route((req, res, scene, covered) => {
        if (covered) return res.sendStatus(403);
        res.redirect(302, scene.href);
    }));
    router.get('/:id/stream', route((req, res, scene, covered) => {
        res.redirect(302, ROOT + '/' + scene.id + (covered ? '/masked.m3u8' : '/original.mp4'));
    }));
    router.get('/:id/masked.m3u8', route((req, res, scene) => {
        res.type('application/vnd.apple.mpegurl').send(playlist(scene));
    }));
    router.get('/:id/:index(\\d+).ts', rateLimit({ windowMs: 60000, max: 75 }), route(async (req, res, scene) => {
        const index = Number(req.params.index);
        const part = timeline(scene.duration)[index];
        if (!part) return res.sendStatus(404);
        if (req.method === 'HEAD') return res.type('video/mp2t').end();
        res.type('video/mp2t').send(await segment(scene, index, part));
    }));
    const media = video => route(async (req, res, scene, covered) => {
        if (video && covered) return res.sendStatus(403);
        const key = video ? scene.video : covered ? 'Covered/v1/' + scene.id + '.jpg' : scene.poster;
        const headers = {};
        if (video && req.headers.range) {
            if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(req.headers.range)) return res.sendStatus(416);
            headers.Range = req.headers.range;
        }
        const stop = new AbortController();
        res.once('close', () => stop.abort());
        const response = await store.read(key, { headers, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(300000)]) });
        if (!response.ok || !response.body) {
            await response.body?.cancel();
            if (response.status === 416) return res.sendStatus(416);
            throw Error('Media unavailable');
        }
        res.status(response.status).type(video ? 'video/mp4' : key.endsWith('.png') ? 'image/png' : key.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
        for (const h of ['content-length', 'content-range', 'accept-ranges']) {
            const value = response.headers.get(h);
            if (value) res.set(h, value);
        }
        if (req.method === 'HEAD') { await response.body.cancel(); res.end(); return; }
        await pipeline(Readable.fromWeb(response.body), res);
    });
    router.get('/:id/cover', media(false));
    router.get('/:id/original.mp4', media(true));
    router.use((req, res) => res.sendStatus(404));
    app.use(ROOT, router);
}
