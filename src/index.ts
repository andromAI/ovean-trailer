const BASE = "https://ufoload.com/api/v1";

type Env = {
  UFOLOAD_API_KEY: string;
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  MOVEAN_ALLOWED_ORIGINS?: string;
  TMDB_API_KEY?: string;
};

const VIDEO_EXT = /\.(mp4|m4v|webm|mkv|mov|ogv)(?:$|[?#])/i;
const MAX_FILE_BYTES = 5 * 1024 * 1024 * 1024;

function cors(request: Request, env: Env): Headers {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.MOVEAN_ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
  const allowOrigin = !allowed.length ? "*" : (allowed.includes(origin) ? origin : "null");
  return new Headers({
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Movean-Filename, X-Movean-Kind, X-Movean-Title, X-Movean-Type, X-Movean-Id, X-Movean-Size, X-Movean-Rights-Confirmed",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  });
}

function reply(request: Request, env: Env, data: unknown, status = 200): Response {
  const headers = cors(request, env);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers });
}

function bearer(request: Request): string {
  const value = request.headers.get("Authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}

async function requireUser(request: Request, env: Env, admin = false): Promise<{ ok: true } | { ok: false; status: number; error: string; missing?: string[] }> {
  const token = bearer(request);
  if (!token) {
    return { ok: false, status: 401, error: "AUTH_REQUIRED: missing Bearer token" };
  }
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
    return {
      ok: false,
      status: 503,
      error: "SUPABASE_AUTH_NOT_CONFIGURED",
      missing: [
        ...(!env.SUPABASE_URL ? ["SUPABASE_URL"] : []),
        ...(!env.SUPABASE_ANON_KEY ? ["SUPABASE_ANON_KEY"] : []),
      ],
    };
  }

  const base = env.SUPABASE_URL.replace(/\/$/, "");
  const headers = { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` };
  const userResponse = await fetch(`${base}/auth/v1/user`, { headers });
  if (!userResponse.ok) return { ok: false, status: 401, error: "INVALID_SESSION" };

  if (admin) {
    const roleResponse = await fetch(`${base}/rest/v1/rpc/is_movean_admin`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: "{}",
    });
    if (!roleResponse.ok || (await roleResponse.text()) !== "true") {
      return { ok: false, status: 403, error: "ADMIN_REQUIRED" };
    }
  }
  return { ok: true };
}

async function ufo(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${BASE}${path}`, {
    ...init,
    // Public GET lookups should fail promptly instead of leaving trailer UI
    // in an endless loading state. Upload/import POSTs keep their own lifecycle.
    signal: init.signal || (init.method && init.method !== "GET" ? undefined : AbortSignal.timeout(12000)),
    headers: {
      Authorization: `Bearer ${env.UFOLOAD_API_KEY}`,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 100);
}

function standardName(type: string, id: number, title: string, suffix: string, ext: string): string {
  return `movean-${type}-${id}-${safeName(title) || "video"}-${suffix}.${ext.toLowerCase()}`;
}

function mediaParams(url: URL): { type: "movie" | "tv"; id: number } | null {
  const type = url.searchParams.get("type");
  const rawId = url.searchParams.get("id") || "";
  const id = Number(rawId);
  if ((type !== "movie" && type !== "tv") || !/^\d+$/.test(rawId) || !Number.isSafeInteger(id) || id < 1) return null;
  return { type, id };
}

function fileIdParam(url: URL): string | null {
  const id = url.searchParams.get("fileId") || url.searchParams.get("id") || "";
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : null;
}

function publicPlayerUrl(file: any): string | null {
  const publicId = typeof file?.public_id === "string" ? file.public_id : "";
  return publicId ? `https://iframe.andromedans.live/e/${encodeURIComponent(publicId)}` : null;
}

async function signedPlaybackUrl(env: Env, fileId: string): Promise<string | null> {
  const response = await ufo(env, `/files/${encodeURIComponent(fileId)}/links`, {
    method: "POST",
    body: JSON.stringify({ ttl: 21600 }),
  });
  if (!response.ok) return null;
  const links = await response.json() as any;
  return typeof links?.playback === "string" ? links.playback : null;
}


async function handleTmdbImageProxy(request: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  const rawPath = url.searchParams.get("path") || "";
  const size = url.searchParams.get("size") || "w500";
  const allowedSizes = new Set(["w45", "w92", "w154", "w185", "w300", "w342", "w500", "w780", "w1280", "original", "h632"]);
  const safePathChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./-";
  const validPath = rawPath.startsWith("/") && [...rawPath].every((char) => safePathChars.includes(char));
  if (!validPath || rawPath.includes("..") || !allowedSizes.has(size)) {
    return reply(request, env, { error: "INVALID_TMDB_IMAGE_PATH" }, 400);
  }

  // Stable cache key independent of query parameter order.
  const cacheKey = new Request(new URL("/__image-cache/" + size + rawPath, url.origin).toString(), { method: "GET" });
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const headers = cors(request, env);
    headers.set("Content-Type", cached.headers.get("Content-Type") || "image/jpeg");
    headers.set("Cache-Control", "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-MOVEAN-Image-Cache", "HIT");
    return new Response(cached.body, { status: 200, headers });
  }

  const upstream = await fetch("https://image.tmdb.org/t/p/" + size + rawPath, {
    headers: { Accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
    cf: { cacheTtl: 604800, cacheEverything: true },
    signal: AbortSignal.timeout(6500),
  });
  if (!upstream.ok) {
    return reply(request, env, { error: "TMDB_IMAGE_UPSTREAM_ERROR", upstreamStatus: upstream.status }, upstream.status === 404 ? 404 : 502);
  }

  const cacheHeaders = new Headers();
  cacheHeaders.set("Content-Type", upstream.headers.get("Content-Type") || "image/jpeg");
  cacheHeaders.set("Cache-Control", "public, max-age=604800, s-maxage=604800, stale-while-revalidate=86400");
  const cacheResponse = new Response(upstream.clone().body, { status: 200, headers: cacheHeaders });
  ctx.waitUntil(cache.put(cacheKey, cacheResponse));

  const headers = cors(request, env);
  headers.set("Content-Type", cacheHeaders.get("Content-Type") || "image/jpeg");
  headers.set("Cache-Control", "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-MOVEAN-Image-Cache", "MISS");
  return new Response(upstream.body, { status: 200, headers });
}

async function handleTmdbProxy(request: Request, env: Env, url: URL): Promise<Response> {
  if (!env.TMDB_API_KEY) return reply(request, env, { error: "TMDB_PROXY_NOT_CONFIGURED", message: "Add TMDB_API_KEY as a Worker secret." }, 503);
  const path = url.searchParams.get("path") || "";
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("..") || path.length > 1800) {
    return reply(request, env, { error: "INVALID_TMDB_PATH" }, 400);
  }
  const upstreamUrl = new URL("https://api.themoviedb.org/3" + path);
  const response = await fetch(upstreamUrl.toString(), {
    method: "GET",
    headers: { Authorization: `Bearer ${env.TMDB_API_KEY}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.text();
  const headers = cors(request, env);
  headers.set("Content-Type", response.headers.get("Content-Type") || "application/json; charset=utf-8");
  headers.set("Cache-Control", response.ok ? "public, max-age=300, s-maxage=900" : "no-store");
  headers.set("X-MOVEAN-TMDB-STATUS", String(response.status));
  return new Response(body, { status: response.status, headers });
}

async function handleSearch(request: Request, env: Env, url: URL): Promise<Response> {
  const auth = await requireUser(request, env, true);
  if (!auth.ok) return reply(request, env, { error: auth.error }, auth.status);

  const media = mediaParams(url);
  if (!media) return reply(request, env, { error: "INVALID_MEDIA_ID" }, 400);
  const prefix = `movean-${media.type}-${media.id}-`;
  const response = await ufo(env, `/files?status=ready&q=${encodeURIComponent(prefix)}&limit=100`);
  if (!response.ok) return reply(request, env, { error: "UFOLOAD_SEARCH_FAILED", upstreamStatus: response.status }, 502);

  const payload = await response.json() as { items?: any[]; total?: number };
  const files = (payload.items || [])
    .filter(file => typeof file?.name === "string" && file.name.toLowerCase().startsWith(prefix) && VIDEO_EXT.test(file.name) && file.id)
    .slice(0, 20);
  const sources = (await Promise.all(files.map(async file => ({
    id: String(file.id),
    name: String(file.name || ""),
    publicId: file.public_id || null,
    status: file.status || "ready",
    durationMs: file.duration_ms || null,
    size: file.size || null,
    maxQuality: file.max_quality || null,
    playerUrl: publicPlayerUrl(file),
    playbackUrl: await signedPlaybackUrl(env, String(file.id)),
  })))).filter(file => file.id && (file.playbackUrl || file.playerUrl));

  return reply(request, env, { found: sources.length > 0, provider: "UFOLOAD", media, total: sources.length, sources });
}

async function handlePublicSearch(request: Request, env: Env, url: URL): Promise<Response> {
  const media = mediaParams(url);
  if (!media) return reply(request, env, { error: "INVALID_MEDIA_ID" }, 400);
  const prefix = `movean-${media.type}-${media.id}-`;
  // Search by the exact MOVEAN title prefix without a ready-only filter.
  // UFOLOAD can temporarily report an uploaded file as processing, and a
  // ready-only search incorrectly made existing uploads look absent.
  let response = await ufo(env, `/files?q=${encodeURIComponent(prefix)}&limit=100`);
  if (!response.ok) return reply(request, env, { error: "UFOLOAD_SEARCH_FAILED", upstreamStatus: response.status }, 502);
  let payload = await response.json() as { items?: any[] };
  let files = (payload.items || [])
    .filter(file => typeof file?.name === "string" && file.name.toLowerCase().startsWith(prefix) && VIDEO_EXT.test(file.name) && !file.name.toLowerCase().includes('-trailer.') && file.id);
  // Some UFOLOAD search configurations ignore the q parameter. Fall back
  // to a bounded folder listing and apply the same strict filename match.
  if (!files.length) {
    response = await ufo(env, "/files?limit=100");
    if (!response.ok) return reply(request, env, { error: "UFOLOAD_LIBRARY_SCAN_FAILED", upstreamStatus: response.status }, 502);
    payload = await response.json() as { items?: any[] };
    files = (payload.items || [])
      .filter(file => typeof file?.name === "string" && file.name.toLowerCase().startsWith(prefix) && VIDEO_EXT.test(file.name) && !file.name.toLowerCase().includes('-trailer.') && file.id);
  }
  const sources = files
    .sort((a, b) => Number(b.status === "ready") - Number(a.status === "ready"))
    .slice(0, 8)
    .map(file => ({
      id: String(file.id),
      name: String(file.name || ""),
      status: file.status || "unknown",
      durationMs: file.duration_ms || null,
      size: file.size || null,
      maxQuality: file.max_quality || null,
      playerUrl: publicPlayerUrl(file),
      playbackUrl: null,
    })).filter(file => file.id && file.playerUrl);
  return reply(request, env, { found: sources.length > 0, provider: "UFOLOAD", media, total: sources.length, sources });
}

async function handleFile(request: Request, env: Env, url: URL): Promise<Response> {
  const auth = await requireUser(request, env, true);
  if (!auth.ok) return reply(request, env, { error: auth.error }, auth.status);
  const id = fileIdParam(url);
  if (!id) return reply(request, env, { error: "INVALID_FILE_ID" }, 400);

  const response = await ufo(env, `/files/${encodeURIComponent(id)}`);
  const result = await response.json().catch(() => ({})) as any;
  if (!response.ok) return reply(request, env, { error: "UFOLOAD_FILE_LOOKUP_FAILED", upstreamStatus: response.status }, response.status === 404 ? 404 : 502);
  const file = result.file || result;
  const links = result.links || {};
  return reply(request, env, {
    file,
    status: file.status || "unknown",
    playerUrl: publicPlayerUrl(file),
    playbackUrl: links.playback || null,
    posterUrl: links.poster || null,
    expiresAt: links.expires_at || null,
    playbackMode: "ufoload-player",
  });
}

async function handleImport(request: Request, env: Env): Promise<Response> {
  const auth = await requireUser(request, env, true);
  if (!auth.ok) return reply(request, env, { error: auth.error }, auth.status);

  const body = await request.json() as { url?: string; title?: string; type?: string; id?: number; rightsConfirmed?: boolean };
  const type = body.type;
  const id = Number(body.id);
  if (body.rightsConfirmed !== true) return reply(request, env, { error: "RIGHTS_CONFIRMATION_REQUIRED" }, 400);
  if ((type !== "movie" && type !== "tv") || !Number.isSafeInteger(id) || id < 1 || !body.title?.trim()) {
    return reply(request, env, { error: "INVALID_MEDIA_DETAILS" }, 400);
  }

  let source: URL;
  try { source = new URL(body.url || ""); } catch { return reply(request, env, { error: "INVALID_VIDEO_URL" }, 400); }
  if (source.protocol !== "https:" || !VIDEO_EXT.test(source.pathname)) {
    return reply(request, env, { error: "DIRECT_VIDEO_URL_REQUIRED", message: "Use a direct HTTPS video file URL (MP4, WebM, MKV, MOV or OGV)." }, 400);
  }
  const host = source.hostname.toLowerCase();
  const isYoutubeHost = host === "youtube.com" || host.endsWith(".youtube.com") ||
    host === "youtu.be" || host === "youtube-nocookie.com" || host.endsWith(".youtube-nocookie.com") ||
    host === "googlevideo.com" || host.endsWith(".googlevideo.com");
  if (isYoutubeHost) return reply(request, env, { error: "YOUTUBE_SOURCE_NOT_SUPPORTED" }, 400);

  const name = standardName(type, id, body.title, "import", source.pathname.split(".").pop() || "mp4");
  const response = await ufo(env, "/files/import", {
    method: "POST",
    body: JSON.stringify({ url: source.toString(), name }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return reply(request, env, { error: "UFOLOAD_IMPORT_FAILED", upstreamStatus: response.status, details: result }, 502);
  return reply(request, env, { accepted: true, provider: "UFOLOAD", name, import: (result as any).import || result }, 202);
}

async function handleDirectUpload(request: Request, env: Env): Promise<Response> {
  const auth = await requireUser(request, env, true);
  if (!auth.ok) return reply(request, env, { error: auth.error }, auth.status);

  const type = request.headers.get("X-Movean-Type") || "";
  const id = Number(request.headers.get("X-Movean-Id") || "");
  const title = request.headers.get("X-Movean-Title") || "";
  const originalName = request.headers.get("X-Movean-Filename") || "video.mp4";
  const uploadKind = request.headers.get("X-Movean-Kind") === "trailer" ? "trailer" : "upload";
  const size = Number(request.headers.get("X-Movean-Size") || request.headers.get("Content-Length") || "0");
  if (request.headers.get("X-Movean-Rights-Confirmed") !== "true") {
    return reply(request, env, { error: "RIGHTS_CONFIRMATION_REQUIRED" }, 400);
  }
  if ((type !== "movie" && type !== "tv") || !Number.isSafeInteger(id) || id < 1 || !title.trim()) {
    return reply(request, env, { error: "INVALID_MEDIA_DETAILS" }, 400);
  }
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_BYTES) {
    return reply(request, env, { error: "FILE_SIZE_LIMIT", maxBytes: MAX_FILE_BYTES }, 413);
  }
  const ext = originalName.split(".").pop()?.toLowerCase() || "";
  if (ext !== "mp4") return reply(request, env, { error: "MP4_REQUIRED" }, 400);
  if (!request.body) return reply(request, env, { error: "UPLOAD_BODY_MISSING" }, 400);

  const filename = standardName(type, id, title, uploadKind, "mp4");
  const response = await ufo(env, "/files?folder_id=root", {
    method: "POST",
    headers: {
      "X-File-Name": encodeURIComponent(filename),
      "Content-Type": "application/octet-stream",
    },
    body: request.body,
  });
  const result = await response.json().catch(() => ({})) as any;
  if (!response.ok) {
    return reply(request, env, {
      error: "UFOLOAD_UPLOAD_FAILED",
      upstreamStatus: response.status,
      details: result,
    }, 502);
  }
  const file = result.file || result;
  return reply(request, env, {
    uploaded: true,
    duplicate: Boolean(result.duplicate),
    file,
    playerUrl: publicPlayerUrl(file),
  }, response.status === 200 ? 200 : 201);
}

async function handleUploadInit(request: Request, env: Env): Promise<Response> {
  const auth = await requireUser(request, env, true);
  if (!auth.ok) return reply(request, env, { error: auth.error }, auth.status);

  const body = await request.json() as { filename?: string; size?: number; mimeType?: string; title?: string; type?: string; id?: number; rightsConfirmed?: boolean };
  const type = body.type;
  const id = Number(body.id);
  const size = Number(body.size);
  if (body.rightsConfirmed !== true) return reply(request, env, { error: "RIGHTS_CONFIRMATION_REQUIRED" }, 400);
  if ((type !== "movie" && type !== "tv") || !Number.isSafeInteger(id) || id < 1 || !body.title?.trim()) {
    return reply(request, env, { error: "INVALID_MEDIA_DETAILS" }, 400);
  }
  if (!Number.isSafeInteger(size) || size < 1) {
    return reply(request, env, { error: "INVALID_FILE_SIZE" }, 400);
  }
  const ext = (body.filename || "").split(".").pop()?.toLowerCase() || "";
  if (!["mp4", "m4v", "webm", "mkv", "mov", "ogv"].includes(ext)) {
    return reply(request, env, { error: "UNSUPPORTED_VIDEO_FORMAT" }, 400);
  }

  const filename = standardName(type, id, body.title, "upload", ext);
  const response = await ufo(env, "/files/uploads", {
    method: "POST",
    body: JSON.stringify({ filename, size, mime_type: body.mimeType || "application/octet-stream", folder_id: "root" }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return reply(request, env, { error: "UFOLOAD_UPLOAD_INIT_FAILED", upstreamStatus: response.status, details: result }, 502);
  return reply(request, env, { ...(result as any), filename }, 201);
}

async function handleUploadPart(request: Request, env: Env, uploadId: string, partNumber: number): Promise<Response> {
  const auth = await requireUser(request, env, true);
  if (!auth.ok) return reply(request, env, { error: auth.error }, auth.status);
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(uploadId) || !Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return reply(request, env, { error: 'INVALID_UPLOAD_PART' }, 400);
  }
  if (!request.body) return reply(request, env, { error: 'UPLOAD_PART_BODY_MISSING' }, 400);
  const response = await ufo(env, `/files/uploads/${encodeURIComponent(uploadId)}/parts/${partNumber}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: request.body,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return reply(request, env, { error: 'UFOLOAD_UPLOAD_PART_FAILED', upstreamStatus: response.status, details: result }, response.status);
  return reply(request, env, { uploaded: true, partNumber, result }, 200);
}

async function handleUploadComplete(request: Request, env: Env): Promise<Response> {
  const auth = await requireUser(request, env, true);
  if (!auth.ok) return reply(request, env, { error: auth.error }, auth.status);
  const body = await request.json() as { uploadId?: string; partCount?: number };
  if (!body.uploadId || !/^[a-zA-Z0-9_-]{4,128}$/.test(body.uploadId) || !Number.isSafeInteger(body.partCount) || Number(body.partCount) < 1 || Number(body.partCount) > 10000) {
    return reply(request, env, { error: 'INVALID_UPLOAD_COMPLETION' }, 400);
  }
  const response = await ufo(env, `/files/uploads/${encodeURIComponent(body.uploadId)}/complete`, {
    method: 'POST',
    body: JSON.stringify({ part_count: body.partCount }),
  });
  const result = await response.json().catch(() => ({})) as any;
  if (!response.ok) return reply(request, env, { error: 'UFOLOAD_UPLOAD_COMPLETE_FAILED', upstreamStatus: response.status, details: result }, response.status);
  const file = result.file || result;
  return reply(request, env, { completed: true, duplicate: Boolean(result.duplicate), file, playerUrl: publicPlayerUrl(file) }, 200);
}

async function handleImports(request: Request, env: Env): Promise<Response> {
  const auth = await requireUser(request, env, true);
  if (!auth.ok) return reply(request, env, { error: auth.error }, auth.status);
  const response = await ufo(env, "/files/import");
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return reply(request, env, { error: "UFOLOAD_IMPORT_STATUS_FAILED", upstreamStatus: response.status }, 502);
  return reply(request, env, result);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request, env) });
    if (url.pathname === "/api/media/health" && request.method === "GET") {
      return reply(request, env, { ok: true, service: "MOVEAN Media Finder", providers: ["TMDB YouTube trailers", "UFOLOAD uploads"], youtubePlayback: true });
    }
    if (url.pathname === "/api/tmdb" && request.method === "GET") return await handleTmdbProxy(request, env, url);
    if (url.pathname === "/api/tmdb-image" && request.method === "GET") return await handleTmdbImageProxy(request, env, url, ctx);
    if (!env.UFOLOAD_API_KEY) return reply(request, env, { error: "UFOLOAD_API_KEY_NOT_CONFIGURED" }, 503);

    try {
      if (url.pathname === "/api/media/search" && request.method === "GET") return await handleSearch(request, env, url);
      if (url.pathname === "/api/media/public/search" && request.method === "GET") return await handlePublicSearch(request, env, url);
      if (url.pathname === "/api/media/file" && request.method === "GET") return await handleFile(request, env, url);
      if (url.pathname === "/api/media/import" && request.method === "POST") return await handleImport(request, env);
      if (url.pathname === "/api/media/upload" && request.method === "POST") return await handleDirectUpload(request, env);
      if (url.pathname === "/api/media/upload/init" && request.method === "POST") return await handleUploadInit(request, env);
      if (url.pathname === "/api/media/upload/complete" && request.method === "POST") return await handleUploadComplete(request, env);
      const uploadPartMatch = url.pathname.match(/^\/api\/media\/upload\/([a-zA-Z0-9_-]{4,128})\/part$/);
      if (uploadPartMatch && request.method === "PUT") {
        const partNumber = Number(url.searchParams.get("partNumber") || "");
        return await handleUploadPart(request, env, uploadPartMatch[1], partNumber);
      }
      if (url.pathname === "/api/media/imports" && request.method === "GET") return await handleImports(request, env);
      if (url.pathname === "/api/trailer" || url.pathname === "/trailer") {
        return reply(request, env, { error: "YOUTUBE_TRAILER_API_DISABLED", message: "MOVEAN uses its own licensed media library now." }, 410);
      }
      return reply(request, env, { error: "NOT_FOUND" }, 404);
    } catch (error) {
      console.error(JSON.stringify({ event: "media_worker_error", path: url.pathname, message: error instanceof Error ? error.message : String(error) }));
      return reply(request, env, { error: "MEDIA_WORKER_ERROR" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
