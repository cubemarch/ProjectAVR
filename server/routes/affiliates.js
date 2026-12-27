import express from 'express';
import { createHash, randomInt } from 'node:crypto';
import { getDb, newToken } from '../db/index.js';
import { getMailProvider } from '../mail/providers.js';
import { privacy } from '../privacy.js';
import { TERMS_VERSION } from '../auth/agreements.js';
import { rateLimit } from '../auth/middleware.js';
import { BRAND } from '../../brand.js';
import { videoApi } from './affiliate-video.js';

const minute = 60000;
const day = 1440 * minute;
const path = '/api/affiliates';
const hash = value => createHash('sha256').update(value).digest('hex');
const sql = query => getDb().prepare(query);
const clean = v => typeof v === 'string' ? v.trim() : '';
const email = v => clean(v).toLowerCase();
const valid = v => v.length <= 254 && /^[a-z0-9_+.%'-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(v);
const cookie = (req, maxAge, scope) => ({
    httpOnly: true, secure: req.secure || process.env.NODE_ENV === 'production',
    sameSite: 'lax', maxAge, path: scope
});
const fail = (res, status, error) => res.status(status).json({ error });

export function creditReferral(req, user) {
    const id = req.cookies?.lx_ref;
    if (!id || !privacy(req).ads) return;
    sql(`UPDATE affiliate_referrals SET signup=? WHERE id=? AND signup IS NULL AND visited>=?
         AND affiliate IN (SELECT code FROM affiliates WHERE email<>?)`)
        .run(user.id, id, Date.now() - 30 * day, email(user.email));
}

export function mountAffiliates(app) {
    app.get('/r/:code', rateLimit({ max: 120 }), (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { code } = req.params;
        const id = newToken();
        if (req.method === 'GET' && privacy(req).ads && sql(`INSERT INTO affiliate_referrals(id,affiliate,visited)
            SELECT ?,code,? FROM affiliates WHERE code=?`).run(id, Date.now(), code).changes) {
            res.cookie('lx_ref', id, cookie(req, 30 * day, '/'));
        }
        res.redirect(302, '/');
    });

    const router = express.Router();
    app.use(path, router);
    router.use((req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        if (req.method === 'POST' && (!req.is('application/json') ||
            (req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin'))) {
            return fail(res, 403, 'Use the affiliate portal to make changes.');
        }
        next();
    });
    router.use('/v1', videoApi());
    router.use(express.json({ limit: '8kb' }));

    router.post('/code', rateLimit({ max: 6 }), async (req, res, next) => {
        try {
            const address = email(req.body.email);
            const name = clean(req.body.name);
            const joining = req.body.join === true;
            if (!valid(address) || (joining && (!name || name.length > 80 || req.body.accept !== true))) {
                return fail(res, 400, 'Check your email, name and terms acceptance.');
            }
            const now = Date.now();
            const provider = getMailProvider();
            if (provider.isStub && (process.env.NODE_ENV === 'production' || process.env.AVR_PUBLIC_URL?.startsWith('https://'))) {
                return fail(res, 503, 'Email delivery is unavailable. Please contact support.');
            }
            sql('DELETE FROM affiliate_challenges WHERE created<?').run(now - 10 * minute);
            const id = newToken();
            const count = sql('SELECT count(*) AS n FROM affiliate_challenges WHERE email=?').get(address).n;
            if (count >= 4) return fail(res, 429, 'Please wait ten minutes before requesting another code.');
            const otp = String(randomInt(10000000, 100000000));
            sql('INSERT INTO affiliate_challenges(id,email,name,digest,created) VALUES(?,?,?,?,?)')
                .run(id, address, joining ? name : '', hash(id + otp), now);
            if (joining || sql('SELECT 1 FROM affiliates WHERE email=?').get(address)) {
                const text = `Your ${BRAND} affiliate code is ${otp}. It expires in 10 minutes. Never share it.`;
                try {
                    await provider.send({ to: address, subject: BRAND + ' affiliate sign-in', text, html: '<p>' + text + '</p>' });
                } catch {
                    sql('DELETE FROM affiliate_challenges WHERE id=?').run(id);
                    return fail(res, 503, 'Could not deliver your code. Please try again later.');
                }
            }
            res.json({ id });
        } catch (error) { next(error); }
    });

    router.post('/verify', rateLimit({ max: 20 }), (req, res) => {
        const id = clean(req.body.id);
        const otp = clean(req.body.code);
        const now = Date.now();
        const challenge = sql(`UPDATE affiliate_challenges SET attempts=attempts+1
            WHERE id=? AND attempts<5 AND created>? RETURNING *`).get(id, now - 10 * minute);
        if (!challenge || !/^\d{8}$/.test(otp) || hash(id + otp) !== challenge.digest ||
            !sql('DELETE FROM affiliate_challenges WHERE id=?').run(id).changes) {
            return fail(res, 400, 'Invalid or expired code. Try again or request a new one.');
        }
        if (challenge.name) {
            sql('INSERT INTO affiliates(code,email,joined,name,terms_version) VALUES(?,?,?,?,?) ON CONFLICT(email) DO NOTHING')
                .run(newToken(12), challenge.email, now, challenge.name, TERMS_VERSION);
        }
        const account = sql('SELECT code FROM affiliates WHERE email=?').get(challenge.email);
        if (!account) return fail(res, 400, 'Register first to create your account.');
        const session = newToken();
        sql('DELETE FROM affiliate_sessions WHERE created<? OR digest=?').run(now - day, hash(req.cookies.lx_partner || ''));
        sql('INSERT INTO affiliate_sessions VALUES(?,?,?)').run(hash(session), account.code, now);
        res.cookie('lx_partner', session, cookie(req, day, path)).json({ ok: true });
    });

    router.use((req, res, next) => {
        const digest = hash(req.cookies.lx_partner || '');
        const session = sql('SELECT * FROM affiliate_sessions WHERE digest=? AND created>?').get(digest, Date.now() - day);
        if (!session) return fail(res, 401, 'Please sign in.');
        req.partner = session.affiliate;
        req.sessionDigest = digest;
        next();
    });
    router.post('/logout', (req, res) => {
        sql('DELETE FROM affiliate_sessions WHERE digest=?').run(req.sessionDigest);
        res.clearCookie('lx_partner', { path }).json({ ok: true });
    });
    router.get('/me', (req, res) => {
        const account = sql(`SELECT code,email,name,joined,website,payout_email,streaming,
            key_hint,key_created,api_calls,last_call FROM affiliates WHERE code=?`).get(req.partner);
        const stats = sql(`SELECT count(*) AS visits,count(signup) AS signups
            FROM affiliate_referrals WHERE affiliate=?`).get(req.partner);
        const paid = sql('SELECT coalesce(sum(cents),0) AS total FROM affiliate_payments WHERE affiliate=?').get(req.partner);
        res.json({ ...account, ...stats, ...paid });
    });
    router.post('/profile', (req, res) => {
        const name = clean(req.body.name);
        const website = clean(req.body.website);
        if (!name || name.length > 80 || website.length > 512 ||
            (website && (!URL.canParse(website) || !/^https?:\/\//i.test(website) || new URL(website).username || new URL(website).password))) {
            return fail(res, 400, 'Enter a name and a valid http or https website.');
        }
        sql('UPDATE affiliates SET name=?, website=? WHERE code=?').run(name, website, req.partner);
        res.json({ ok: true });
    });
    router.post('/payout', (req, res) => {
        const address = email(req.body.email);
        if (typeof req.body.email !== 'string' || (address && !valid(address))) return fail(res, 400, 'Check your payout email.');
        sql('UPDATE affiliates SET payout_email=? WHERE code=?').run(address, req.partner);
        res.json({ ok: true });
    });
    router.get('/payments', (req, res) => {
        const offset = Number(req.query.offset ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0) return fail(res, 400, 'Invalid offset.');
        const rows = sql(`SELECT reference,cents,paid FROM affiliate_payments WHERE affiliate=?
            ORDER BY paid DESC,reference LIMIT 21 OFFSET ?`).all(req.partner, offset);
        res.json({ payments: rows.slice(0, 20), more: rows.length > 20 });
    });
    router.post('/key', rateLimit({ max: 12 }), (req, res) => {
        const key = 'lx_' + newToken();
        sql('UPDATE affiliates SET key_hash=?,key_hint=?,key_created=? WHERE code=?')
            .run(hash(key), key.slice(-6), Date.now(), req.partner);
        res.json({ key, created: Date.now() });
    });
    router.post('/revoke', (req, res) => {
        sql('UPDATE affiliates SET key_hash=NULL,key_hint=NULL,key_created=NULL WHERE code=?').run(req.partner);
        res.json({ ok: true });
    });
    router.use((req, res) => fail(res, 404, 'Unknown affiliate endpoint.'));
    router.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        if (err.status === 400 || err.status === 413) return fail(res, err.status, 'Invalid JSON request.');
        console.error('[affiliates]', err.code || err.name);
        fail(res, 500, 'Affiliate service unavailable.');
    });
}
