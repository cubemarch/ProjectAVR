import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import cookieParser from 'cookie-parser';

const tmp = mkdtempSync(join(tmpdir(), 'newsletter-'));
Object.assign(process.env, {
    AVR_DB: join(tmp, 'db'), AVR_JWT_SECRET: 'newsletter-network-test-key-123456789', AVR_MAIL_PROVIDER: 'log', AVR_DISABLE_RATE_LIMIT: '1',
    NODE_ENV: 'test', AVR_PUBLIC_URL: 'https://example.test', AVR_AFFILIATE_EXCLUSIVES: ''
});
const { newsletter } = await import('../server/newsletter/routes.js');
const { getDb, closeDb, users, titles } = await import('../server/db/index.js');
const { getMailProvider } = await import('../server/mail/providers.js');
const { sessions } = await import('../server/live/sessions.js');
const { DAY, sql, settings, schedule, limits, discover, destination, processNext } = await import('../server/newsletter/queue.js');
const { message } = await import('../server/newsletter/messages.js');
const app = express().set('trust proxy', 1).use(cookieParser()).use('/api/newsletter', newsletter);
const listener = app.listen(0, '127.0.0.1');
await new Promise(resolve => listener.once('listening', resolve));
const base = 'http://127.0.0.1:' + listener.address().port + '/api/newsletter/';
const request = (path, body, cookie = '') => fetch(base + path, {
    redirect: 'manual', method: body ? 'POST' : 'GET',
    headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});
const signup = (email = 'reader@example.test') => request('signup', { email, consent: true, source: 'popup' });
const cookie = res => res.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
const person = () => sql('SELECT * FROM newsletter_subscribers').get();
const job = kind => sql('SELECT * FROM newsletter_mail WHERE kind=?').get(kind);
const out = [];
const send = async mail => { out.push(mail); return { providerRef: 'ABC' + out.length }; };
beforeEach(() => {
    getDb().exec(`DELETE FROM newsletter_mail; DELETE FROM newsletter_campaigns; DELETE FROM newsletter_subscribers;
        DELETE FROM newsletter_access; UPDATE newsletter_settings SET enabled=NULL,releases=NULL,exclusives=NULL,
        live=NULL,first_send=NULL,last_send=0,last_code=0;`);
    getMailProvider().send = send;
    out.length = 0;
});
after(() => {
    listener.close();
    closeDb();
    rmSync(tmp, { recursive: true, force: true });
});

function confirmed(n = 1) {
    for (let i = 1; i <= n; i++) {
        sql(`INSERT INTO newsletter_subscribers(id,email,state,requested,confirmed,consent,source,generation)
            VALUES(?,?,'confirmed',1,2,'v1','menu','gen')`).run(String(i), 'sub' + i + '@example.test');
    }
}

test('explicit consent, duplicate protection, read-only email scans and a single owner notice', async () => {
    assert.equal((await signup('x@example.com\r\nCc: a@x.test')).status, 400);
    assert.equal((await request('signup', { email: 'x@y.test' })).status, 400);
    assert.equal((await signup('Reader@Example.test')).status, 202);
    await signup();
    assert.equal(person().state, 'pending');
    assert.equal(person().email, 'reader@example.test');
    assert.equal(sql('SELECT count(*) n FROM newsletter_mail').get().n, 1);
    const now = Date.now();
    await processNext(now);
    const path = 'confirm/' + job('confirm').id;
    for (const phrase of [path, '1-888-383-6767', 'contact@lustxr.com', '63 Rolling Lane', 'Unsubscribe']) {
        assert.ok(out[0].html.includes(phrase));
        assert.ok(out[0].text.includes(phrase));
    }
    await request(path);
    assert.equal(person().state, 'pending');
    await request(path, {});
    await request(path, {});
    await signup();
    assert.equal(person().state, 'confirmed');
    await processNext(now + 4000);
    assert.equal(out[1].to, 'david@lustxr.com');
    assert.ok(out[1].html.includes(person().email));
    assert.equal(sql('SELECT count(*) n FROM newsletter_mail').get().n, 2);
});

test('expired and superseded invitation links cannot enroll anyone', async () => {
    await signup();
    const old = 'confirm/' + job('confirm').id;
    sql('UPDATE newsletter_subscribers SET requested=?').run(Date.now() - DAY);
    assert.equal((await request(old, {})).status, 410);
    await signup();
    assert.equal((await request(old, {})).status, 410);
    assert.equal(person().state, 'pending');
    await processNext();
    assert.equal(out.length, 1);
    assert.ok(!out[0].text.includes(old));
});

