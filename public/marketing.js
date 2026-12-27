const $ = selector => document.querySelector(selector);
const statusLine = $('#status');
const settingsForm = $('#settings');
const label = { launch: 'Spring 2027', live: 'Live show', exclusives: 'Exclusive', releases: 'New release' };

function signedIn(active) {
    if (!active) hideAddresses();
    $('#dashboard').hidden = $('nav').hidden = !active;
    $('#login').hidden = active;
}

async function api(path, body) {
    const res = await fetch('/api/newsletter/admin/' + path, body ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    } : {});
    if (res.status === 401 && path !== 'login') {
        signedIn(false);
        return;
    }
    if (!res.ok) {
        const errors = { 401: 'Invalid or expired code.', 429: 'Please wait before requesting another code.',
            409: 'Check sending settings and confirmed audience, then refresh.', 503: 'Mail service unavailable.' };
        throw new Error(errors[res.status] || 'Request failed. Check your settings and retry.');
    }
    if (res.status === 204) return true;
    return res.json();
}

function action(element, callback) {
    const node = typeof element === 'string' ? $(element) : element;
    node.addEventListener(node.tagName === 'FORM' ? 'submit' : 'click', async event => {
        event.preventDefault();
        if (node.ariaBusy === 'true') return;
        node.ariaBusy = 'true';
        statusLine.textContent = '';
        try { await callback(); }
        catch (error) { statusLine.textContent = error.message; }
        finally { node.ariaBusy = 'false'; }
    });
}

async function refresh() {
    const data = await api('stats');
    if (!data) return;
    signedIn(true);
    const { limits, settings, campaigns, audience, delivery } = data;
    $('#audience').replaceChildren();
    for (const key of ['confirmed','pending','bounced','unsubscribed']) {
        const card = document.createElement('section');
        const metric = document.createElement('b');
        metric.textContent = (audience[key] || 0).toLocaleString();
        card.append(metric, key);
        $('#audience').append(card);
    }
    $('#pace').textContent = (settings.enabled ? 'Enabled' : 'Paused') + ' · ' + limits.used + ' / ' + limits.cap + ' in 24 hours';
    $('progress').max = limits.cap;
    $('progress').value = limits.used;
    $('#delivery').textContent = 'Transport ' + data.provider + (data.provider === 'log' ? ' (no delivery)' : '') +
        delivery.map(row => ' · ' + row.n + (row.kind === 'notice' ? ' owner notices ' : ' confirmations ') + row.status).join('');
    for (const key of ['enabled','releases','exclusives','live']) settingsForm.elements[key].checked = !!settings[key];
    settingsForm.elements.postal.value = settings.postal;
    $('#catalog').textContent = data.catalog ? 'Only newly published public titles qualify.' : 'Release and exclusive emails wait until the original catalog is public.';
    $('#subject').textContent = data.preview[0];
    $('#copy').textContent = data.preview[2];
    $('#launch').disabled = data.launched || !settings.enabled || !audience.confirmed;
    $('#launch').textContent = data.launched ? 'Already queued' : 'Queue announcement';
    const table = $('tbody');
    table.replaceChildren();
    if (!campaigns.length) {
        const cell = table.insertRow().insertCell();
        cell.colSpan = 11;
        cell.textContent = 'No campaigns yet.';
    }
    for (const c of campaigns) {
        const row = table.insertRow();
        for (const value of [label[c.kind], new Date(c.created).toLocaleString(), c.queued, c.sent, c.opens, c.clicks,
            c.conversions, c.bounces, c.optouts, c.failed]) row.insertCell().textContent = value;
        const cell = row.insertCell();
        if (c.cancelled) cell.textContent = 'Cancelled';
        else if (c.expires <= Date.now()) cell.textContent = 'Expired';
        else if (c.queued) {
            const button = document.createElement('button');
            button.textContent = 'Cancel';
            cell.append(button);
            action(button, async () => {
                if (confirm('Cancel unsent messages in this campaign?')) {
                    await api('cancel', { id: c.id });
                    await refresh();
                }
            });
        } else cell.textContent = 'Complete';
    }
}

action('#code', async () => {
    await api('code', {});
    $('#authenticate').hidden = false;
    $('#authenticate input').focus();
    statusLine.textContent = 'Code sent to the owner’s inbox.';
});
action('#authenticate', async () => {
    if (await api('login', { pin: $('#authenticate input').value })) {
        $('#authenticate').reset();
        await refresh();
    }
});
action('#logout', async () => {
    await api('logout', {});
    location.reload();
});
action('#refresh', async () => { hideAddresses(); await refresh(); });
action(settingsForm, async () => {
    const body = { postal: settingsForm.elements.postal.value };
    for (const key of ['enabled','releases','exclusives','live']) body[key] = settingsForm.elements[key].checked;
    if (await api('settings', body)) {
        await refresh();
        statusLine.textContent = 'Settings saved.';
    }
});
action('#launch', async () => {
    if (confirm('Queue the Spring 2027 announcement for all confirmed subscribers? This can only be done once.')) {
        await api('launch', {});
        await refresh();
    }
});
let offset = 0, search = '';
function hideAddresses() {
    $('#matches').hidden = true;
    $('#matches tbody').replaceChildren();
    $('#lookup').reset();
    search = '';
}
async function audience(start) {
    const data = await api('audience', { search, offset: start });
    if (!data) return;
    offset = start;
    $('#matches').hidden = false;
    $('#previous').disabled = !offset;
    $('#next').disabled = !data.more;
    const table = $('#matches tbody');
    table.replaceChildren();
    if (!data.rows.length) table.insertRow().insertCell().textContent = 'No matching addresses.';
    for (const subscriber of data.rows) {
        const row = table.insertRow();
        for (const value of [subscriber.email, subscriber.state, subscriber.source,
            new Date(subscriber.requested).toLocaleString(), subscriber.confirmed ? new Date(subscriber.confirmed).toLocaleString() : '—']) {
            row.insertCell().textContent = value;
        }
        const cell = row.insertCell();
        if (!['pending','confirmed'].includes(subscriber.state)) continue;
        const stop = document.createElement('button');
        stop.textContent = 'Unsubscribe';
        cell.append(stop);
        action(stop, async () => {
            if (!confirm('Unsubscribe ' + subscriber.email + ' from all promotions?')) return;
            if (await api('suppress', { id: subscriber.id })) {
                await refresh();
                await audience(offset);
            }
        });
    }
}
action('#lookup', () => {
    search = $('#lookup input').value;
    return audience(0);
});
action('#hide', hideAddresses);
action('#previous', () => audience(Math.max(0, offset - 25)));
action('#next', () => audience(offset + 25));
refresh().catch(error => { statusLine.textContent = error.message; });
