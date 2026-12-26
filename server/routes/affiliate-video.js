import express from 'express';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { getDb } from '../db/index.js';
import { rateLimit } from '../auth/middleware.js';
import { getStorage, assertSafeKey } from '../storage/index.js';
import { sessions } from '../live/sessions.js';
import { rooms } from '../live/rooms.js';
import { ratesFor } from '../live/billing.js';
import { OUTPUT_ROOT, playlistFor } from '../transcode/index.js';

const base = '/api/affiliates/v1';
const list = name => (process.env[name] || '').split(',').map(x => x.trim()).filter(Boolean);
const missing = res => res.status(404).json({ error: 'Media unavailable.' });

function authorize(req, res, next) {
    const key = /^Bearer (lx_[\w-]{43})$/i.exec(req.get('authorization') || '')?.[1];
    const digest = key && createHash('sha256').update(key).digest('hex');
    const db = getDb();
    const now = Date.now();
    const window = Math.floor(now / 60000);
    // Count across workers. Rotating a key does not reset the account quota.
    const row = digest && db.prepare(`UPDATE affiliates SET api_calls=api_calls+1,last_call=?,
        window_calls=CASE WHEN window_start=? THEN window_calls+1 ELSE 1 END, window_start=?
        WHERE key_hash=? AND (window_start<>? OR window_calls<600)
        RETURNING streaming,window_calls`).get(now, window, window, digest, window);
    if (!row) {
        if (digest && db.prepare('SELECT 1 FROM affiliates WHERE key_hash=?').get(digest)) {
            return res.set('Retry-After', String(60 - Math.floor(now / 1000) % 60))
                .status(429).json({ error: 'Account request limit reached.' });
        }
        return res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'Valid affiliate key required.' });
    }
    req.streaming = Boolean(row.streaming);
    res.set('X-RateLimit-Remaining', String(600 - row.window_calls));
    next();
}

function requireStream(req, res, next) {
    if (!req.streaming) return res.status(403).json({ error: 'Streaming approval required.' });
    next();
}

// Explicit title IDs keep a recycled slug or newly published draft out of distribution.
function catalogue(streaming, wanted) {
    const ids = new Set(list('AVR_AFFILIATE_ORIGINALS'));
    const exclusive = new Set(list('AVR_AFFILIATE_EXCLUSIVES'));
    const allowed = [...new Set([...ids, ...exclusive])];
    if (wanted && !allowed.includes(wanted)) return [];
    const rows = getDb().prepare(`SELECT id,title,synopsis,genre,projection,stereo,duration,published_at,renditions
        FROM titles WHERE status='published' AND visibility='public'
        AND id IN (SELECT value FROM json_each(?)) ORDER BY published_at DESC,id`)
        .all(JSON.stringify(wanted ? [wanted] : allowed));

    return rows.flatMap(({ renditions, ...row }) => {
        let manifest;
        try { manifest = JSON.parse(renditions); } catch { return []; }
        if (!Array.isArray(manifest?.renditions)) return [];
        const formats = manifest.renditions.filter(r => typeof r?.mp4Key === 'string' && r.mp4Key.endsWith('.mp4') && r.height > 0);
        if (!formats.length) return [];
        const video = {
            ...row, exclusive: exclusive.has(row.id), original: ids.has(row.id),
            formats: formats.map(({ name, width, height, codec, bitrate }, i) => ({
                name, width, height, codec, bitrate,
                stream: streaming ? base + '/videos/' + row.id + '/stream/' + i : null
            }))
        };
        return [{ video, formats }];
    });
}

function sendFile(res, file) {
    res.sendFile(file, { cacheControl: false, acceptRanges: true }, err => {
        if (!err) return;
        if (res.headersSent) return res.destroy();
        if (err.status === 416) return res.status(416).set(err.headers || {}).end();
        missing(res);
    });
}

async function sendVideo(req, res) {
    const rendition = catalogue(true, req.params.id)[0]?.formats[req.params.index];
    if (!rendition?.mp4Key) return missing(res);
    const key = assertSafeKey(rendition.mp4Key);
    const storage = getStorage();
    if (!storage.isRemote) return sendFile(res, storage.localPath(key));

    // Never redirect an API client bearing a credential or disclose a signed storage URL.
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const timer = setTimeout(() => controller.abort(), 15000);
    const upstream = await fetch(storage.deliveryUrl(key, { signed: true, expiresIn: 120 }), {
        headers: req.headers.range ? { Range: req.headers.range } : {},
        signal: controller.signal,
        redirect: 'error'
    }).finally(() => clearTimeout(timer));
    if (![200, 206, 416].includes(upstream.status)) {
        await upstream.body?.cancel();
        return missing(res);
    }
    res.status(upstream.status).type('video/mp4');
    for (const h of ['content-range', 'content-length', 'accept-ranges']) {
        if (upstream.headers.has(h)) res.set(h, upstream.headers.get(h));
    }
    if (req.method === 'HEAD' || upstream.status === 416) {
        await upstream.body?.cancel();
        if (upstream.status === 416) res.removeHeader('content-length');
        return res.end();
    }
    await pipeline(upstream.body, res);
}

export function distributable(session, ready = playlistFor) {
    if (!session?.live || !session.creatorId || !list('AVR_AFFILIATE_MODELS').includes(session.creatorId) ||
        session.hadPrivateTurn || rooms.isPrivate(session) || !ready(session.id)) return false;
    const rates = ratesFor(session, { isPrivate: false });
    return rates['2d'].perMin === 0 && rates['3d'].perMin === 0 &&
        (session.stereo === 'mono' || rates['3d'].available);
}

export function videoApi({ registry = sessions, ready = playlistFor } = {}) {
    const api = express.Router();
    api.use(rateLimit({ max: 2400 }), authorize);
    api.get('/videos', (req, res) => {
        const limit = Number(req.query.limit ?? 20);
        const offset = Number(req.query.offset ?? 0);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
            return res.status(400).json({ error: 'Use limit 1–100 and a nonnegative offset.' });
        }
        const rows = catalogue(req.streaming);
        res.json({ total: rows.length, offset, limit, videos: rows.slice(offset, offset + limit).map(r => r.video) });
    });
    api.get('/videos/:id', (req, res) => {
        const record = catalogue(req.streaming, req.params.id)[0];
        return record ? res.json(record.video) : missing(res);
    });
    api.get('/videos/:id/stream/:index([0-9]+)', requireStream, (req, res, next) => {
        sendVideo(req, res).catch(next);
    });
    api.get('/live', (req, res) => {
        const live = registry.list().filter(s => distributable(s, ready)).map(s => ({
            id: s.id, name: s.name, projection: s.projection, stereo: s.stereo, startedAt: s.startedAt,
            stream: req.streaming ? base + '/live/' + s.id + '/master.m3u8' : null
        }));
        res.json({ live });
    });
    // Relative variant and segment references stay inside this authenticated namespace.
    api.get(/^\/live\/([A-Za-z0-9_-]+)\/(master\.m3u8|\d+p\/(?:stream\.m3u8|seg_\d+\.ts))$/, requireStream, (req, res) => {
        const s = registry.get(req.params[0]);
        if (s?.id !== req.params[0] || !distributable(s, ready)) return missing(res);
        res.type(req.params[1].endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl');
        sendFile(res, OUTPUT_ROOT + '/' + s.id + '/' + req.params[1]);
    });
    api.use((req, res) => missing(res));
    return api;
}
