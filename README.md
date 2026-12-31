# MOVEAN Trailer Worker

A Cloudflare Worker that looks up official YouTube trailer/teaser metadata through the TMDB API and returns an embeddable YouTube URL for MOVEAN.

## API

`GET /api/trailer?type=movie&id=550`

- `type`: `movie` or `tv`
- `id`: positive TMDB ID

The response contains `found`, the selected TMDB video metadata, `embedUrl`, `watchUrl`, and `thumbnailUrl`.

## Required secret

Create a Worker secret named:

`TMDB_READ_ACCESS_TOKEN`

Use your TMDB API **Read Access Token** (Bearer token), not a browser-exposed key. Never commit it to this repository.

## Deploy with Cloudflare Workers Builds

Connect this GitHub repository to Cloudflare Workers Builds and use:

- Build command: `npm install`
- Deploy command: `npm run deploy`
- Root directory: `/`
- Production branch: `main`

The Worker configuration is in `wrangler.toml`.

## Test

After deployment:

```text
https://YOUR-WORKER.workers.dev/api/trailer?type=movie&id=550
```

If the secret is missing, the endpoint returns `503 TMDB_TOKEN_NOT_CONFIGURED`.

## Important

TMDB supplies trailer metadata and YouTube video keys, not video files. This Worker does not download, proxy, or bypass YouTube playback restrictions. The browser plays the returned YouTube embed URL.