test('owner dashboard uses a one-use challenge and server-side revocable session', async () => {
    assert.equal((await request('admin/stats')).status, 401);
    assert.equal((await request('admin/settings', { enabled: true })).status, 401);
    const challenge = cookie(await request('admin/code', {}));
    const pin = out[0].text.match(/\d{8}/)[0];
    assert.equal((await request('admin/code', {})).status, 429);
    assert.equal((await request('admin/login', { pin })).status, 401);
    const admin = cookie(await request('admin/login', { pin }, challenge));
    assert.equal((await request('admin/login', { pin }, challenge)).status, 401);
    const config = { enabled: true, postal: settings().postal, live: true };
    assert.equal((await request('admin/settings', config, admin)).status, 204);
    assert.equal((await request('admin/launch', {}, admin)).status, 409);
    confirmed();
    assert.equal((await request('admin/launch', {}, admin)).status, 204);
    assert.equal((await request('admin/launch', {}, admin)).status, 409);
    const stats = await (await request('admin/stats', undefined, admin)).json();
    assert.equal(stats.audience.confirmed, 1);
    assert.equal(stats.campaigns[0].queued, 1);
    await request('admin/cancel', { id: stats.campaigns[0].id }, admin);
    await processNext();
    assert.equal(out.length, 1);
    const contacts = await (await request('admin/audience', { search: 'SUB1' }, admin)).json();
    assert.equal(contacts.rows.length, 1);
    await request('admin/suppress', { id: contacts.rows[0].id }, admin);
    assert.equal(person().state, 'unsubscribed');
    await request('admin/logout', {}, admin);
    assert.equal((await request('admin/stats', undefined, admin)).status, 401);
});

