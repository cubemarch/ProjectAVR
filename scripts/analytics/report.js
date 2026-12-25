import { outbound } from './admin.js';

const audience = ['totalUsers', 'newUsers', 'sessions', 'engagementRate', 'sessionKeyEventRate'];
const activity = ['eventCount', 'totalUsers'];
const traffic = [
    ['Overview', [], [...audience, 'screenPageViews']],
    ['Daily traffic', ['date'], audience],
    ['Acquisition channels', ['sessionDefaultChannelGroup'], audience],
    ['Sources and campaigns', ['sessionSourceMedium', 'sessionCampaignName', 'sessionManualAdContent'], audience],
    ['First visit source', ['firstUserSourceMedium'], audience],
    ['Landing pages', ['landingPage'], audience],
    ['New and returning visitors', ['newVsReturning'], ['totalUsers', 'sessions', 'engagementRate']],
    ['Countries and languages', ['country', 'language'], audience],
    ['Devices', ['deviceCategory', 'operatingSystem', 'browser'], audience],
    ['WebXR browser support', ['customEvent:webxr_api', 'deviceCategory', 'eventName'], activity, ['page_view', ...outbound]],
    ['Actions', ['eventName'], activity],
    ['Outbound clicks by traffic source', ['sessionSourceMedium', 'sessionCampaignName'], activity, outbound],
    ['Partner exposure and clicks', ['customEvent:partner', 'customEvent:program', 'eventName'],
        activity, ['partner_view', 'scene_open', 'cam_open', ...outbound]],
    ['Where visitors clicked through', ['customEvent:partner', 'customEvent:discovery', 'customEvent:from'], activity, outbound],
    ['Site searches', ['customEvent:search_surface', 'searchTerm', 'customEvent:search_method',
        'customEvent:search_outcome', 'customEvent:result_band', 'customEvent:search_words'], activity, ['search']],
    ['Site search by traffic source', ['sessionSourceMedium', 'customEvent:search_surface', 'customEvent:search_outcome'], activity, ['search']],
    ['First interaction', ['customEvent:input', 'customEvent:after'], activity, ['first_interaction']],
    ['Age gate', ['eventName', 'customEvent:method', 'customEvent:outcome'], activity,
        ['age_gate_shown', 'age_gate_passed', 'age_gate_failed', 'age_gate_left', 'age_check_started']]
];

const escape = (x) => String(x).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const pretty = (x) => x === 'CTR' ? x : x.replace('customEvent:', '').replaceAll('_', ' ').replace(/([A-Z])/g, ' $1');
function format(field, value) {
    if (field.endsWith('Rate') || field === 'CTR') return (100 * Number(value)).toFixed(1) + '%';
    if (field === 'position') return Number(value).toFixed(1);
    if (field === 'date') return value.replace(/^(....)(..)(..)$/, '$1-$2-$3');
    return value;
}

export async function analyticsTables(api, property, days) {
    const url = 'https://analyticsdata.googleapis.com/v1beta/' + property;
    const tables = [];
    for (const [title, dimensions, metrics, events] of traffic) {
        const fields = [...dimensions, ...metrics];
        const body = {
            dateRanges: [{ startDate: days + 'daysAgo', endDate: 'yesterday' }],
            dimensions: dimensions.map((name) => ({ name })), metrics: metrics.map((name) => ({ name })),
            limit: dimensions[0] === 'date' ? days : 100,
            orderBys: dimensions[0] === 'date' ? [{ dimension: { dimensionName: 'date' } }]
                : [{ metric: { metricName: metrics[0] }, desc: true }]
        };
        if (events) body.dimensionFilter = { filter: { fieldName: 'eventName', inListFilter: { values: events } } };
        try {
            const data = await api(url + ':runReport', 'POST', body);
            // Older versions sent raw searches. Keep legacy free text out of this report.
            const rows = (data.rows || []).map((row) => [...(row.dimensionValues || []), ...row.metricValues]
                .map(({ value }, i) => fields[i] === 'searchTerm' &&
                    !['immersive', 'quality', 'device', 'live', 'language', 'other'].includes(value) ? 'unclassified' : value));
            tables.push({ title, fields, rows, total: data.rowCount });
        } catch (error) {
            tables.push({ title, error: error.message });
            if (title === 'Overview') break;
        }
    }
    return tables;
}

export async function searchTables(api, days, now = new Date()) {
    const base = 'https://www.googleapis.com/webmasters/v3/sites';
    const { siteEntry = [] } = await api(base);
    const site = ['sc-domain:lustxr.com', 'https://lustxr.com/', 'https://www.lustxr.com/']
        .find((url) => siteEntry.some((s) => s.siteUrl === url && s.permissionLevel !== 'siteUnverifiedUser'));
    if (!site) throw Error('No verified LustXR property available in Search Console.');
    const day = (offset) => new Date(now - offset * 86400000).toISOString().slice(0, 10);
    const startDate = day(days + 2);
    const endDate = day(3);
    const tables = [];
    for (const field of ['query', 'page', 'device', 'country']) {
        const data = await api(base + '/' + encodeURIComponent(site) + '/searchAnalytics/query', 'POST', {
            startDate, endDate, type: 'web', dimensions: [field], rowLimit: 250
        });
        tables.push({
            title: 'Google Search by ' + field + ' · ' + startDate + ' to ' + endDate,
            fields: [field, 'clicks', 'impressions', 'CTR', 'position'],
            rows: (data.rows || []).map((r) => [r.keys[0], r.clicks, r.impressions, r.ctr, r.position])
        });
    }
    return tables;
}

