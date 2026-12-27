# LustXR marketing analytics

The cookie bar loads GA4 only after analytics consent. Session recording and advertising require separate choices. Reports exclude activity before consent and visits where permission was declined. Newsletter conversion cookies require analytics consent and affiliate referral cookies require advertising consent. Choices expire after 180 days and can be withdrawn from Cookie settings.

The shared tag in `public/site-metrics.js` loads Google on `lustxr.com` and
`www.lustxr.com`. The browser event inventory lives in `src/analytics.js`.
The local reporting tool matches the web stream by measurement ID
`G-HK6Q0JBGTC`. It never chooses a property by display name.

## Connect and run

1. In one Google Cloud project, enable the [Analytics Admin API](https://console.cloud.google.com/apis/library/analyticsadmin.googleapis.com),
   [Analytics Data API](https://console.cloud.google.com/apis/library/analyticsdata.googleapis.com) and
   [Search Console API](https://console.cloud.google.com/apis/library/searchconsole.googleapis.com).
2. Create a [Desktop app OAuth client](https://console.cloud.google.com/auth/clients).
   If the external app is in Testing, add the operator's email under Audience → Test users.
   Download the JSON outside the repository. Keep it out of Git, Docker and web storage.
3. Run the first command below to preview changes and generate the report.
   Sign in with the Google account that has access to both properties. The
   second command also applies measurement settings and needs GA4 Editor access.

```sh
export GA_DESKTOP_CLIENT="$HOME/Downloads/your-desktop-client.json"
npm run analytics
npm run analytics -- --apply
npm run analytics -- --days 90
```

On macOS the tool opens Google sign-in. Other platforms print the sign-in link.
The callback listens on loopback for five minutes. No refresh token is stored.
For an already authorized environment, `GA_ACCESS_TOKEN` takes precedence.
Use Analytics read access, Search Console read access and, for changes only,
Analytics edit access. Never put tokens in command arguments or site code.

Each run writes a private HTML file to the operator's home directory. Open it
locally. It contains aggregate Google search queries and business data.
The report defaults to 28 days. GA4 ends yesterday. Search Console ends three
days ago to allow for processing. A failed report section shows an error and
sets a nonzero exit status. New dimensions may take time to become queryable.

## Account changes and release checks

- Apply the settings before release. The tool adds missing event dimensions
  and marks `affiliate_click`, `storefront_click` and `cam_click` as key events.
  Existing definitions and counting methods stay intact. A click indicates a
  referral. Sales and commissions require separate partner data.
- Google's automatic outbound, form, file, video, site search and history
  events can send URLs, terms or titles independently of our code.
  The tool turns off these six features on the matching stream and leaves
  the master switch and scroll setting alone. Run the preview again to check
  for remaining changes. The site skips loading GA on requests containing
  `q`, `s`, `query`, `search` or `keyword` to protect search text and live IDs.
- Confirm the Internal Traffic filter for `traffic_type=internal` in GA4.
  Visiting `/?internal=1` marks an operator browser. `/?internal=0` clears it.
  A label alone does not exclude traffic without an active property filter.
- The offline report queries Search Console independently. For the same
  data inside GA4, check Admin → Product links → Search Console links.
  [Google's linking instructions](https://support.google.com/analytics/answer/10737381)
  require a verified Search Console owner and a GA4 Editor. Keep an existing
  valid link. A newly linked collection may need publishing in Reports → Library.
- Check Realtime after deployment. A plain visit should produce one page
  view. A search should produce one `search` after the response. Inspect
  network requests for unintended automatic `click` or `view_search_results`
  events and confirm that private query strings are absent.

## Reading the report

Use campaign links like
`https://lustxr.com/?utm_source=newsletter&utm_medium=email&utm_campaign=winter_launch&utm_content=hero`.
Use short non-personal labels made of letters, digits, underscores and hyphens.
The landing URL retains those four fields and `utm_id`. It drops other
parameters, fragments and unknown paths. Never put customer identifiers or
free text in campaign labels. The referrer keeps the source origin and
recognized same-site paths.

| Question | Fields to use |
| --- | --- |
| Which channels bring engaged visitors? | Session source, medium, campaign, engagement rate and key event rate. Compare first visit source with session source. |
| What do browsers support? | Device, operating system, browser and WebXR API availability. API availability alone cannot identify a headset. |
| What brings visitors from Google? | Search Console queries, impressions, clicks, click-through rate and average position. Google omits some low-volume queries. |
| Where does search fail? | Search area, typed or suggested input, word count, category, result range and outcome. Compare empty results with service errors separately. |
| Which placements lead to referrals? | Compare partner views, panel or theatre opens and outbound clicks by program. Discovery distinguishes search from browsing. |

A placement view requires 25% visibility and counts once per program per
document. Repeat clicks can exceed views. Search result grids are measured by
search outcomes instead of shelf impressions. Search categories use a fixed
vocabulary for immersive formats, quality, devices, live content, language and
other. No arbitrary on-site search text belongs in GA4. See
[Google's guidance on user input](https://support.google.com/analytics/answer/6366371).
