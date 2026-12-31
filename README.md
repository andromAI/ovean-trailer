# MOVEAN Media Finder Worker

Cloudflare Worker for MOVEAN's YouTube-free video library integration with UFOLOAD.

## Features

- Search the account's UFOLOAD library by the standard MOVEAN/TMDB filename.
- Import a direct HTTPS video-file URL into UFOLOAD.
- Initialize direct chunked uploads to UFOLOAD storage and complete them without proxying large files through Cloudflare Workers.
- Return the UFOLOAD built-in player URL for ready files.
- Authenticate members with Supabase; restrict import/upload operations using the existing `is_movean_admin()` RPC.
- No YouTube search, embed, proxy, downloader, or playback fallback.

## Required Worker secrets / variables

Set these in the Worker deployment's secret/variable settings (never commit values):

- `UFOLOAD_API_KEY` — UFOLOAD developer API key (secret).
- `SUPABASE_URL` — project URL.
- `SUPABASE_ANON_KEY` — project publishable/anon key.
- `MOVEAN_ALLOWED_ORIGINS` — optional comma-separated site origins, e.g. `https://your-movean-domain.example`. If omitted, CORS is permissive, but all protected endpoints still require Supabase authentication.

The worker calls the existing Supabase RPC `is_movean_admin()` for admin-only operations.

## Routes

- `GET /api/media/health`
- `GET /api/media/search?type=movie&id=299534` — authenticated member; searches only your own UFOLOAD library for files beginning with `movean-movie-299534-`.
- `POST /api/media/import` — admin only. JSON: `{ "url": "https://host.example/trailer.mp4", "title": "Title", "type": "movie", "id": 299534, "rightsConfirmed": true }`. Only direct HTTPS video-file URLs are accepted.
- `POST /api/media/upload/init` — admin only. JSON: `{ "filename": "trailer.mp4", "size": 123456, "mimeType": "video/mp4", "title": "Title", "type": "movie", "id": 299534, "rightsConfirmed": true }`. Returns a short-lived UFOLOAD upload URL and grant.
- Upload the file bytes directly to the returned `url?offset=0` using the returned `authorization` header and `chunk_size`; do not send the file through this Worker. Then call `POST /api/media/upload/complete` with `{ "uploadId": "..." }`.
- `GET /api/media/imports` — admin only; shows import jobs.

All protected routes require `Authorization: Bearer <Supabase access token>`. The import and upload routes additionally require the authenticated user to pass `is_movean_admin()`.

## Library naming

The Worker creates names like:

`movean-movie-299534-interstellar-import.mp4`

and

`movean-tv-1399-breaking-bad-upload.mp4`

This makes the library search deterministic and avoids matching the wrong title.

## Playback note

The free UFOLOAD plan supports playback through its built-in player and single-quality HLS. This Worker returns the provider's player page URL, not a direct MP4 URL. Direct download/per-quality URLs are plan-gated by UFOLOAD.

Only import or upload video files that MOVEAN has permission to host and stream. A direct link is not proof of distribution rights.

## Deploy

Build command: `npm install`
Deploy command: `npm run deploy`
Root directory: `/`