function summary(tables, days) {
    const rows = (title) => tables.find((table) => table.title === title)?.rows || [];
    const daily = rows('Daily traffic');
    const overview = rows('Overview')[0];
    if (!overview || !daily.length) return '';
    const [users, fresh, sessions, engagement, , views] = overview;
    const weeks = [];
    const end = Date.parse(daily.at(-1)[0].replace(/^(....)(..)(..)$/, '$1-$2-$3'));
    if (!Number.isFinite(end)) return '';
    for (let offset = 0; offset < days; offset += 7) {
        const last = end - offset * 86400000;
        const first = last - Math.min(6, days - offset - 1) * 86400000;
        const count = daily.reduce((total, row) => {
            const date = Date.parse(row[0].replace(/^(....)(..)(..)$/, '$1-$2-$3'));
            return total + (date >= first && date <= last ? Number(row[3]) : 0);
        }, 0);
        const label = (time) => new Date(time).toISOString().slice(0, 10);
        weeks.unshift(`<tr><td>${label(first)} to ${label(last)}</td><td>${count}</td></tr>`);
    }
    const clicks = rows('Actions').filter(([event]) => outbound.includes(event))
        .reduce((total, row) => total + Number(row[1]), 0);
    const partners = new Map();
    for (const [partner, , event, count] of rows('Partner exposure and clicks')) {
        if (outbound.includes(event)) partners.set(partner, (partners.get(partner) || 0) + Number(count));
    }
    const breakdown = [...partners].sort((a, b) => b[1] - a[1])
        .map(([partner, count]) => escape(partner) + ' (' + count + ')').join(', ');
    const search = tables.find((table) => table.title.startsWith('Google Search by device'))?.rows;
    const totals = search?.reduce(([clicks, views], row) => [clicks + Number(row[1]), views + Number(row[2])], [0, 0]);
    return `<h2>Traffic and referrals</h2>
    <p>${escape(users)} users, ${escape(fresh)} new users, ${escape(sessions)} sessions and ${escape(views)} page views. Engagement was ${escape(engagement)}.</p>
    <p>${clicks} outbound clicks. ${breakdown}</p>
    ${totals?.[1] ? `<p>Google Search delivered ${totals[0]} clicks from ${totals[1]} impressions (${format('CTR', totals[0] / totals[1])}). See the search tables for the separate reporting dates.</p>` : ''}
    <h2>Weekly sessions through the last recorded day</h2>
    <div><table><thead><tr><th>Period</th><th>Sessions</th></tr></thead><tbody>${weeks.join('')}</tbody></table></div>`;
}

export function render(tables, days, now = new Date()) {
    const sections = tables.map(({ title, fields, rows, total, error }) => {
        const heading = '<h2>' + escape(title) + '</h2>';
        if (error) return heading + '<p class="error">' + escape(error) + '</p>';
        if (!rows.length) return heading + '<p>No rows returned for this period.</p>';
        const header = fields.map((x) => '<th>' + escape(x === 'searchTerm' ? 'Search category' : pretty(x)) + '</th>').join('');
        const cells = rows.map((row) => '<tr>' + row.map((value, i) =>
            '<td>' + escape(format(fields[i], value)) + '</td>').join('') + '</tr>').join('');
        return heading + (total > rows.length ? '<p>Showing ' + rows.length + ' of ' + total + ' rows</p>' : '') +
            '<div><table><thead><tr>' + header + '</tr></thead><tbody>' + cells + '</tbody></table></div>';
    });
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>LustXR marketing</title><style>
body{font:15px/1.5 system-ui;color:#192641;background:#f4f6fa;margin:3vw auto;padding:0 4vw;max-width:1280px}
h1{letter-spacing:-.05em;font-size:2.5rem;margin:0}h2{font-size:1.2rem;margin:2rem 0 .5rem}
div{overflow:auto;max-height:30rem;border:1px solid #dfe4ed;border-radius:10px}table{border-spacing:0;width:100%;background:white}
th,td{padding:.65rem 1rem;text-align:right;font-variant-numeric:tabular-nums;border-bottom:1px solid #e9edf3}
th{position:sticky;top:0;background:#233555;color:white;white-space:nowrap;text-transform:capitalize}
:first-child:is(th,td){text-align:left}tr:hover{background:#e5f2ff}p{color:#4a5974;max-width:95ch}.error{color:#922646}
</style><main><h1>LustXR marketing</h1><p>Private snapshot · ${now.toISOString().slice(0, 10)} · GA4 covers ${days} days through yesterday.
Key event rate includes every key event in the property. Partner clicks measure referrals. They do not confirm sales.
Placement views count once per page at 25% visibility.</p>
<p>Google Search shows up to 250 rows per table, ending three days ago. Google can withhold rare queries.
Site search uses broad categories. User totals can overlap between rows.</p>${summary(tables, days)}${sections.join('')}</main></html>`;
}
