/**
 * Cloudflare Worker: Notion AWS S3 Media Proxy (HN / HCMC / SG / HK Edge)
 *
 * Solves `net::ERR_TIMED_OUT` when Chrome in Vietnam connects directly to
 * `prod-files-secure.s3.us-west-2.amazonaws.com` (Oregon, USA).
 *
 * Features:
 * - Allow-listed strictly to Notion AWS S3 hostnames (never an open proxy).
 * - Origin/Referer guard for `hokusol.asia`, `*.vercel.app`, and `localhost`.
 * - Full HTTP Range support (`206 Partial Content`) for video/audio seeking.
 * - Edge cache (`caches.default`) keyed by stable S3 path (`origin + pathname`),
 *   so repeat requests stay fast even after Notion rotates `X-Amz-Signature`.
 * - Free tier: 100,000 requests/day, no Vercel 100 GB/month Hobby cap.
 */

const ALLOWED_S3_HOST_REGEX =
  /^(?:prod-files-secure\.s3(?:\.[a-z0-9-]+)?\.amazonaws\.com|s3(?:\.[a-z0-9-]+|-us-west-2)\.amazonaws\.com)$/i;

const ALLOWED_ORIGIN_REGEX =
  /^https?:\/\/(?:localhost(?::\d+)?|127\.0\.0\.1(?::\d+)?|(?:[a-z0-9-]+\.)*hokusol\.asia|[a-z0-9-]+\.vercel\.app)$/i;

const CACHE_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days at Cloudflare edge

function isAllowedOrigin(request) {
  const origin = request.headers.get("Origin");
  const referer = request.headers.get("Referer");

  // If browser sends Origin, verify it strictly
  if (origin) {
    return ALLOWED_ORIGIN_REGEX.test(origin);
  }
  // If browser sends Referer (e.g. <img>, <video>, <audio> tags), verify its origin
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      return ALLOWED_ORIGIN_REGEX.test(refOrigin);
    } catch {
      return false;
    }
  }
  // Allow direct requests with neither header only if you want curl testing;
  // browsers always send Origin or Referer on cross-origin media loads.
  return true;
}

function getCorsHeaders(request) {
  const origin = request.headers.get("Origin");
  const allowOrigin =
    origin && ALLOWED_ORIGIN_REGEX.test(origin) ? origin : "*";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Content-Type",
    "Access-Control-Expose-Headers":
      "Content-Length, Content-Range, Accept-Ranges, Content-Type",
    Vary: "Origin",
  };
}

function buildStableCacheRequest(targetUrl) {
  // Strip ephemeral X-Amz-Signature / X-Amz-Date so rotated Notion links still hit edge cache
  const stableUrl = `https://notion-media-cache.internal${targetUrl.pathname}?host=${encodeURIComponent(targetUrl.hostname)}`;
  return new Request(stableUrl, { method: "GET" });
}

export default {
  async fetch(request, _env, ctx) {
    const corsHeaders = getCorsHeaders(request);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: corsHeaders,
      });
    }

    if (!isAllowedOrigin(request)) {
      return new Response("Forbidden origin", {
        status: 403,
        headers: corsHeaders,
      });
    }

    const reqUrl = new URL(request.url);
    const rawTarget = reqUrl.searchParams.get("url");
    if (!rawTarget) {
      return new Response("Missing ?url= parameter", {
        status: 400,
        headers: corsHeaders,
      });
    }

    let targetUrl;
    try {
      targetUrl = new URL(rawTarget);
    } catch {
      return new Response("Invalid URL", { status: 400, headers: corsHeaders });
    }

    if (
      targetUrl.protocol !== "https:" ||
      !ALLOWED_S3_HOST_REGEX.test(targetUrl.hostname)
    ) {
      return new Response("Target host not allowed", {
        status: 403,
        headers: corsHeaders,
      });
    }

    const rangeHeader = request.headers.get("Range");
    const isRangeRequest = Boolean(rangeHeader);
    const cache = caches.default;
    const cacheKey = buildStableCacheRequest(targetUrl);

    // Check Cloudflare edge cache first for full GET requests (images/audio)
    if (!isRangeRequest) {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const hitHeaders = new Headers(cached.headers);
        for (const [k, v] of Object.entries(corsHeaders)) {
          hitHeaders.set(k, v);
        }
        hitHeaders.set("X-Proxy-Cache", "HIT");
        return new Response(cached.body, {
          status: cached.status,
          statusText: cached.statusText,
          headers: hitHeaders,
        });
      }
    }

    // Stream from Notion S3 with Range support (important for video/audio seeking)
    const upstreamHeaders = new Headers();
    if (rangeHeader) {
      upstreamHeaders.set("Range", rangeHeader);
    }

    let upstreamResponse;
    try {
      upstreamResponse = await fetch(targetUrl.toString(), {
        method: "GET",
        headers: upstreamHeaders,
      });
    } catch (err) {
      return new Response(`Upstream S3 error: ${err?.message || "timeout"}`, {
        status: 502,
        headers: corsHeaders,
      });
    }

    const responseHeaders = new Headers();
    const passThroughHeaders = [
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
      "etag",
      "last-modified",
    ];
    for (const h of passThroughHeaders) {
      const val = upstreamResponse.headers.get(h);
      if (val) responseHeaders.set(h, val);
    }
    if (!responseHeaders.has("accept-ranges")) {
      responseHeaders.set("accept-ranges", "bytes");
    }
    for (const [k, v] of Object.entries(corsHeaders)) {
      responseHeaders.set(k, v);
    }
    responseHeaders.set(
      "Cache-Control",
      upstreamResponse.ok
        ? `public, max-age=${CACHE_TTL_SECONDS}, immutable`
        : "no-store"
    );
    responseHeaders.set("X-Proxy-Cache", "MISS");

    const clientResponse = new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });

    // Store full successful GET responses in Cloudflare edge cache (skip huge 206 slices)
    const contentLength = Number(upstreamResponse.headers.get("content-length") || 0);
    const isCacheableSize = contentLength > 0 && contentLength <= 25 * 1024 * 1024;
    if (!isRangeRequest && upstreamResponse.status === 200 && isCacheableSize) {
      ctx.waitUntil(cache.put(cacheKey, clientResponse.clone()));
    }

    return clientResponse;
  },
};
