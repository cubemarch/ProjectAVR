import test from 'node:test';
import assert from 'node:assert/strict';
import { configure, findStream, outbound } from '../scripts/analytics/admin.js';
import { analyticsTables, render, searchTables } from '../scripts/analytics/report.js';

const target = { property: 'properties/2', stream: 'properties/2/dataStreams/32' };

test('account discovery follows pages and requires the production measurement ID', async () => {
    const api = async (url) => {
        if (url.endsWith('accountSummaries')) return {
            accountSummaries: [{ propertySummaries: [{ property: 'properties/1' }] }], nextPageToken: 'next'
        };
        if (url.endsWith('?pageToken=next')) return { accountSummaries: [{ propertySummaries: [target] }] };
        if (url.endsWith('/1/dataStreams')) return { dataStreams: [{ webStreamData: { measurementId: 'G-OTHER' } }] };
        return { dataStreams: [{ name: target.stream, webStreamData: { measurementId: 'G-HK6Q0JBGTC' } }] };
    };
    assert.deepEqual(await findStream(api), target);
    await assert.rejects(findStream(async () => ({})), /No accessible/);
});

test('configuration is read-only by default, additive and idempotent on apply', async () => {
    const customDimensions = [{ parameterName: 'partner', scope: 'EVENT' }];
    const keyEvents = [{ eventName: 'purchase' }, { eventName: 'cam_click' }];
    const settings = { streamEnabled: true, scrollsEnabled: true, siteSearchEnabled: true, outboundClicksEnabled: true };
    const writes = [];
    const api = async (url, method, body) => {
        assert.ok(url.includes('properties/2/'));
        if (!method) return url.endsWith('Settings') ? settings : { customDimensions, keyEvents };
        writes.push([url, method, body]);
        if (method === 'PATCH') {
            assert.deepEqual(body, { outboundClicksEnabled: false, siteSearchEnabled: false });
            return Object.assign(settings, body);
        }
        if (url.endsWith('/keyEvents')) keyEvents.push(body);
        else customDimensions.push(body);
        return body;
    };
    const plan = await configure(api, target);
    assert.equal(writes.length, 0);
    assert.deepEqual(await configure(api, target, true), plan);
    assert.equal(writes.length, plan.length);
    assert.deepEqual(await configure(api, target, true), []);
    assert.equal(customDimensions.filter((d) => d.parameterName === 'partner').length, 1);
    assert.deepEqual(new Set(keyEvents.map((e) => e.eventName)), new Set(['purchase', ...outbound]));
    assert.equal(settings.scrollsEnabled, true);
    assert.equal(settings.streamEnabled, true);
});

test('report keeps partial data and omits legacy raw searches', async () => {
    const tables = await analyticsTables(async (url, method, body) => {
        assert.ok(url.endsWith('/properties/2:runReport'));
        assert.equal(method, 'POST');
        assert.equal(body.dateRanges[0].startDate, '28daysAgo');
        if (body.dimensions.some((d) => d.name === 'country')) throw Error('Unavailable');
        return { rows: [{
            dimensionValues: body.dimensions.map(({ name }) => ({ value: name === 'searchTerm' ? 'private entry' : 'group' })),
            metricValues: body.metrics.map(() => ({ value: '0.08' }))
        }] };
    }, target.property, 28);
    const html = render(tables, 28);
    assert.match(html, /8.0%/);
    assert.match(html, /Unavailable/);
    assert.match(html, /unclassified/);
    assert.doesNotMatch(html, /private entry/);
});

test('Search Console uses only verified LustXR properties and escapes query text in the offline report', async () => {
    const api = async (url, method, body) => {
        if (!method) return { siteEntry: [{ siteUrl: 'sc-domain:lustxr.com', permissionLevel: 'siteOwner' }] };
        assert.ok(url.includes('sc-domain%3Alustxr.com'));
        assert.equal(body.startDate, '2026-11-25');
        assert.equal(body.endDate, '2026-12-22');
        return { rows: [{ keys: ['<script>'], clicks: 1, impressions: 50, ctr: 0.02, position: 3 }] };
    };
    const tables = await searchTables(api, 28, new Date('2026-12-25T12:00:00Z'));
    const html = render(tables, 28);
    assert.match(html, /&lt;script&gt;/);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /2.0%/);
    await assert.rejects(searchTables(async () => ({ siteEntry: [{ siteUrl: 'https://example.com/' }] }), 28), /No verified/);
});
