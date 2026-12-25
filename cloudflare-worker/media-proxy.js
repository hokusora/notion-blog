/**
 * Cloudflare Worker: Notion AWS S3 Media Proxy + Direct Notion File Upload Proxy
 *
 * 1. GET /?url=<notion-s3-url>
 *    - Proxies Notion AWS S3 signed media through Cloudflare edge (HN / HCMC / SG / HK)
 *      with Range (206) support & 7-day edge cache keyed by stable S3 path.
 *
 * 2. POST /upload/create | /upload/send | /upload/complete | /upload/attach
 *    - Streams files directly from browser -> Cloudflare Edge -> Notion Official File Upload API
 *      (single_part <= 20 MiB, multi_part 10 MiB chunks up to 5 GB on Notion Plus).
 *    - Zero R2 / D1 / KV storage cost ($0): 100% of file bytes are stored on Notion AWS S3.
 *    - Zero-copy body streaming on /upload/send (< 1 ms CPU, minimal RAM on Workers Free).
 *    - Protected by Origin allowlist + stateless HMAC-SHA256 X-Upload-Token (APP_PASSWORD).
 *
 * Required Cloudflare Worker Secrets (only needed for /upload/*):
 * - NOTION_API_KEY : Your Notion internal integration secret (with Insert content permission)
 * - APP_PASSWORD   : Must match APP_PASSWORD configured in Vercel / .env
 */

const ALLOWED_S3_HOST_REGEX =
  /^(?:prod-files-secure\.s3(?:\.[a-z0-9-]+)?\.amazonaws\.com|s3(?:\.[a-z0-9-]+|-us-west-2)\.amazonaws\.com)$/i;

const ALLOWED_ORIGIN_REGEX =
  /^https?:\/\/(?:localhost(?::\d+)?|127\.0\.0\.1(?::\d+)?|(?:[a-z0-9-]+\.)*hokusol\.asia|[a-z0-9-]+\.vercel\.app)$/i;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOTION_API_BASE = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";
const TOKEN_PREFIX = "hokusol-upload:";
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days at Cloudflare edge
const ALLOWED_BLOCK_TYPES = new Set(["image", "audio", "video"]);

function isAllowedOrigin(request, reqUrl) {
  const origin = request.headers.get("Origin");
  const referer = request.headers.get("Referer");

  if (origin) {
    return ALLOWED_ORIGIN_REGEX.test(origin);
  }
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      // Allow self-referer when browser media document fetches Range chunks on direct tab view
      if (reqUrl && refOrigin === reqUrl.origin) {
        return true;
      }
      return ALLOWED_ORIGIN_REGEX.test(refOrigin);
    } catch {
      return false;
    }
  }
  return true;
}

function getCorsHeaders(request) {
  const origin = request.headers.get("Origin");
  const allowOrigin =
    origin && ALLOWED_ORIGIN_REGEX.test(origin) ? origin : "*";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Content-Type, X-Upload-Token",
    "Access-Control-Expose-Headers":
      "Content-Length, Content-Range, Accept-Ranges, Content-Type",
    Vary: "Origin",
  };
}

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function toBase64Url(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function verifyUploadToken(token, appPassword) {
  if (!token || !appPassword || typeof token !== "string") return false;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return false;

  const expiresRaw = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!/^\d+$/.test(expiresRaw) || !sig) return false;

  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    return false;
  }

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(String(appPassword).trim()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`${TOKEN_PREFIX}${expiresAt}`)
  );
  const expected = toBase64Url(mac);
  return constantTimeEqual(sig, expected);
}

function buildNotionBlock(file) {
  const blockType = ALLOWED_BLOCK_TYPES.has(file.blockType)
    ? file.blockType
    : null;
  if (!blockType || !UUID_REGEX.test(String(file.id || ""))) {
    return null;
  }
  const payload = {
    type: "file_upload",
    file_upload: { id: file.id },
  };
  if (typeof file.caption === "string" && file.caption.trim()) {
    payload.caption = [
      {
        type: "text",
        text: { content: file.caption.trim().slice(0, 200) },
      },
    ];
  }
  return {
    object: "block",
    type: blockType,
    [blockType]: payload,
  };
}

