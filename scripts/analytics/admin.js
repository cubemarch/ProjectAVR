import { EVENTS } from '../../src/analytics.js';

const admin = 'https://analyticsadmin.googleapis.com/v1beta/';
const measurement = 'G-HK6Q0JBGTC';
export const outbound = [EVENTS.AFFILIATE_CLICK, EVENTS.STOREFRONT_CLICK, EVENTS.CAM_CLICK];
const dimensions = {
    partner: 'Partner', program: 'Partner placement', from: 'Outbound click location', card: 'Card type',
    discovery: 'Discovery path', search_surface: 'Search area', search_method: 'Search input method',
    search_words: 'Search word count', search_outcome: 'Search outcome', result_band: 'Search result range',
    webxr_api: 'WebXR API availability', input: 'First interaction input', after: 'First interaction delay', surface: 'Gate surface',
    asks: 'Gate requirement', method: 'Gate pass method', via: 'Check route', outcome: 'Check outcome'
};

async function list(api, path, field) {
    const items = [];
    let page;
    do {
        const url = new URL(admin + path);
        if (page) url.searchParams.set('pageToken', page);
        const data = await api(url.href);
        items.push(...(data[field] || []));
        page = data.nextPageToken;
    } while (page);
    return items;
}

// Never choose the first account, a display name match or a similarly named staging property.
export async function findStream(api) {
    const accounts = await list(api, 'accountSummaries', 'accountSummaries');
    for (const account of accounts) {
        for (const { property } of account.propertySummaries || []) {
            const streams = await list(api, property + '/dataStreams', 'dataStreams');
            const stream = streams.find((s) => s.webStreamData?.measurementId === measurement);
            if (stream) return { property, stream: stream.name };
        }
    }
    throw Error('No accessible GA4 stream matches ' + measurement);
}

export async function configure(api, { property, stream }, apply) {
    const custom = await list(api, property + '/customDimensions', 'customDimensions');
    const events = await list(api, property + '/keyEvents', 'keyEvents');
    const settingsUrl = 'https://analyticsadmin.googleapis.com/v1alpha/' + stream + '/enhancedMeasurementSettings';
    const settings = await api(settingsUrl);
    const actions = [];
    // Enhanced measurement would independently send destinations, terms, titles,
    // form details and unsanitized history URLs. Preserve scroll and master settings.
    const disable = ['outboundClicksEnabled', 'siteSearchEnabled', 'formInteractionsEnabled',
        'fileDownloadsEnabled', 'videoEngagementEnabled', 'pageChangesEnabled'].filter((key) => settings[key]);
    if (disable.length) {
        actions.push('Disable automatic capture of ' + disable.join(', '));
        if (apply) {
            const changed = await api(settingsUrl + '?updateMask=' + disable.join(','), 'PATCH',
                Object.fromEntries(disable.map((key) => [key, false])));
            if (disable.some((key) => changed[key])) throw Error('Enhanced measurement change was not applied.');
        }
    }
    for (const [parameterName, displayName] of Object.entries(dimensions)) {
        if (custom.some((c) => c.scope === 'EVENT' && c.parameterName === parameterName)) continue;
        actions.push('Register ' + parameterName);
        if (apply) await api(admin + property + '/customDimensions', 'POST', { parameterName, displayName, scope: 'EVENT' });
    }
    for (const eventName of outbound) {
        if (events.some((e) => e.eventName === eventName)) continue;
        actions.push('Mark key event ' + eventName);
        if (apply) await api(admin + property + '/keyEvents', 'POST', { eventName, countingMethod: 'ONCE_PER_EVENT' });
    }
    return actions;
}
