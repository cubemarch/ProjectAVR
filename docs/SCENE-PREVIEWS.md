# Full Scene Previews

The directory places this shelf first, with its navigation link directly below Home. Search and studio selection run in the browser. Playback and the paid visit are separate actions. The paid site hosts the full release. LustXR holds the promotional trailer.

## Data and access

The server reads the private S3 object `Directory/scenes.json` in `AVR_PREVIEW_BUCKET` (default `lustxr-unzipvr-f157ce26bf`, region `us-east-2`). The exported link list is `Directory/Full Scene Previews.csv`. The web process uses the AWS SDK default credential chain. Grant its workload identity only `s3:GetObject` for these resources within that bucket.

- `Directory/scenes.json`
- `Trailers/*`
- `Covers/*`
- `Covered/v1/*.jpg`

Keep public access blocked and keep this archive separate from the site's general-purpose storage and public CDN. The application signs requests internally. Signatures, object paths and the private directory are excluded from the public catalog. If the server cannot read the directory it returns 503. The local AWS CLI session does not grant the deployed app access.

Each entry has a stable scene ID, title, brand, trailer key, poster key, trailer duration in seconds and a publisher-generated affiliate URL. The importer checked each paid destination against the publisher's scene path. Use a distinct ID even when multiple listings share the same landing page. Only side-by-side trailers with verified cover files belong in this directory. To update the directory, validate it with `parseDirectory` in `server/routes/scene-previews.js` and check the assets before replacing the object. The server refreshes the directory every fifteen minutes.

## Playback

`/api/scene-previews/{id}/stream` redirects to a same-origin playlist or MP4 based on the existing visitor gate. Original MP4s (including range requests) and paid redirects at `/full` require a valid pass. Posters use the existing image policy. The playlist and its segments can only produce masked video, even with an age cookie.

Guest playback uses the entire trailer timeline at 12 fps by default, one eye at 320×320 and no audio. The server decodes each requested three-second segment with up to two frames of extra context on either side where available. On CPU-limited origins set `AVR_PREVIEW_FPS` to 4, 6, 8, 10 or 12. Use the same value on all replicas. This setting affects only the masked stream. The detector selects exposed male and female genitalia before overlap suppression. Masks carry across short detection gaps and stop at abrupt cuts. Breasts, buttocks and anal exposure are outside this video policy. Other areas can remain visible. A detector can miss exposures or obscure adjacent pixels. AI filtering provides no evidence of age.

Only encoded, filtered segments enter the bounded memory cache. Two jobs can run concurrently per server process. On model, decode or encode failure, the API returns an error without returning the source. Check throughput under representative load before enabling production traffic. A cold segment needs FFmpeg and CPU inference and may buffer on small machines.

## Local checks

Use the repository's Node environment, FFmpeg with libx264, and Chrome for the browser test. The Docker build installs the censor dependencies and pinned weights. For local development run the following from the repository root.

```sh
npm ci --prefix services/censor
node services/censor/scripts/install-video-model.js
npm run build
npm test
node test/scene-previews-browser.mjs
```

The browser check uses a synthetic side-by-side test pattern and runs the real detector without requesting any partner video. The tensor tests cover label selection independently from the video encoder.
