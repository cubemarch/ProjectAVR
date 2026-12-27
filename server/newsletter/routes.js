import express from 'express';
import { createHash, createHmac, randomInt } from 'node:crypto';
import { newId, newToken } from '../db/index.js';
import { deriveKey } from '../auth/tokens.js';
import { privacy } from '../privacy.js';
import { rateLimit } from '../auth/middleware.js';
import { getMailProvider, publicOrigin } from '../mail/providers.js';
import { AFFILIATES_ONLY } from '../../src/site-mode.js';
import { OWNER, copy } from './messages.js';
import { DAY, sql, atomic, settings, schedule, limits, ready, enqueue, destination } from './queue.js';

export const newsletter = express.Router();
const digest = value => createHash('sha256').update(value).digest('hex');
const secure = () => process.env.NODE_ENV === 'production' || publicOrigin().startsWith('https:');
const cookie = (maxAge, path = '/') => ({ maxAge, path, sameSite: 'lax', secure: secure(), httpOnly: true });
newsletter.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow', 'X-Frame-Options': 'DENY' });
    next();
});
newsletter.use(express.json({ limit: '4kb' }));

function localPost(req, res, next) {
    if (req.method === 'POST' && (!req.is('application/json') ||
        (req.get('Sec-Fetch-Site') && req.get('Sec-Fetch-Site') !== 'same-origin') ||
        (req.get('Origin') && req.get('Origin') !== publicOrigin() && process.env.NODE_ENV === 'production'))) {
        return res.sendStatus(403);
    }
    next();
}

// Express resolves the visitor address using the app's trusted proxy boundary.
// No arbitrary address lookup and no email address or subscriber state in responses.
function network(req) {
    if (!req.ip) return null;
    const ip = req.ip.replace(/^::ffff:(?=\d+\.)/i, '').toLowerCase();
    return createHmac('sha256', deriveKey('newsletter-network-v1')).update(ip).digest('hex');
}

function rememberNetwork(req, subscriber, kind, expires) {
    const key = network(req);
    if (key) sql('INSERT OR REPLACE INTO newsletter_networks(subscriber,kind,digest,expires) VALUES(?,?,?,?)')
        .run(subscriber, kind, key, expires);
}

newsletter.get('/invitation', rateLimit({ max: 60 }), (req, res) => {
    const key = network(req);
    const known = key && sql('SELECT 1 FROM newsletter_networks WHERE digest=? AND expires>? LIMIT 1').get(key, Date.now());
    res.json({ show: !!key && !known });
});

newsletter.post('/signup', localPost, rateLimit({ max: 6, windowMs: 600000 }), (req, res) => {
    const { email: raw, consent, source } = req.body || {};
    const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (consent !== true || email.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) {
        return res.status(400).json({ error: 'Enter a valid email and confirm your consent.' });
    }
    if (!ready()) return res.sendStatus(503);
    const now = Date.now();
    atomic(() => {
        const person = sql(`INSERT INTO newsletter_subscribers(id,email,state,requested,consent,source,generation)
            VALUES(?,?,'pending',?,'newsletter-18plus-v1',?,?)
            ON CONFLICT(email) DO UPDATE SET state='pending', requested=excluded.requested,
            confirmed=NULL, stopped=NULL, consent=excluded.consent,source=excluded.source,generation=excluded.generation
            WHERE state='unsubscribed' OR (state='pending' AND requested<=?) RETURNING *`)
            .get(newId(), email, now, source === 'popup' ? 'popup' : 'menu', newId(), now - 600000);
        if (person) {
            rememberNetwork(req, person.id, 'request', now + DAY);
            enqueue(person, 'confirm', now);
        }
    });
    res.cookie('lx_news', '1', { ...cookie(365 * DAY), httpOnly: false }).status(202).json({ ok: true });
});

