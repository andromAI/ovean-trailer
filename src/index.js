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

    const cache = caches.default;
    const cacheKey = new Request(url.toString(), request);
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    try {
      const headers = {
        Authorization: `Bearer ${env.TMDB_READ_ACCESS_TOKEN}`,
        Accept: "application/json",
      };

      let response = await fetch(
        `https://api.themoviedb.org/3/${type}/${id}/videos?language=en-US`,
        { headers },
      );

      if (!response.ok) {
        return json({ error: "TMDB_REQUEST_FAILED", status: response.status }, 502);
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

      videos.sort((a, b) => rankVideo(b) - rankVideo(a)
        || (b.published_at || "").localeCompare(a.published_at || ""));

      const selected = videos[0];
      const result = selected ? {
        found: true,
        source: "TMDB",
        id,
        mediaType: type,
        video: selected,
        embedUrl: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(selected.key)}?rel=0`,
        watchUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(selected.key)}`,
        thumbnailUrl: `https://i.ytimg.com/vi/${encodeURIComponent(selected.key)}/hqdefault.jpg`,
      } : {
        found: false,
        source: "TMDB",
        id,
        mediaType: type,
        video: null,
        message: "TMDB has no YouTube trailer or teaser for this title.",
      };

      const output = json(result);
      await cache.put(cacheKey, output.clone());
      return output;
    } catch {
      return json({ error: "TRAILER_LOOKUP_FAILED" }, 502);
    }
  },
};