test('campaign tracking is unique, conversions need a click, unsubscribe suppresses queued mail', async () => {
    confirmed();
    getDb().exec('UPDATE newsletter_settings SET enabled=1');
    const now = Date.now();
    schedule('launch', 'spring-2027', now);
    await processNext(now);
    const id = job('launch').id;
    assert.equal(out[0].headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.ok(out[0].headers['List-Unsubscribe'].includes('/unsubscribe/' + id));
    assert.equal((await request('open/' + id)).headers.get('content-type'), 'image/gif');
    const first = job('launch').opened;
    await request('open/' + id);
    assert.equal(job('launch').opened, first);
    await request('conversion', {}, 'lx_click=' + id);
    assert.equal(job('launch').converted, null);
    const untracked = await request('click/' + id);
    assert.equal(untracked.headers.get('set-cookie'), null);
    const analytics = 'lx_privacy=v1-100-' + (Date.now() + DAY);
    const click = await request('click/' + id, undefined, analytics);
    assert.equal(click.headers.get('location'), '/');
    await request('conversion', {}, cookie(click));
    assert.equal(job('launch').converted, null);
    await request('conversion', {}, cookie(click) + '; ' + analytics);
    assert.ok(job('launch').converted);
    schedule('launch', 'next', now);
    await request('unsubscribe/' + id);
    assert.equal(person().state, 'confirmed');
    await request('unsubscribe/' + id, {});
    assert.equal(person().state, 'unsubscribed');
    assert.ok(job('launch').unsubscribed);
    await processNext(now + DAY + 1);
    assert.equal(out.length, 1);
});

test('transient failures retry and hard SMTP rejections suppress future invitations', async () => {
    await signup();
    const now = Date.now();
    getMailProvider().send = async () => { throw new Error('Network failure'); };
    await processNext(now);
    assert.equal(job('confirm').status, 'queued');
    getMailProvider().send = async () => { throw new Error('SMTP RCPT TO refused (550): mailbox unknown'); };
    await processNext(now + 61000);
    assert.equal(person().state, 'bounced');
    await signup();
    assert.equal(person().state, 'bounced');
});

test('Postfix delayed bounce import is recipient-bound and idempotent', async () => {
    await signup();
    await processNext();
    const feed = email => execFileSync(process.execPath, ['server/newsletter/bounces.js'], {
        input: 'ABC1: to=<' + email + '>, relay=host, dsn=5.1.1, status=bounced (unknown user)\n', encoding: 'utf8'
    });
    assert.match(feed('other@example.test'), /bounces: 0/);
    assert.match(feed(person().email), /bounces: 1/);
    assert.match(feed(person().email), /bounces: 0/);
    assert.equal(person().state, 'bounced');
});

test('paused queue, global rolling limits, per-person frequency and gradual ramp', async () => {
    const now = Date.now();
    confirmed(21);
    schedule('launch', 'a', now);
    schedule('launch', 'b', now);
    await processNext(now);
    assert.equal(out.length, 0);
    getDb().exec('UPDATE newsletter_settings SET enabled=1');
    for (let i = 0; i < 25; i++) await processNext(now + i * 3000);
    assert.equal(out.length, 20);
    assert.equal(new Set(out.map(m => m.to)).size, 20);
    assert.equal(limits(now + 28 * DAY).cap, 500);
    await processNext(now + DAY + 1);
    assert.equal(out.length, 21);
    await processNext(now + DAY + 4001);
    assert.equal(out.length, 22);
});

test('live events deduplicate, exclude private sessions and expire when a show ends', async () => {
    confirmed();
    getDb().exec('UPDATE newsletter_settings SET enabled=1,live=1');
    const show = sessions.create({ userId: 'creator', name: 'unreviewed content' });
    const privateShow = sessions.create({ userId: 'other' });
    privateShow.hadPrivateTurn = true;
    try {
        discover();
        discover();
        const events = sql('SELECT event FROM newsletter_campaigns').all();
        assert.equal(events.length, 1);
        assert.equal(destination(events[0].event), '/live/' + show.id);
        show.close();
        assert.equal(destination(events[0].event), null);
        await processNext();
        assert.equal(out.length, 0);
    } finally { sessions.closeAll(); }
});

test('only fresh public playable titles qualify, with exclusive IDs and slug links', () => {
    const user = users.create({ email: 'creator@example.test', passwordHash: 'x', displayName: 'Artist', role: 'creator' });
    const now = Date.now();
    sql('UPDATE newsletter_settings SET enabled=?,releases=1,exclusives=1').run(now - 5000);
    for (const slug of ['release','exclusive','private','legacy']) {
        const row = titles.create({ creatorId: user.id, slug, title: 'unreviewed content', visibility: slug === 'private' ? 'private' : 'public' });
        sql("UPDATE titles SET status='published',source_key='sample.mp4',published_at=datetime('now',?) WHERE id=?")
            .run(slug === 'legacy' ? '-2 days' : '+0 seconds', row.id);
        if (slug === 'exclusive') process.env.AVR_AFFILIATE_EXCLUSIVES = row.id;
    }
    discover(now, false);
    assert.equal(sql('SELECT count(*) n FROM newsletter_campaigns').get().n, 0);
    discover(now, true);
    discover(now, true);
    const campaigns = sql('SELECT * FROM newsletter_campaigns ORDER BY kind').all();
    assert.deepEqual(campaigns.map(c => c.kind), ['exclusives','releases']);
    assert.deepEqual(campaigns.map(c => destination(c.event, true)), ['/?play=exclusive','/?play=release']);
    for (const c of campaigns) assert.doesNotMatch(message({ ...c, campaign: c.id }, settings().postal).html, /unreviewed/);
});

test('only the current request network is matched, from signup through confirmation and withdrawal', async () => {
    const read = async ip => {
        const result = await fetch(base + 'invitation?ip=127.0.0.1', { headers: { 'X-Forwarded-For': ip } });
        assert.equal(result.headers.get('cache-control'), 'no-store');
        return result.json();
    };
    assert.deepEqual(await read('127.0.0.1'), { show: true });
    await signup();
    assert.deepEqual(await read('::ffff:127.0.0.1'), { show: false });
    assert.deepEqual(await read('192.0.2.5'), { show: true });
    const token = job('confirm').id;
    await fetch(base + 'confirm/' + token, { method: 'POST', headers: { 'X-Forwarded-For': '192.0.2.5' } });
    assert.deepEqual(await read('192.0.2.5'), { show: false });
    assert.deepEqual(await read('127.0.0.1'), { show: false });
    const rows = sql('SELECT digest,expires FROM newsletter_networks').all();
    assert.equal(rows.length, 2);
    for (const row of rows) {
        assert.match(row.digest, /^[a-f0-9]{64}$/);
        assert.ok(row.expires > Date.now() + DAY * 179);
    }
    await request('unsubscribe/' + token, {});
    assert.deepEqual(await read('192.0.2.5'), { show: true });
    assert.equal(sql('SELECT count(*) n FROM newsletter_networks').get().n, 0);
});

test('pending network matches expire and suppressions are forgotten on hard bounce', async () => {
    await signup();
    assert.deepEqual(await (await request('invitation')).json(), { show: false });
    sql('UPDATE newsletter_networks SET expires=1').run();
    assert.deepEqual(await (await request('invitation')).json(), { show: true });
    sql("UPDATE newsletter_subscribers SET state='bounced'").run();
    assert.equal(sql('SELECT count(*) n FROM newsletter_networks').get().n, 0);
});