async function handleUploadRoute(request, env, reqUrl, corsHeaders) {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405, corsHeaders);
  }

  if (!env?.NOTION_API_KEY || !env?.APP_PASSWORD) {
    return jsonResponse(
      {
        error:
          "Cloudflare Worker missing NOTION_API_KEY or APP_PASSWORD secret.",
      },
      503,
      corsHeaders
    );
  }

  const token = request.headers.get("X-Upload-Token") || "";
  const isAuthed = await verifyUploadToken(token, env.APP_PASSWORD);
  if (!isAuthed) {
    return jsonResponse({ error: "Unauthorized upload session" }, 401, corsHeaders);
  }

  const notionHeaders = {
    Authorization: `Bearer ${env.NOTION_API_KEY}`,
    "Notion-Version": NOTION_VERSION,
  };

  const action = reqUrl.pathname.replace(/^\/upload\/?/, "").replace(/\/+$/, "");

  // 1. Initialize upload session (single_part or multi_part)
  if (action === "create") {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders);
    }

    const mode = body.mode === "multi_part" ? "multi_part" : "single_part";
    const filename = String(body.filename || "").trim().slice(0, 240);
    const contentType = String(body.content_type || "").trim();
    if (!filename || !contentType) {
      return jsonResponse(
        { error: "filename and content_type are required" },
        400,
        corsHeaders
      );
    }

    const notionPayload = {
      mode,
      filename,
      content_type: contentType,
    };

    if (mode === "multi_part") {
      const parts = Number(body.number_of_parts);
      if (!Number.isInteger(parts) || parts < 1 || parts > 10000) {
        return jsonResponse(
          { error: "Invalid number_of_parts" },
          400,
          corsHeaders
        );
      }
      notionPayload.number_of_parts = parts;
    }

    const upstream = await fetch(`${NOTION_API_BASE}/file_uploads`, {
      method: "POST",
      headers: {
        ...notionHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(notionPayload),
    });

    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      return jsonResponse(
        { error: data.message || `Notion create failed (${upstream.status})` },
        upstream.status,
        corsHeaders
      );
    }

    return jsonResponse(
      {
        id: data.id,
        status: data.status,
        expiry_time: data.expiry_time,
      },
      200,
      corsHeaders
    );
  }

  // 2. Stream binary part (single_part or multi_part chunk) directly to Notion
  if (action === "send") {
    const uploadId = reqUrl.searchParams.get("id") || "";
    if (!UUID_REGEX.test(uploadId)) {
      return jsonResponse({ error: "Invalid upload id" }, 400, corsHeaders);
    }

    const contentType = request.headers.get("Content-Type") || "";
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      return jsonResponse(
        { error: "Content-Type must be multipart/form-data" },
        400,
        corsHeaders
      );
    }

    // Zero-copy body stream pass-through (avoids buffering 10-20 MiB chunks in RAM)
    const upstream = await fetch(
      `${NOTION_API_BASE}/file_uploads/${uploadId}/send`,
      {
        method: "POST",
        headers: {
          ...notionHeaders,
          "Content-Type": contentType,
        },
        body: request.body,
      }
    );

    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      return jsonResponse(
        { error: data.message || `Notion send failed (${upstream.status})` },
        upstream.status,
        corsHeaders
      );
    }

    return jsonResponse(
      { id: data.id, status: data.status },
      200,
      corsHeaders
    );
  }

  // 3. Finalize multi_part upload
  if (action === "complete") {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders);
    }

    const uploadId = String(body.id || "");
    if (!UUID_REGEX.test(uploadId)) {
      return jsonResponse({ error: "Invalid upload id" }, 400, corsHeaders);
    }

    const upstream = await fetch(
      `${NOTION_API_BASE}/file_uploads/${uploadId}/complete`,
      {
        method: "POST",
        headers: {
          ...notionHeaders,
          "Content-Type": "application/json",
        },
      }
    );

    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      return jsonResponse(
        { error: data.message || `Notion complete failed (${upstream.status})` },
        upstream.status,
        corsHeaders
      );
    }

    return jsonResponse(
      { id: data.id, status: data.status },
      200,
      corsHeaders
    );
  }

  // 4. Attach uploaded file_upload IDs as image/audio/video blocks on target Notion page
  if (action === "attach") {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders);
    }

    const targetPageId = String(body.targetPageId || "");
    if (!UUID_REGEX.test(targetPageId)) {
      return jsonResponse({ error: "Invalid targetPageId" }, 400, corsHeaders);
    }

    const files = Array.isArray(body.files) ? body.files : [];
    const blocks = files.map(buildNotionBlock).filter(Boolean);
    if (blocks.length === 0) {
      return jsonResponse({ error: "No valid files to attach" }, 400, corsHeaders);
    }

    // Batch in groups of 50 (Notion allows up to 100 children per PATCH)
    for (let i = 0; i < blocks.length; i += 50) {
      const batch = blocks.slice(i, i + 50);
      const upstream = await fetch(
        `${NOTION_API_BASE}/blocks/${targetPageId}/children`,
        {
          method: "PATCH",
          headers: {
            ...notionHeaders,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ children: batch }),
        }
      );

      if (!upstream.ok) {
        const errData = await upstream.json().catch(() => ({}));
        return jsonResponse(
          {
            error:
              errData.message || `Notion attach failed (${upstream.status})`,
          },
          upstream.status,
          corsHeaders
        );
      }
    }

    return jsonResponse(
      { ok: true, attachedCount: blocks.length },
      200,
      corsHeaders
    );
  }

  return jsonResponse({ error: "Unknown upload action" }, 404, corsHeaders);
}

function buildStableCacheRequest(targetUrl) {
  // Strip ephemeral X-Amz-Signature / X-Amz-Date so rotated Notion links still hit edge cache
  const stableUrl = `https://notion-media-cache.internal${targetUrl.pathname}?host=${encodeURIComponent(targetUrl.hostname)}`;
  return new Request(stableUrl, { method: "GET" });
}

export default {
  async fetch(request, env, ctx) {
    const corsHeaders = getCorsHeaders(request);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const reqUrl = new URL(request.url);

    if (!isAllowedOrigin(request, reqUrl)) {
      return new Response("Forbidden origin", {
        status: 403,
        headers: corsHeaders,
      });
    }

    // Direct Notion File Upload endpoints (/upload/create, /upload/send, /upload/complete, /upload/attach)
    if (reqUrl.pathname.startsWith("/upload/")) {
      try {
        return await handleUploadRoute(request, env, reqUrl, corsHeaders);
      } catch (err) {
        return jsonResponse(
          { error: err?.message || "Upload proxy error" },
          502,
          corsHeaders
        );
      }
    }

    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: corsHeaders,
      });
    }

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
