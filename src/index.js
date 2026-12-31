const BASE = "https://ufoload.com/api/v1";

type Env = {
  UFOLOAD_API_KEY: string;
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  MOVEAN_ALLOWED_ORIGINS?: string;
};

const VIDEO_EXT = /\.(mp4|m4v|webm|mkv|mov|ogv)(?:$|[?#])/i;

function cors(request: Request, env: Env): Headers {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.MOVEAN_ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
  const allowOrigin = !allowed.length ? "*" : (allowed.includes(origin) ? origin : allowed[0]);
  return new Headers({
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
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

async function requireUser(request: Request, env: Env, admin = false): Promise<{ ok: true; email?: string } | { ok: false; status: number; error: string }> {
  const token = bearer(request);
  if (!token || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
    return { ok: false, status: 401, error: "AUTH_REQUIRED" };
  }

  const base = env.SUPABASE_URL.replace(/\/$/, "");
  const headers = { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` };
  const userResponse = await fetch(`${base}/auth/v1/user`, { headers });
  if (!userResponse.ok) return { ok: false, status: 401, error: "INVALID_SESSION" };
  const user = await userResponse.json() as { email?: string };

  if (admin) {
    const roleResponse = await fetch(`${base}/rest/v1/rpc/is_movean_admin`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: "{}",
    });
    if (!roleResponse.ok || await roleResponse.text() !== "true") {
      return { ok: false, status: 403, error: "ADMIN_REQUIRED" };
    }
  }
  return { ok: true, email: user.email };
}

async function ufo(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.UFOLOAD_API_KEY}`,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 120);
}

function standardName(type: string, id: number, title: string, suffix: string, ext: string): string {
  const base = safeName(title) || "video";
  return `movean-${type}-${id}-${base}-${suffix}.${ext.toLowerCase()}`;
}

function mediaParams(url: URL): { type: "movie" | "tv"; id: number } | null {
  const type = url.searchParams.get("type");
  const rawId = url.searchParams.get("id") || "";
  const id = Number(rawId);
  if ((type !== "movie" && type !== "tv") || !/^\\d+$/.test(rawId) || !Number.isSafeInteger(id) || id < 1) return null;
  return { type, id };
}

async function handleSearch(request: Request, env: Env, url: URL): Promise<Response> {
  const auth = await requireUser(request, env);
  if (!auth.ok) return reply(request, env, { error: auth.error }, auth.status);
  const media = mediaParams(url);
  if (!media) return reply(request, env, { error: "INVALID_MEDIA_ID" }, 400);

  const prefix = `movean-${media.type}-${media.id}-`;
  const response = await ufo(env, `/files?status=ready&q=${encodeURIComponent(prefix)}&limit=100`);
  if (!response.ok) return reply(request, env, { error: "UFOLOAD_SEARCH_FAILED", upstreamStatus: response.status }, 502);
  const payload = await response.json() as { items?: Array<{ id: string; name: string; public_id?: string; status?: string; duration_ms?: number; size?: number; max_quality?: string }> };
  const sources = (payload.items || [])
    .filter(file => file.name?.toLowerCase().startsWith(prefix) && VIDEO_EXT.test(file.name))
    .map(file => ({
      id: file.id,
      name: file.name,
      publicId: file.public_id || null,
      status: file.status || "ready",
      durationMs: file.duration_ms || null,
      size: file.size || null,
      playerUrl: file.public_id ? `https://iframe.andromedans.live/e/${encodeURIComponent(file.public_id)}` : null,
    }))
    .filter(file => Boolean(file.playerUrl));

  return reply(request, env, { found: sources.length > 0, provider: "UFOLOAD", media, sources });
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

  const name = standardName(type, id, body.title, "import", source.pathname.split(".").pop() || "mp4");
  const response = await ufo(env, "/files/import", {
    method: "POST",
    body: JSON.stringify({ url: source.toString(), name }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return reply(request, env, { error: "UFOLOAD_IMPORT_FAILED", upstreamStatus: response.status, details: result }, response.status === 401 ? 502 : 400);
  return reply(request, env, { accepted: true, provider: "UFOLOAD", name, result }, 202);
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
  if (!Number.isSafeInteger(size) || size < 1 || size > 5 * 1024 * 1024 * 1024) {
    return reply(request, env, { error: "FILE_SIZE_LIMIT", maxBytes: 5 * 1024 * 1024 * 1024 }, 413);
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
  return reply(request, env, { ...result, filename }, 201);
}

async function handleUploadComplete(request: Request, env: Env): Promise<Response> {
  const auth = await requireUser(request, env, true);
  if (!auth.ok) return reply(request, env, { error: auth.error }, auth.status);
  const body = await request.json() as { uploadId?: string };
  if (!body.uploadId || !/^[a-zA-Z0-9_-]{4,128}$/.test(body.uploadId)) return reply(request, env, { error: "INVALID_UPLOAD_ID" }, 400);
  const response = await ufo(env, `/files/uploads/${encodeURIComponent(body.uploadId)}/complete`, { method: "POST", body: JSON.stringify({}) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return reply(request, env, { error: "UFOLOAD_UPLOAD_COMPLETE_FAILED", upstreamStatus: response.status, details: result }, 502);
  return reply(request, env, { completed: true, result }, 200);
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
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request, env) });
    if (url.pathname === "/api/media/health" && request.method === "GET") {
      return reply(request, env, { ok: true, service: "MOVEAN Media Finder", provider: "UFOLOAD", youtubePlayback: false });
    }
    if (!env.UFOLOAD_API_KEY) return reply(request, env, { error: "UFOLOAD_API_KEY_NOT_CONFIGURED" }, 503);

    try {
      if (url.pathname === "/api/media/search" && request.method === "GET") return await handleSearch(request, env, url);
      if (url.pathname === "/api/media/import" && request.method === "POST") return await handleImport(request, env);
      if (url.pathname === "/api/media/upload/init" && request.method === "POST") return await handleUploadInit(request, env);
      if (url.pathname === "/api/media/upload/complete" && request.method === "POST") return await handleUploadComplete(request, env);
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
