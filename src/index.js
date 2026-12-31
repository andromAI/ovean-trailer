const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "Content-Type",
  "cache-control": "public, max-age=300",
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extra },
  });
}

function rankVideo(video) {
  return (video.official ? 100 : 0)
    + (video.type === "Trailer" ? 30 : video.type === "Teaser" ? 10 : 0)
    + (video.iso_639_1 === "en" ? 8 : video.iso_639_1 === "xx" ? 4 : 0)
    + (/official/i.test(video.name || "") ? 2 : 0);
}

function normalizeKinoCheckVideo(video) {
  const key = video?.youtube_video_id;
  if (!key) return null;

  const categories = Array.isArray(video.categories) ? video.categories : [];
  const type = categories.includes("Trailer")
    ? "Trailer"
    : categories.includes("Teaser") ? "Teaser" : null;

  if (!type) return null;

  return {
    id: video.id || key,
    key,
    site: "YouTube",
    type,
    name: video.title || type,
    official: true,
    iso_639_1: video.language || "en",
    published_at: video.published || "",
    thumbnailUrl: video.youtube_thumbnail || video.thumbnail || null,
    sourceUrl: video.url || null,
  };
}

async function getKinoCheckVideos(type, id, apiKey) {
  const endpoint = type === "movie" ? "movies" : "shows";
  const target = new URL(`https://api.kinocheck.com/${endpoint}`);
  target.searchParams.set("tmdb_id", String(id));
  target.searchParams.set("language", "en");
  target.searchParams.set("categories", "Trailer,Teaser");

  const headers = { Accept: "application/json" };
  if (apiKey) {
    headers["X-Api-Key"] = apiKey;
    headers["X-Api-Host"] = "api.kinocheck.com";
  }

  const response = await fetch(target.toString(), { headers });
  if (!response.ok) {
    return {
      videos: [],
      diagnostic: { status: response.status, ok: false, reason: "HTTP_ERROR" },
    };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return {
      videos: [],
      diagnostic: { status: response.status, ok: true, reason: "INVALID_JSON" },
    };
  }

  const rawVideos = [
    ...(Array.isArray(payload.videos) ? payload.videos : []),
    ...(payload.trailer ? [payload.trailer] : []),
  ];

  const unique = new Map();
  for (const raw of rawVideos) {
    const video = normalizeKinoCheckVideo(raw);
    if (video) unique.set(video.key, video);
  }

  const videos = [...unique.values()].sort((a, b) =>
    rankVideo(b) - rankVideo(a)
    || (b.published_at || "").localeCompare(a.published_at || "")
  );

  return {
    videos,
    diagnostic: {
      status: response.status,
      ok: true,
      rawVideoCount: rawVideos.length,
      normalizedVideoCount: videos.length,
      responseKeys: Object.keys(payload || {}),
      apiError: payload?.error ? String(payload.error).slice(0, 120) : null,
      apiMessage: payload?.message ? String(payload.message).slice(0, 240) : null,
      apiPath: payload?.path ? String(payload.path).slice(0, 160) : null,
    },
  };
}
async function getTmdbVideos(type, id, token) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };

  let response = await fetch(
    `https://api.themoviedb.org/3/${type}/${id}/videos?language=en-US`,
    { headers },
  );

  if (!response.ok) {
    throw new Error(`TMDB request failed: ${response.status}`);
  }

  let payload = await response.json();
  let videos = (payload.results || []).filter(video =>
    video.site === "YouTube" && video.key
    && ["Trailer", "Teaser"].includes(video.type)
  );

  if (!videos.length) {
    response = await fetch(
      `https://api.themoviedb.org/3/${type}/${id}/videos`,
      { headers },
    );
    if (response.ok) {
      payload = await response.json();
      videos = (payload.results || []).filter(video =>
        video.site === "YouTube" && video.key
        && ["Trailer", "Teaser"].includes(video.type)
      );
    }
  }

  return videos.sort((a, b) =>
    rankVideo(b) - rankVideo(a)
    || (b.published_at || "").localeCompare(a.published_at || "")
  );
}

function makeResult(videos, source, id, type) {
  const selected = videos[0] || null;
  return selected ? {
    found: true,
    source,
    id,
    mediaType: type,
    videos,
    video: selected,
    embedUrl: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(selected.key)}?rel=0`,
    watchUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(selected.key)}`,
    thumbnailUrl: selected.thumbnailUrl
      || `https://i.ytimg.com/vi/${encodeURIComponent(selected.key)}/hqdefault.jpg`,
  } : {
    found: false,
    source,
    id,
    mediaType: type,
    videos: [],
    video: null,
    message: "No YouTube trailer or teaser was found for this title.",
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: JSON_HEADERS });
    }
    if (request.method !== "GET") {
      return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    }
    if (url.pathname !== "/api/trailer" && url.pathname !== "/trailer") {
      return json({ error: "NOT_FOUND" }, 404);
    }

    const type = url.searchParams.get("type");
    const idText = url.searchParams.get("id") || "";
    const id = Number(idText);

    if ((type !== "movie" && type !== "tv") || !/^[0-9]+$/.test(idText)
      || !Number.isSafeInteger(id) || id <= 0) {
      return json({
        error: "INVALID_MEDIA_ID",
        message: "Use type=movie|tv and a positive TMDB id.",
      }, 400);
    }

    if (!env.TMDB_READ_ACCESS_TOKEN) {
      return json({ error: "TMDB_TOKEN_NOT_CONFIGURED" }, 503);
    }

    const debugMode = url.searchParams.get("debug") === "1";
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), request);
    if (!debugMode) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }

    try {
      let videos = [];
      let source = "KinoCheck";
      let kinoDiagnostic = null;

      try {
        const kinoResult = await getKinoCheckVideos(type, id, env.KINO_CHECK_API_KEY);
        videos = kinoResult.videos;
        kinoDiagnostic = kinoResult.diagnostic;
      } catch (error) {
        kinoDiagnostic = {
          ok: false,
          reason: "FETCH_EXCEPTION",
          message: String(error?.message || error).slice(0, 180),
        };
      }

      if (!videos.length) {
        source = "TMDB";
        videos = await getTmdbVideos(type, id, env.TMDB_READ_ACCESS_TOKEN);
      }

      const result = makeResult(videos, source, id, type);
      if (url.searchParams.get("debug") === "1") {
        result.debug = {
          kinoCheck: kinoDiagnostic,
          apiKeyConfigured: Boolean(env.KINO_CHECK_API_KEY),
        };
      }
      const output = json(result);
      if (!debugMode) await cache.put(cacheKey, output.clone());
      return output;
    } catch {
      return json({ error: "TRAILER_LOOKUP_FAILED" }, 502);
    }
  },
};
