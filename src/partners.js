import { brandLockup } from './ui/brand-mark.js';
import './styles/partners.css';

const $ = selector => document.querySelector(selector);
const main = $('main');
const exit = $('#exit');
$('.brand').innerHTML = brandLockup({ symbolHeight: 42, wordmarkHeight: 27 });
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const money = cents => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
const date = timestamp => new Date(timestamp).toLocaleDateString(undefined, { dateStyle: 'medium' });
let account, challenge, registration, noticeTimer;
let page = 'Overview';
let offset = 0;

function notify(message) {
    clearTimeout(noticeTimer);
    $('#notice').textContent = message;
    noticeTimer = setTimeout(() => { $('#notice').textContent = ''; }, 6000);
}

async function api(route, body) {
    const response = await fetch('/api/affiliates/' + route, body ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    } : {});
    const data = await response.json();
    if (response.status === 401) {
        signedOut(!account);
        return null;
    }
    if (!response.ok) throw new Error(data.error || 'Please try again.');
    return data;
}

function signedOut(join = true) {
    account = challenge = registration = null;
    page = 'Overview';
    offset = 0;
    exit.hidden = true;
    main.innerHTML = `
        <section class="entry">
            <div class="pitch">
                <div class="eyebrow">LustXR affiliate program</div>
                <h1>Share a new <br>point of <em>view.</em></h1>
                <p>Bring your audience inside LustXR originals, exclusive VR videos and live webcam shows.</p>
                <ul>
                    <li><b>↗</b>Personal referral link and signup tracking</li>
                    <li><b>◎</b>Payment history and account settings</li>
                    <li><b>⟨ ⟩</b>Video data and streaming API for approved partners</li>
                </ul>
            </div>
            <div class="panel" id="access"></div>
        </section>`;
    authForm(join);
}

function authForm(join) {
    const checking = Boolean(challenge);
    $('#access').innerHTML = `
        <h2>${checking ? 'Check your inbox' : join ? 'Join the program' : 'Welcome back'}</h2>
        <p>${checking ? 'Enter the eight-digit code for ' + escape(registration.email) + '. It expires in ten minutes.' :
            join ? 'Create your affiliate account with your email.' : 'Get a one-time code at your registered email.'}</p>
        <form id="${checking ? 'verify' : 'access-form'}">
            ${checking ? '<label>Email code<input name="code" required inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="one-time-code"></label>' :
                `${join ? '<label>Display name<input name="name" maxlength="80" required autocomplete="name" placeholder="Your name or brand"></label>' : ''}
                <label>Email address<input type="email" name="email" required maxlength="254" autocomplete="email" placeholder="you@example.com"></label>
                ${join ? '<label class="check"><input type="checkbox" name="accept" required><span>I am 18 or older and agree to the <a target="_blank" href="/terms">terms</a> and <a target="_blank" href="/privacy">privacy policy</a>.</span></label>' : ''}`}
            <button class="primary">${checking ? 'Confirm and sign in' : 'Send email code'} →</button>
        </form>
        <div class="switch">${checking ? '<button data-action="resend">Resend code</button> · <button data-action="change">Change email</button>' :
            join ? 'Already a partner? <button data-action="login">Sign in</button>' :
            'New to LustXR Affiliates? <button data-action="join">Register</button>'}</div>`;
    if (checking) $('[name=code]').focus();
}

async function sendCode() {
    const result = await api('code', registration);
    challenge = result.id;
    authForm(registration.join);
}

function copyField(label, value) {
    return `<label>${label}<span class="copy"><input readonly value="${escape(value)}"><button data-action="copy" type="button">Copy</button></span></label>`;
}

function overview(a) {
    const metrics = [['Referral visits', a.visits], ['Signups', a.signups], ['Paid to date', money(a.total)], ['API requests', a.api_calls]];
    return `<div class="metrics">${metrics.map(([label, value]) => `<section class="panel">${label}<strong>${value.toLocaleString()}</strong></section>`).join('')}</div>
        <div class="pair"><section class="panel"><h2>Your referral link</h2>
        <p>Share this link with an affiliate disclosure. A signup counts when a new viewer registers in the same browser within 30 days of their last referral.</p>
        ${copyField('Share link', location.origin + '/r/' + a.code)}
        <p>Affiliate code <code>${a.code}</code></p></section>
        <section class="panel"><h2>Account status</h2>
        <p>✓ Email confirmed</p><p>${a.payout_email ? '✓ Payout account saved' : '<button data-page="Payments">Set up a payout account →</button>'}</p>
        <p><button data-page="API access">${a.key_hint ? 'Manage API key' : 'Create your API key'} →</button></p>
        <p>Joined ${date(a.joined)}</p></section></div>`;
}

function profile(a) {
    return `<section class="panel narrow"><h2>Partner profile</h2>
        <p>Verified email · ${escape(a.email)}</p><form id="profile">
        <label>Display name<input name="name" required maxlength="80" value="${escape(a.name)}"></label>
        <label>Website (optional)<input name="website" type="url" maxlength="512" placeholder="https://example.com" value="${escape(a.website)}"></label>
        <button class="primary">Save profile</button></form></section>`;
}

