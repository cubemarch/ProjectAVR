// Desktop OAuth. The code returns only to loopback and tokens stay in this process.
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { once } from 'node:events';

export async function authorize(file, edit) {
    if (process.env.GA_ACCESS_TOKEN) return process.env.GA_ACCESS_TOKEN;
    if (!file) throw Error('Supply --client /path/to/desktop-client.json or set GA_ACCESS_TOKEN.');
    const { installed } = JSON.parse(await readFile(file, 'utf8'));
    if (!installed?.client_id || !installed.client_secret) throw Error('Expected a Google Desktop app OAuth client.');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const redirect = 'http://127.0.0.1:' + server.address().port + '/callback';
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.search = new URLSearchParams({
        client_id: installed.client_id, redirect_uri: redirect, response_type: 'code',
        state, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        scope: ['analytics.readonly', 'webmasters.readonly', ...(edit ? ['analytics.edit'] : [])]
            .map((s) => 'https://www.googleapis.com/auth/' + s).join(' ')
    });
    let timer;
    try {
        const code = await new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(Error('Google sign-in timed out.')), 300_000);
            server.on('request', (req, res) => {
                const url = new URL(req.url, redirect);
                if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
                    res.writeHead(400).end();
                    return;
                }
                const value = url.searchParams.get('code');
                res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
                res.end(value ? 'Google sign-in received. You can close this tab.' : 'Permission was declined.');
                if (value) resolve(value);
                else reject(Error('Google authorization declined.'));
            });
            const fallback = () => console.log('Open in your browser\n' + auth.href);
            if (process.platform === 'darwin') execFile('open', [auth.href], (error) => { if (error) fallback(); });
            else fallback();
        });
        const res = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST', body: new URLSearchParams({
                client_id: installed.client_id, client_secret: installed.client_secret,
                redirect_uri: redirect, code, code_verifier: verifier, grant_type: 'authorization_code'
            })
        });
        const data = await res.json();
        if (!res.ok || !data.access_token) throw Error('Google token exchange failed. Check the desktop client.');
        return data.access_token;
    } finally {
        clearTimeout(timer);
        server.close();
        // Browser preconnects can otherwise keep the CLI alive after the report is saved.
        server.closeAllConnections();
    }
}

export function google(token) {
    return async (url, method = 'GET', body) => {
        const res = await fetch(url, {
            method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(30000), redirect: 'error'
        });
        const data = await res.json();
        if (!res.ok) throw Error(data.error?.message || 'Google API error ' + res.status);
        return data;
    };
}
