import { getDb, newId, newToken } from '../db/index.js';
import { getMailProvider, publicOrigin } from '../mail/providers.js';
import { sessions } from '../live/sessions.js';
import { rooms } from '../live/rooms.js';
import { AFFILIATES_ONLY } from '../../src/site-mode.js';
import { message } from './messages.js';

export const DAY = 86400000;
export const sql = query => getDb().prepare(query);
export const settings = () => sql('SELECT * FROM newsletter_settings').get();
export function atomic(fn) {
    const db = getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = fn();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

export function ready() {
    return process.env.NODE_ENV !== 'production' ||
        (!getMailProvider().isStub && /^https:\/\//.test(publicOrigin()));
}

export function enqueue(person, kind, now) {
    sql(`INSERT INTO newsletter_mail(id,subscriber,generation,kind,created,due)
        VALUES(?,?,?,?,?,?)`).run(newToken(), person.id, person.generation, kind, now, now);
}

export function schedule(kind, event, now, expires = now + 7 * DAY) {
    return atomic(() => {
        const id = newId();
        if (!sql(`INSERT OR IGNORE INTO newsletter_campaigns(id,kind,event,created,expires)
            VALUES(?,?,?,?,?)`).run(id, kind, event, now, expires).changes) return false;
        sql(`INSERT INTO newsletter_mail(id,subscriber,generation,campaign,kind,created,due)
            SELECT lower(hex(randomblob(32))),id,generation,?,?,?,? FROM newsletter_subscribers
            WHERE state='confirmed'`).run(id, kind, now, now);
        return true;
    });
}

function publicShow(s) {
    return s?.live && s.creatorId && !s.hadPrivateTurn && !rooms.isPrivate(s);
}

// Never mail a historical catalogue on initial enable, or backfill a paused period.
export function discover(now = Date.now(), catalogVisible = !AFFILIATES_ONLY) {
    const cfg = settings();
    if (!cfg.enabled) return;
    if (cfg.live) {
        for (const s of sessions.list()) {
            const expires = s.startedAt + 15 * 60000;
            if (publicShow(s) && s.startedAt >= Math.max(cfg.live, cfg.enabled) && now < expires) {
                schedule('live', 'live:' + s.id + ':' + s.startedAt, now, expires);
            }
        }
    }
    if (!catalogVisible || !(cfg.releases || cfg.exclusives)) return;
    const exclusives = new Set((process.env.AVR_AFFILIATE_EXCLUSIVES || '').split(',').map(id => id.trim()));
    const rows = sql(`SELECT id,unixepoch(published_at)*1000 AS published FROM titles
        WHERE status='published' AND visibility='public' AND (source_key IS NOT NULL OR hls_key IS NOT NULL) AND unixepoch(published_at)*1000 >= ?
        AND NOT EXISTS (SELECT 1 FROM newsletter_campaigns WHERE event='title:'||titles.id)
        ORDER BY published DESC`).all(Math.max(cfg.enabled, now - 7 * DAY));
    for (const row of rows) {
        const kind = exclusives.has(row.id) ? 'exclusives' : 'releases';
        if (cfg[kind] && row.published >= cfg[kind]) schedule(kind, 'title:' + row.id, now, row.published + 7 * DAY);
    }
}

export function destination(event, catalogVisible = !AFFILIATES_ONLY) {
    const [type, id, start] = event.split(':');
    if (type === 'live') {
        const s = sessions.get(id);
        return publicShow(s) && s.startedAt === Number(start) ? '/live/' + encodeURIComponent(id) : null;
    }
    if (type === 'title') {
        const row = catalogVisible && sql(`SELECT slug FROM titles WHERE id=? AND status='published'
            AND visibility='public' AND (source_key IS NOT NULL OR hls_key IS NOT NULL)`).get(id);
        return row?.slug ? '/?play=' + encodeURIComponent(row.slug) : null;
    }
    return '/';
}

export function limits(now = Date.now()) {
    const { first_send } = settings();
    const day = first_send ? Math.floor((now - first_send) / DAY) : 0;
    const cap = day < 3 ? 20 : day < 7 ? 50 : day < 14 ? 100 : day < 28 ? 250 : 500;
    const { used } = sql(`SELECT count(*) AS used FROM newsletter_mail WHERE campaign IS NOT NULL
        AND (sent>? OR status='sending')`).get(now - DAY);
    return { cap, used };
}

// A queue ID alone may be reused by Postfix. Match both ID and recipient.
export function bounce(ref, email, now = Date.now()) {
    return atomic(() => {
        const row = sql(`SELECT m.* FROM newsletter_mail m JOIN newsletter_subscribers s ON s.id=m.subscriber
            WHERE m.provider_ref=? AND s.email=? AND m.kind!='notice' ORDER BY sent DESC LIMIT 1`).get(ref, email);
        if (!row || row.bounced) return false;
        suppress(row, now);
        return true;
    });
}
function suppress(row, now) {
    sql("UPDATE newsletter_mail SET bounced=?,status='bounced' WHERE id=?").run(now, row.id);
    sql("UPDATE newsletter_subscribers SET state='bounced',stopped=? WHERE id=? AND generation=?")
        .run(now, row.subscriber, row.generation);
}

function claim(now) {
    const cfg = settings();
    if (now - cfg.last_send < 3000) return;
    sql("UPDATE newsletter_mail SET status='queued' WHERE status='sending' AND due<=?").run(now);
    const promo = cfg.enabled && cfg.postal && limits(now);
    const next = sql(`SELECT m.*, s.email, s.state, s.generation AS current_generation, c.event,c.expires,c.cancelled
        FROM newsletter_mail m JOIN newsletter_subscribers s ON m.subscriber=s.id
        LEFT JOIN newsletter_campaigns c ON c.id=m.campaign
        WHERE m.status='queued' AND m.due<=? AND (m.campaign IS NULL OR ?)
        ORDER BY m.campaign IS NOT NULL, m.kind='live' DESC, m.created, m.rowid LIMIT 1`);
    // Bound cleanup work per tick even after a large cancelled campaign.
    for (let i = 0; i < 100; i++) {
        const job = next.get(now, promo && promo.used < promo.cap ? 1 : 0);
        if (!job) return;
        const stale = job.generation !== job.current_generation ||
            (job.kind === 'confirm' && (job.state !== 'pending' || now - job.created >= DAY)) ||
            (job.campaign && (job.state !== 'confirmed' || job.cancelled || now >= job.expires ||
                (job.kind !== 'launch' && !cfg[job.kind]) || !destination(job.event)));
        if (stale) {
            sql("UPDATE newsletter_mail SET status='skipped' WHERE id=?").run(job.id);
            continue;
        }
        if (job.campaign) {
            const previous = sql(`SELECT max(sent) AS at FROM newsletter_mail WHERE subscriber=? AND campaign IS NOT NULL`).get(job.subscriber);
            if (previous.at > now - DAY) {
                sql("UPDATE newsletter_mail SET due=?,status=? WHERE id=?")
                    .run(previous.at + DAY, previous.at + DAY >= job.expires ? 'skipped' : 'queued', job.id);
                continue;
            }
        }
        sql("UPDATE newsletter_mail SET status='sending', attempts=attempts+1,due=? WHERE id=?").run(now + 300000, job.id);
        sql('UPDATE newsletter_settings SET last_send=?').run(now);
        return job;
    }
}

export async function processNext(now = Date.now()) {
    if (!ready()) return;
    if (!sql("SELECT 1 FROM newsletter_mail WHERE status IN ('queued','sending') AND due<=? LIMIT 1").get(now)) return;
    const job = atomic(() => claim(now));
    if (!job) return;
    let result;
    try {
        result = await getMailProvider().send(message(job, settings().postal));
    } catch (err) {
        if (job.kind !== 'notice' && /^SMTP RCPT TO refused \(5\d\d\)/.test(err.message)) {
            atomic(() => suppress(job, now));
        } else {
            sql('UPDATE newsletter_mail SET status=?,due=? WHERE id=?')
                .run(job.attempts >= 4 ? 'failed' : 'queued', now + 60000 * 4 ** job.attempts, job.id);
        }
        return;
    }
    atomic(() => {
        sql("UPDATE newsletter_mail SET status='sent',sent=?,provider_ref=? WHERE id=?").run(now, result.providerRef ?? null, job.id);
        if (job.campaign) sql('UPDATE newsletter_settings SET first_send=coalesce(first_send,?)').run(now);
    });
}

export function startNewsletter() {
    let busy = false, check = 0, purge = 0;
    const timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
            if (Date.now() >= purge) {
                sql('DELETE FROM newsletter_networks WHERE expires<=?').run(Date.now());
                purge = Date.now() + 3600000;
            }
            if (Date.now() >= check) {
                discover();
                check = Date.now() + 15000;
            }
            await processNext();
        } catch (err) {
            console.error('[newsletter] worker error', err.code || err.name);
        } finally {
            busy = false;
        }
    }, 1000);
    timer.unref();
    return () => clearInterval(timer);
}