function payments(a, history) {
    return `<div class="pair"><section class="panel"><h2>Payout account</h2>
        <p>Enter the email linked to your Paxum account. Payouts are processed manually. Saving an address does not initiate a transfer.</p>
        <form id="payout"><label>Paxum account email<input type="email" required name="email" maxlength="254" value="${escape(a.payout_email)}" placeholder="payments@example.com"></label>
        <button class="primary">Save payout details</button></form>
        ${a.payout_email ? '<button data-action="remove">Remove payout account</button>' : ''}</section>
        <section class="panel"><h2>Payment history</h2><p>Total paid · ${money(a.total)}</p>
        ${history.payments.length ? `<table><thead><tr><th>Date</th><th>Reference</th><th>Paid</th></tr></thead>
        <tbody>${history.payments.map(p => `<tr><td>${date(p.paid)}</td><td>${escape(p.reference)}</td><td>${money(p.cents)}</td></tr>`).join('')}</tbody></table>` : '<p>No payments recorded yet.</p>'}
        ${offset ? '<button data-action="previous">← Previous</button>' : ''}
        ${history.more ? '<button data-action="next">Next →</button>' : ''}</section></div>`;
}

function developer(a, key) {
    const root = location.origin + '/api/affiliates/v1';
    return `<div class="pair"><section class="panel"><h2>Secret API key</h2>
        <p>Store your key on your server. Never put it in browser code, embedded players or query strings.</p>
        ${key ? copyField('Copy now. This key is shown only once.', key) : ''}
        <p>${a.key_hint ? '••••••' + a.key_hint + ' · Created ' + date(a.key_created) : 'No active key'}</p>
        <button class="primary" data-action="key">${a.key_hint ? 'Rotate key' : 'Generate key'}</button>
        ${a.key_hint ? '<button data-action="revoke">Revoke key</button>' : ''}
        <p>${a.last_call ? 'Last request · ' + date(a.last_call) : 'No requests yet'}</p>
        <h3>${a.streaming ? 'Streaming enabled' : 'Catalog access'}</h3>
        <p>${a.streaming ? 'Forward the bearer header on every MP4, HLS playlist and segment request.' :
            'To request streaming, <a href="mailto:contact@lustxr.com?subject=Streaming%20access%20' + a.code + '">contact us</a> with your site and how you verify viewers’ ages.'}</p></section>
        <section class="panel"><h2>Connect your server</h2>
        <p>Set LX_KEY in your server environment, then request the catalog.</p>
        <pre>curl -H "Authorization: Bearer $LX_KEY" "${escape(root)}/videos?limit=20&amp;offset=0"</pre>
        <p><code>GET /videos</code> · Originals and exclusives. Up to 100 per page.</p>
        <p><code>GET /videos/:id</code> · Metadata and MP4 formats supporting byte ranges.</p>
        <p><code>GET /live</code> · Eligible live webcam broadcasts with HLS playback.</p>
        <p>Stream paths are relative to ${escape(location.origin)} and null until approved. Limit 600 requests per minute. On HTTP 429, wait for Retry-After.</p></section></div>`;
}

async function dashboard(key) {
    const a = key ? account : await api('me');
    if (!a) return;
    account = a;
    const history = page === 'Payments' ? await api('payments?offset=' + offset) : null;
    if (!account) return;
    exit.hidden = false;
    main.innerHTML = `<div class="eyebrow">Partner dashboard</div><h1>${escape(a.name)}</h1>
        <nav>${['Overview', 'Profile', 'Payments', 'API access'].map(label =>
            `<button data-page="${label}" aria-current="${label === page}">${label}</button>`).join('')}</nav>
        ${page === 'Overview' ? overview(a) : page === 'Profile' ? profile(a) : page === 'Payments' ? payments(a, history) : developer(a, key)}`;
}

async function handle(event) {
    if (event.type === 'submit') {
        const form = event.target;
        const data = Object.fromEntries(new FormData(form));
        if (form.id === 'access-form') {
            registration = { ...data, join: 'name' in data, accept: data.accept === 'on' };
            return sendCode();
        }
        if (form.id === 'verify') {
            await api('verify', { id: challenge, code: data.code });
            registration = challenge = null;
        } else {
            if (!await api(form.id, data)) return;
            notify('Changes saved.');
        }
        return dashboard();
    }
    const button = event.target.closest('button');
    if (button === exit) {
        await api('logout', {});
        return signedOut(false);
    }
    if (button.dataset.page) {
        page = button.dataset.page;
        offset = 0;
        return dashboard();
    }
    const action = button.dataset.action;
    switch (action) {
        case 'join': return signedOut(true);
        case 'login': return signedOut(false);
        case 'change': return signedOut(registration.join);
        case 'resend': return sendCode();
        case 'copy': {
            const input = button.previousElementSibling;
            input.select();
            try { await navigator.clipboard.writeText(input.value); notify('Copied.'); }
            catch { notify('Text selected. Use your device’s copy command.'); }
            return;
        }
        case 'remove':
            if (!confirm('Remove this payout account?')) return;
            if (await api('payout', { email: '' })) return dashboard();
            return;
        case 'previous': offset -= 20; return dashboard();
        case 'next': offset += 20; return dashboard();
        case 'key':
        case 'revoke':
            if (account.key_hint && !confirm('The current key will stop working immediately. Continue?')) return;
            const result = await api(action, {});
            if (result?.key) {
                account.key_hint = result.key.slice(-6);
                account.key_created = result.created;
            }
            if (result) return dashboard(result.key);
    }
}

async function dispatch(event) {
    if (event.type === 'click' && !event.target.closest('button[data-action],button[data-page],#exit')) return;
    event.preventDefault();
    if (main.ariaBusy === 'true') return;
    main.ariaBusy = 'true';
    try { await handle(event); }
    catch (err) { notify(err.message); }
    finally { main.ariaBusy = 'false'; }
}

document.addEventListener('click', dispatch);
document.addEventListener('submit', dispatch);
window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
dashboard().catch(() => {
    main.innerHTML = 'Could not load the portal. <a href="/affiliates">Try again</a>';
}).finally(() => { main.ariaBusy = 'false'; });
