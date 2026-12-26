# LustXR affiliate program

The footer links to `/affiliates`. The portal has its own email-confirmed accounts,
independent of viewer accounts, creator privileges and the first-user admin rule.
Build with `npm run build` and serve with the normal application server, or use
`npm run dev`. The server creates the affiliate tables at startup.

## Launch configuration

- Configure HTTPS, the canonical `AVR_PUBLIC_URL`, trusted proxies and a real
  transactional [mail provider](EMAIL.md). In local development only, the log
  transport prints the eight-digit code to the server console. A code expires
  after ten minutes or five attempts. Sessions last one day.
- Set comma-separated database title IDs in `AVR_AFFILIATE_ORIGINALS` and
  `AVR_AFFILIATE_EXCLUSIVES`. Only public, published titles with packaged MP4
  renditions qualify. Never enable material without distribution permission.
- Set `AVR_AFFILIATE_MODELS` to consenting creator account IDs. A live listing
  requires an active HLS transcode, free public rates, and permission for stereo
  if applicable. A private turn permanently retires that broadcast from this API.
  Start a fresh broadcast to resume. Route live API requests to the ingest node.
- Empty lists yield empty collections. No third-party shelves, upload masters,
  paid recordings or private shows are included. Existing first-party media
  routes have separate access policies. This API does not secure those routes.
- Verify partner distribution agreements, age controls and territorial rights
  before enabling streams. The key authenticates the partner server. It provides
  no age assurance for an individual viewer. Enforce audience restrictions at
  the partner's playback gateway and keep keys out of browsers and logs.
- Agree on payout terms and verify ownership of the payout account independently
  before transferring funds. The current form uses a Paxum account email.
  Protect the SQLite database and backups as personal data.

## Operations

Run with the same database environment as the application. The commands below
read the current account, grant or remove streaming, and record a completed
external payment of USD 25.00. A payment reference must be unique. Use a
non-sensitive reference visible to the recipient.

```sh
node server/affiliate-admin.js show CODE
node server/affiliate-admin.js stream CODE on
node server/affiliate-admin.js stream CODE off
node server/affiliate-admin.js paid CODE 2500 TRANSACTION_REFERENCE
```

The ledger records payments. It does not transfer funds or assume a commission
rate. The dashboard counts valid referral GETs, including repeats, and at most
one new viewer registration per visit. The most recent valid referral cookie
wins for 30 days. Same-email signups are excluded. Counts are informational
and can include automated traffic. The existing affiliate-only homepage hides
normal viewer signup controls. The attribution hook runs on viewer registration,
not on partner-site purchases or email sign-in to this portal.

## Partner API v1

Generate a key under **API access** and save it once. Generate a replacement or
revoke the active key to stop subsequent requests with the old key. No query
keys are accepted. Use the canonical origin and send the bearer header on
every request, including nested HLS playlists and segments.

```sh
base=https://lustxr.com/api/affiliates/v1
curl -fsS -H "Authorization: Bearer $LX_KEY" "$base/videos?limit=20&offset=0"
curl -fsS -H "Authorization: Bearer $LX_KEY" "$base/videos/$TITLE_ID"
curl -fsS -H "Authorization: Bearer $LX_KEY" "$base/live"
```

Videos return `{total,offset,limit,videos}` in publication order, newest first.
Use a limit of 1–100. Each item exposes ID, title, synopsis, genre, projection,
stereo, duration, publication time, original and exclusive flags, and formats.
Live returns `{live}` with ID, name, projection, stereo and start time.
Use the returned origin-relative `formats[].stream` for progressive MP4 or
`live[].stream` for HLS. Stream fields are null until approved. Preserve Range,
Content-Range, Content-Length, media types and HTTP status on a playback proxy.
Keep relative playlist paths intact. Never forward a credential to a different host.

Expect 200 or 206 for successful media, 400 for bad pagination, 401 for invalid
keys, 403 for missing streaming permission, 404 for unavailable media, 416 for
invalid ranges and 429 for quota exhaustion. Respect Retry-After in seconds.
The limit is 600 requests per account per minute plus an IP limit of 2,400.
Budget for segments and playlists. Share a single upstream pull where permitted.
Use bounded backoff on server errors. Refresh the listing when a show ends.

## Checks

Run `node --test test/partner-portal.test.js` and, after a build,
`node test/partner-browser.mjs` with Playwright Chromium installed.
Both use temporary databases and intercepted mail delivery.

For a real codec and byte-delivery check, run
`AVR_TEST_PLAYBACK=1 node --test test/partner-portal.test.js` with FFmpeg and
ffprobe installed. The test builds a synthetic video, then decodes all 72
frames through both the authenticated MP4 and nested HLS endpoints.