function page(res, heading, body, button = '') {
    res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>LustXR newsletter</title><link rel="stylesheet" href="/marketing.css">
    <main class="narrow"><strong class="logo">LustXR</strong><section><h1>${heading}</h1><p>${body}</p>
    ${button ? '<form method="post"><button>' + button + '</button></form>' : '<a href="/">Return to LustXR</a>'}
    </section><a href="/support">Support</a></main></html>`);
}

// GET is read-only so a mailbox link scanner cannot consent or unsubscribe.
newsletter.get('/confirm/:id', (req, res) => page(res, 'Confirm your email',
    'I’m 18 or older and want LustXR email updates about new releases, exclusives and live shows.', 'Confirm subscription'));
newsletter.post('/confirm/:id', (req, res) => {
    const now = Date.now();
    const ok = atomic(() => {
        const person = sql(`SELECT s.* FROM newsletter_subscribers s JOIN newsletter_mail m
            ON s.id=m.subscriber AND s.generation=m.generation WHERE m.id=? AND m.kind='confirm'`).get(req.params.id);
        if (person?.state === 'confirmed') return true;
        if (person?.state !== 'pending' || person.requested <= now - DAY) return false;
        sql("UPDATE newsletter_subscribers SET state='confirmed',confirmed=? WHERE id=?").run(now, person.id);
        const expires = now + 180 * DAY;
        sql('UPDATE newsletter_networks SET expires=? WHERE subscriber=?').run(expires, person.id);
        rememberNetwork(req, person.id, 'confirmation', expires);
        enqueue(person, 'notice', now);
        return true;
    });
    if (!ok) return page(res.status(410), 'Link expired', 'Request a new invitation from Newsletter in the site menu.');
    res.cookie('lx_news', '1', { ...cookie(365 * DAY), httpOnly: false });
    page(res, 'You’re on the list.', 'Look out for our original XR shows in spring 2027. You can unsubscribe from any announcement.');
});

newsletter.get('/unsubscribe/:id', (req, res) => page(res, 'Stop newsletter emails?', 'This stops all LustXR promotional emails.', 'Unsubscribe'));
newsletter.post('/unsubscribe/:id', (req, res) => {
    const now = Date.now();
    atomic(() => {
        const person = sql(`UPDATE newsletter_subscribers SET state='unsubscribed',stopped=?
            WHERE state IN ('pending','confirmed') AND (id,generation) IN
            (SELECT subscriber,generation FROM newsletter_mail WHERE id=? AND kind!='notice') RETURNING *`).get(now, req.params.id);
        if (!person) return;
        sql('UPDATE newsletter_mail SET unsubscribed=? WHERE id=?').run(now, req.params.id);
        sql("UPDATE newsletter_mail SET status='skipped' WHERE subscriber=? AND kind!='notice' AND status='queued'").run(person.id);
        sql('UPDATE users SET marketing_emails=0 WHERE email=?').run(person.email);
    });
    page(res, 'Unsubscribe processed', 'This subscription will no longer receive newsletter emails.');
});

newsletter.get('/open/:id', (req, res) => {
    sql(`UPDATE newsletter_mail SET opened=? WHERE id=? AND campaign IS NOT NULL AND sent IS NOT NULL AND opened IS NULL
        AND (subscriber,generation) IN (SELECT id,generation FROM newsletter_subscribers WHERE state='confirmed')`)
        .run(Date.now(), req.params.id);
    res.type('gif').send(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
});
newsletter.get('/click/:id', (req, res) => {
    const row = sql(`SELECT m.id,c.event FROM newsletter_mail m JOIN newsletter_campaigns c ON m.campaign=c.id
        JOIN newsletter_subscribers s ON s.id=m.subscriber AND s.generation=m.generation
        WHERE m.id=? AND m.sent IS NOT NULL AND s.state='confirmed'`).get(req.params.id);
    if (!row) return res.redirect('/');
    sql('UPDATE newsletter_mail SET clicked=coalesce(clicked,?) WHERE id=?').run(Date.now(), row.id);
    if (privacy(req).analytics) {
        res.cookie('lx_click', row.id, cookie(7 * DAY, '/api/newsletter'));
        res.cookie('lx_campaign', '1', { ...cookie(7 * DAY), httpOnly: false });
    }
    res.redirect(destination(row.event) || '/');
});
newsletter.post('/conversion', localPost, (req, res) => {
    const now = Date.now();
    if (!privacy(req).analytics) return res.sendStatus(204);
    sql(`UPDATE newsletter_mail SET converted=? WHERE id=? AND clicked>=? AND converted IS NULL
        AND (subscriber,generation) IN (SELECT id,generation FROM newsletter_subscribers WHERE state='confirmed')`)
        .run(now, req.cookies.lx_click || '', now - 7 * DAY);
    res.clearCookie('lx_campaign').clearCookie('lx_click', { path: '/api/newsletter' }).sendStatus(204);
});

const admin = express.Router();
newsletter.use('/admin', localPost, admin);
const adminCookie = maxAge => ({ ...cookie(maxAge, '/api/newsletter/admin'), sameSite: 'strict' });
admin.post('/code', rateLimit({ max: 4, windowMs: 3600000 }), async (req, res) => {
    const now = Date.now();
    if (!ready()) return res.sendStatus(503);
    if (!sql('UPDATE newsletter_settings SET last_code=? WHERE last_code<=?').run(now, now - 60000).changes) {
        return res.sendStatus(429);
    }
    const token = newToken(), pin = String(randomInt(10000000, 100000000));
    sql('DELETE FROM newsletter_access WHERE expires<=?').run(now);
    sql('INSERT INTO newsletter_access(digest,pin,expires) VALUES(?,?,?)').run(digest(token), digest(token + pin), now + 600000);
    try {
        await getMailProvider().send({ to: OWNER, subject: 'LustXR marketing sign-in', html: '<p>LustXR marketing sign-in code</p><h1>' + pin + '</h1><p>Expires in 10 minutes. Do not share this code.</p>',
            text: 'Sign-in code ' + pin + '\nExpires in 10 minutes. Do not share this code.' });
        res.cookie('lx_challenge', token, adminCookie(600000)).sendStatus(204);
    } catch {
        sql('DELETE FROM newsletter_access WHERE digest=?').run(digest(token));
        res.sendStatus(503);
    }
});
admin.post('/login', rateLimit(), (req, res) => {
    const token = req.cookies.lx_challenge || '';
    const row = sql(`UPDATE newsletter_access SET attempts=attempts+1 WHERE digest=? AND pin IS NOT NULL
        AND attempts<5 AND expires>? RETURNING pin`).get(digest(token), Date.now());
    if (!row || row.pin !== digest(token + String(req.body.pin))) return res.sendStatus(401);
    const session = newToken();
    sql('UPDATE newsletter_access SET digest=?,pin=NULL,expires=? WHERE digest=?')
        .run(digest(session), Date.now() + 4 * 3600000, digest(token));
    res.cookie('lx_admin', session, adminCookie(4 * 3600000)).sendStatus(204);
});
admin.use((req, res, next) => {
    req.sessionDigest = digest(req.cookies.lx_admin || '');
    if (!sql('SELECT 1 FROM newsletter_access WHERE digest=? AND pin IS NULL AND expires>?').get(req.sessionDigest, Date.now())) {
        return res.sendStatus(401);
    }
    next();
});
admin.post('/logout', (req, res) => {
    sql('DELETE FROM newsletter_access WHERE digest=?').run(req.sessionDigest);
    res.clearCookie('lx_admin', { path: '/api/newsletter/admin' }).sendStatus(204);
});
admin.get('/stats', (req, res) => {
    const audience = Object.fromEntries(sql('SELECT state,count(*) n FROM newsletter_subscribers GROUP BY state').all().map(r => [r.state, r.n]));
    const campaigns = sql(`SELECT c.id,c.kind,c.created,c.cancelled,c.expires,count(m.sent) sent,count(m.opened) opens,
        count(m.clicked) clicks,count(m.converted) conversions,count(m.bounced) bounces,count(m.unsubscribed) optouts,
        count(CASE WHEN m.status='queued' THEN 1 END) queued,count(CASE WHEN m.status='failed' THEN 1 END) failed
        FROM newsletter_campaigns c LEFT JOIN newsletter_mail m ON c.id=m.campaign GROUP BY c.id ORDER BY c.created DESC LIMIT 100`).all();
    const delivery = sql(`SELECT kind,status,count(*) n FROM newsletter_mail WHERE campaign IS NULL GROUP BY kind,status`).all();
    res.json({ audience, campaigns, delivery, settings: settings(), limits: limits(), catalog: !AFFILIATES_ONLY,
        preview: copy.launch, provider: getMailProvider().name, launched: !!sql("SELECT 1 FROM newsletter_campaigns WHERE event='spring-2027'").get() });
});
// Search uses the body to keep subscriber information out of URLs and access logs.
admin.post('/audience', (req, res) => {
    const { search = '', offset = 0 } = req.body;
    if (typeof search !== 'string' || search.length > 254 || !Number.isSafeInteger(offset) || offset < 0) {
        return res.sendStatus(400);
    }
    const rows = sql(`SELECT id,email,state,source,requested,confirmed FROM newsletter_subscribers
        WHERE instr(lower(email),?) > 0 ORDER BY requested DESC,id LIMIT 26 OFFSET ?`).all(search.trim().toLowerCase(), offset);
    res.json({ rows: rows.slice(0, 25), more: rows.length > 25 });
});
admin.post('/suppress', (req, res) => {
    if (typeof req.body.id !== 'string') return res.sendStatus(400);
    atomic(() => {
        const person = sql(`UPDATE newsletter_subscribers SET state='unsubscribed',stopped=?
            WHERE id=? AND state IN ('confirmed','pending') RETURNING email`).get(Date.now(), req.body.id);
        if (!person) return;
        sql("UPDATE newsletter_mail SET status='skipped' WHERE subscriber=? AND kind!='notice' AND status='queued'").run(req.body.id);
        sql('UPDATE users SET marketing_emails=0 WHERE email=?').run(person.email);
    });
    res.sendStatus(204);
});
admin.post('/settings', (req, res) => {
    const { postal } = req.body;
    if (typeof postal !== 'string' || postal.trim().length < 8 || postal.length > 200 || /[\r\n]/.test(postal)) return res.sendStatus(400);
    const cfg = settings();
    const flags = ['enabled','releases','exclusives','live'].map(key => req.body[key] === true ? cfg[key] || Date.now() : null);
    sql('UPDATE newsletter_settings SET postal=?,enabled=?,releases=?,exclusives=?,live=?').run(postal.trim(), ...flags);
    res.sendStatus(204);
});
admin.post('/launch', (req, res) => {
    if (!settings().enabled || !sql("SELECT 1 FROM newsletter_subscribers WHERE state='confirmed'").get() ||
        !schedule('launch', 'spring-2027', Date.now())) return res.sendStatus(409);
    res.sendStatus(204);
});
admin.post('/cancel', (req, res) => {
    if (typeof req.body.id !== 'string') return res.sendStatus(400);
    atomic(() => {
        sql('UPDATE newsletter_campaigns SET cancelled=? WHERE id=?').run(Date.now(), req.body.id);
        sql("UPDATE newsletter_mail SET status='skipped' WHERE campaign=? AND status='queued'").run(req.body.id);
    });
    res.sendStatus(204);
});
