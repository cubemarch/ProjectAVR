# LustXR newsletter

## Launch checklist

1. Deploy the web build and server together. The server adds the newsletter tables to the existing SQLite database at startup. Keep the database on persistent storage. Use the same single web instance that owns live sessions.
2. Set `AVR_PUBLIC_URL=https://lustxr.com` and configure the existing [SMTP transport](EMAIL.md) with a verified From address, working reply address, SPF, DKIM and DMARC. In production, signup and sign-in reject the log transport and non-HTTPS origins. Keep cookies and query parameters intact and bypass caching for `/api/newsletter/*` and `/marketing`. Redact email action paths in access logs. These paths contain bearer tokens.
3. Install the delayed-bounce importer below. Check real delivery using a controlled inbox, including both confirmation steps, the owner notice and unsubscribe. The automated tests use a fake transport.
4. Open `/marketing`, request an eight-digit code and sign in from the same browser. Only david@lustxr.com receives the code. Codes expire in ten minutes or after five guesses. Sessions expire after four hours. No site role or ordinary account grants access.
5. Verify the mailing address and choose which event types to send. Enable promotional sending and save. This switch starts disabled. It does not pause confirmations or owner notices. The Spring 2027 announcement has its own one-time queue button. Cancellation stops unsent mail. Pausing preserves unexpired, queued mail.

The dashboard shows the latest 100 campaigns and lets the owner find and unsubscribe contacts. No dashboard action can mark a person confirmed. The signup popup waits five seconds from navigation, including time spent before the age-gate reload. It checks the request network during the countdown. A keyed digest of the signup IP suppresses prompts for 24 hours pending confirmation. On confirmation both request and confirmation addresses are matched for 180 days. Expired matches are ignored immediately and purged hourly. Unsubscribe and hard bounce delete them. Only trust the actual reverse proxy in `AVR_TRUST_PROXY`. Shared addresses can suppress the prompt for other visitors. A change of signing key invalidates old matches. Dismissing the popup hides it for the current tab session. A newsletter signup cookie also suppresses automatic prompts. An ordinary visit, a cam shelf preference or an account session does not count as a newsletter signup. Clearing browser data or changing devices can reset that recognition. Newsletter in the menu is always available.

## Sending and consent

The site records a pending request with source, time and consent version. The invitation expires after 24 hours. Opening it cannot change consent. The subscriber presses the confirmation button, and only then is the owner notified. A repeat request for a confirmed address returns the same response without sending another message. A new signup after unsubscribing needs a fresh confirmation. Account marketing opt-outs also stop newsletters for the same email. Historical account opt-ins are never imported.

Promotions use fixed, non-explicit copy with no uploaded images, performer names or unreviewed titles. All recipients get a text alternative, support contact information and an unsubscribe link. Mail clients can also submit one-click unsubscribe by POST. The newsletter uses email only.

The server checks for events every 15 seconds. Public playable releases use the library slug. Mark exclusives with comma-separated database title IDs in `AVR_AFFILIATE_EXCLUSIVES`. Both title categories wait while `AFFILIATES_ONLY` hides the catalog. Events published before enablement are excluded. Live notices cover active public creator broadcasts, excluding anonymous streams and private turns. Live jobs expire after 15 minutes and the worker rechecks room status before sending. Release and launch jobs expire after seven days.

The queue allows one promotion per address per 24 hours, with one worker send every three seconds. Confirmations and owner notices have priority. The rolling promotional cap starts at 20 a day and rises to 50, 100, 250 and 500 on days 4, 8, 15 and 29 from first promotional acceptance. This is a ceiling. Campaigns can expire before reaching all subscribers. Monitor bounces and pause if delivery deteriorates. Transient errors retry up to four times. Interrupted sends are reclaimed after five minutes. A crash after SMTP acceptance but before the database update can cause a duplicate.

## Metrics and delayed bounces

Sent means transport acceptance. Opens depend on a tracking pixel and may be blocked or prefetched. A unique click is the first visit to a message link, which scanners may also follow. With analytics permission, a conversion is a partner click, successful video playback or first live frame within seven days of that first click. It does not measure purchases. Each metric counts at most once per message. The attribution token stays in an HttpOnly cookie. Unsubscribes from an email count toward that campaign. Administrative removals and account opt-outs affect the audience totals.

SMTP recipient rejections in the 5xx range are recorded immediately. For later Postfix failures, install the following on a Linux host where the Postfix journal and the web container are accessible. Set `LUSTXR_CONTAINER` in `/etc/default/lustxr-newsletter` if the container name differs from `lustxr`. Run from the repository root.

```sh
sudo install -m 0755 scripts/newsletter/import-postfix-bounces.sh /usr/local/sbin/lustxr-import-bounces
sudo install -m 0644 scripts/newsletter/lustxr-newsletter.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start lustxr-newsletter.service
sudo systemctl enable --now lustxr-newsletter.timer
sudo journalctl -u lustxr-newsletter.service -n 10
```

The importer reads a rolling 24 hours every five minutes. It matches the Postfix queue ID and recipient, ignores soft bounces and safely replays records. If the relay is separate, pipe its matching log lines to `node server/newsletter/bounces.js` inside the web container using an authorized log forwarder. For outages longer than 24 hours, replay the missing interval. Provider-specific asynchronous webhooks and inbox complaints are outside this importer.
