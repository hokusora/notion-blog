// Vercel-safe, zero-HEAD exact media size prober.
// Why NOT HEAD? Notion AWS S3 presigned URLs are signed strictly for GET,
// so HEAD returns 403 SignatureDoesNotMatch and wastes a round-trip per file.
// Instead, we use GET with `Range: bytes=0-0`, read Content-Range total bytes,
// immediately cancel the response stream (downloading ~1 byte), cap concurrency,
// and cache permanently by stable object path (origin + pathname).

const sizeCache = new Map();
const MAX_URLS_PER_BATCH = 10;
const CONCURRENCY = 3;
const REQUEST_TIMEOUT_MS = 4000;

function getStableKey(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(rawUrl || "").split("?")[0];
  }
}

function isSafeHttpUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function probeExactSize(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    return { bytes: 0, source: "unavailable" };
  }
  const cleanUrl = rawUrl.trim();
  if (!isSafeHttpUrl(cleanUrl)) {
    return { bytes: 0, source: "unavailable" };
  }

  const key = getStableKey(cleanUrl);
  const cached = sizeCache.get(key);
  if (cached && cached.bytes > 0) {
    return { bytes: cached.bytes, source: "exact" };
  }

  let response;
  try {
    response = await fetch(cleanUrl, {
      method: "GET",
      headers: {
        Range: "bytes=0-0",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    let bytes = 0;

    if (response.status === 206 || response.ok) {
      const contentRange = response.headers.get("content-range");
      if (contentRange) {
        // Expected format: "bytes 0-0/1234567"
        const match = contentRange.match(/\/(\d+)\s*$/);
        if (match && match[1]) {
          bytes = parseInt(match[1], 10);
        }
      }

      if (bytes <= 0 && response.status === 200) {
        const contentLength = response.headers.get("content-length");
        if (contentLength) {
          const parsedLen = parseInt(contentLength, 10);
          if (!Number.isNaN(parsedLen) && parsedLen > 0) {
            bytes = parsedLen;
          }
        }
      }
    }

    if (bytes > 0) {
      sizeCache.set(key, { bytes, timestamp: Date.now() });
      return { bytes, source: "exact" };
    }

    return { bytes: 0, source: "unavailable" };
  } catch {
    return { bytes: 0, source: "unavailable" };
  } finally {
    // Always abort/cancel the body immediately so a server ignoring Range never streams full files
    try {
      await response?.body?.cancel?.();
    } catch {
      // Ignore cancel errors
    }
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current], current);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => runWorker()
  );
  await Promise.all(workers);
  return results;
}

function sendJson(res, statusCode, data) {
  if (typeof res.status === "function" && typeof res.json === "function") {
    return res.status(statusCode).json(data);
  }
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  return res.end(JSON.stringify(data));
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "private, max-age=300");

  if (req.method === "OPTIONS") {
    if (typeof res.status === "function") {
      return res.status(200).end();
    }
    res.statusCode = 200;
    return res.end();
  }

  try {
    let urls = [];
    if (req.method === "POST") {
      const body = req.body || {};
      urls = Array.isArray(body.urls) ? body.urls : (body.url ? [body.url] : []);
    } else {
      const queryUrl = req.query?.url;
      if (queryUrl) {
        urls = Array.isArray(queryUrl) ? queryUrl : [queryUrl];
      }
    }

    // Deduplicate by stable S3 object path and cap batch size for Vercel timeouts
    const seenKeys = new Set();
    const batch = [];
    for (const rawUrl of urls) {
      if (typeof rawUrl !== "string") continue;
      const trimmed = rawUrl.trim();
      if (!trimmed) continue;
      const key = getStableKey(trimmed);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      batch.push(trimmed);
      if (batch.length >= MAX_URLS_PER_BATCH) break;
    }

    const sizes = {};
    const details = {};

    await mapWithConcurrency(batch, CONCURRENCY, async (url) => {
      const result = await probeExactSize(url);
      sizes[url] = result.bytes;
      details[getStableKey(url)] = result;
    });

    return sendJson(res, 200, {
      sizes,
      details,
      timestamp: Date.now(),
    });
  } catch (error) {
    console.error("API /api/media-sizes error:", error);
    return sendJson(res, 500, { error: "Failed to measure media sizes" });
  }
}
