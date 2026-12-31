# MOVEAN Media Finder Worker

Cloudflare Worker that connects MOVEAN to the UFOLOAD video library. YouTube trailer search and playback are disabled.

## What it does

- Searches UFOLOAD files by the selected TMDB movie/series ID.
- Imports a **direct HTTPS video-file URL** into UFOLOAD (link-first workflow).
- Provides a direct-to-storage, chunked upload fallback when no usable direct file URL exists.
- Returns the UFOLOAD built-in player URL for ready files.
- Keeps the UFOLOAD API key on the server; the browser receives only short-lived upload grants.
- Uses Supabase sessions and the existing `is_movean_admin()` RPC for admin-only operations.

A normal webpage URL is not a direct video file URL. The import endpoint accepts public HTTP(S) links that point to actual video files; UFOLOAD also rejects internal/private network addresses. Only import or upload content MOVEAN has permission to host and stream.

## Configuration

### Local development

Copy `.dev.vars.example` to `.dev.vars` and fill in the values. Do not commit `.dev.vars`.

### Production Worker

Set these as Worker secrets/variables in the deployment:

- `UFOLOAD_API_KEY` — secret UFOLOAD API key.
- `SUPABASE_URL` — Supabase project URL.
- `SUPABASE_ANON_KEY` — Supabase publishable/anon key.
- `MOVEAN_ALLOWED_ORIGINS` — comma-separated allowed site origins, including the production MOVEAN origin. Example: `https://your-movean-domain.example`.

The Worker checks the Supabase session using `/auth/v1/user`. Admin routes additionally call `is_movean_admin()`. The Supabase anon key is not a service-role key and no service-role key belongs in this Worker.

## API routes

- `GET /api/media/health` — public health check.
- `GET /api/media/public/search?type=movie&id=299534` — public list of ready MOVEAN videos for a title; returns only UFOLOAD player URLs.
- `GET /api/media/search?type=movie&id=299534` — admin-only search of the account library for files named with the standard MOVEAN/TMDB prefix.
- `GET /api/media/file?id=FILE_ID` — admin-only file metadata and signed playback links.
- `POST /api/media/import` — admin-only direct-link import. JSON:
  `{ "url": "https://host.example/video.mp4", "title": "Title", "type": "movie", "id": 299534, "rightsConfirmed": true }`
- `GET /api/media/imports` — admin-only import job list.
- `POST /api/media/upload/init` — admin-only upload initialization. JSON:
  `{ "filename": "video.mp4", "size": 123456, "mimeType": "video/mp4", "title": "Title", "type": "movie", "id": 299534, "rightsConfirmed": true }`
- `POST /api/media/upload/complete` — admin-only finalization. JSON: `{ "uploadId": "..." }`.

All admin routes require `Authorization: Bearer <Supabase access token>`. The upload-init response includes `url`, `authorization`, `chunk_size`, and `upload_id`. The browser uploads chunks directly to the returned UFOLOAD URL using the returned authorization grant and `?offset=N`; it must not proxy multi-gigabyte file bodies through this Worker. Then call the complete route.

## File naming

The Worker uses predictable names so public playback lookup can associate a file with the right TMDB title:

- `movean-movie-299534-interstellar-import.mp4`
- `movean-tv-1399-example-series-upload.mp4`

## Playback

The free UFOLOAD plan provides the built-in player and single-quality HLS playback; it does not provide direct MP4 download/per-quality URLs. MOVEAN embeds the UFOLOAD player, not YouTube. The Worker can also return signed HLS playback links for account-side tooling, but the free plan's supported viewing path is the built-in player.

## Deploy

The Wrangler entrypoint is `src/index.ts`.

- Install: `npm install`
- Local Worker: `npm run dev`
- Deploy: `npm run deploy`
- Dry run: `npm run check`
