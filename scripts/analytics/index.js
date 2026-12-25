import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { authorize, google } from './google.js';
import { configure, findStream } from './admin.js';
import { analyticsTables, searchTables, render } from './report.js';

async function main() {
    const { values } = parseArgs({ options: {
        client: { type: 'string' }, days: { type: 'string', default: '28' }, apply: { type: 'boolean' }
    } });
    const days = Number(values.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw Error('Choose 1 to 365 days.');
    const api = google(await authorize(values.client || process.env.GA_DESKTOP_CLIENT, values.apply));
    const tables = [];
    const problem = (title, error) => tables.push({ title, error: error.message });
    try {
        const target = await findStream(api);
        console.log('Matched GA4 stream', target.stream);
        try {
            const actions = await configure(api, target, values.apply);
            console.log(values.apply ? 'Applied' : 'Proposed', actions);
        } catch (error) {
            problem('GA4 configuration', error);
        }
        tables.push(...await analyticsTables(api, target.property, days));
    } catch (error) {
        problem('Google Analytics', error);
    }
    try {
        tables.push(...await searchTables(api, days));
    } catch (error) {
        problem('Search Console', error);
    }
    for (const { title, error } of tables) {
        if (error) {
            console.error(title, error);
            process.exitCode = 1;
        }
    }
    if (!tables.some((t) => t.rows)) return;
    const path = join(homedir(), 'LustXR-marketing-' + Date.now() + '.html');
    await writeFile(path, render(tables, days), { mode: 0o600, flag: 'wx' });
    console.log('Private report saved to', path);
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
