import { useState, useEffect, useMemo } from "react";

// Fallback only when a remote host completely blocks Range GET requests
export const ESTIMATED_BYTES = {
  image: 750 * 1024,        // ~750 KB
  video: 8.5 * 1024 * 1024, // ~8.5 MB
  audio: 3.2 * 1024 * 1024, // ~3.2 MB
};

const STORAGE_KEY = "notion_media_exact_sizes_v1";
const CLIENT_BATCH_SIZE = 6; // Small chunks keep Vercel serverless calls fast (<2s)
const INITIAL_DELAY_MS = 800; // Let visible images start transferring first

// In-memory cache keyed by stable S3 path (origin + pathname, ignoring ephemeral X-Amz-Signature)
const exactSizeCache = new Map();
let cacheHydrated = false;

export function getStableMediaKey(url) {
  if (!url || typeof url !== "string") return "";
  try {
    const parsed = new URL(url, "https://dummy.base");
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split("?")[0];
  }
}

function hydrateCache() {
  if (cacheHydrated) return;
  cacheHydrated = true;
  if (typeof window === "undefined") return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      for (const [key, val] of Object.entries(parsed)) {
        const bytes = Number(val);
        if (key && bytes > 0 && Number.isFinite(bytes)) {
          exactSizeCache.set(key, bytes);
        }
      }
    }
  } catch {
    // Ignore storage read errors
  }
}

function persistCache() {
  if (typeof window === "undefined") return;
  try {
    const obj = {};
    // Cap persisted entries at 2000 most recent paths to avoid blowing localStorage quota
    const entries = Array.from(exactSizeCache.entries());
    const slice = entries.length > 2000 ? entries.slice(entries.length - 2000) : entries;
    for (const [k, v] of slice) {
      obj[k] = v;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore quota errors
  }
}

/**
 * O(1)-indexed check against Resource Timing API for any same-origin or
 * Timing-Allow-Origin resource already loaded by the browser.
 */
function readResourceTimingMap(targetKeySet) {
  const found = new Map();
  if (typeof window === "undefined" || !window.performance?.getEntriesByType) {
    return found;
  }
  try {
    const entries = window.performance.getEntriesByType("resource");
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const key = getStableMediaKey(entry.name);
      if (!targetKeySet.has(key)) continue;
      const bytes = entry.encodedBodySize || entry.transferSize || entry.decodedBodySize || 0;
      if (bytes > 0) {
        found.set(key, bytes);
      }
    }
  } catch {
    // Ignore restricted environments
  }
  return found;
}

function waitForPageIdle(delayMs, signal) {
  return new Promise((resolve) => {
    let settled = false;
    let timerId = null;
    let idleId = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const scheduleAfterLoad = () => {
      if (signal.aborted) return finish();
      timerId = setTimeout(() => {
        if (signal.aborted) return finish();
        if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
          idleId = window.requestIdleCallback(finish, { timeout: 2500 });
        } else {
          finish();
        }
      }, delayMs);
    };

    const onAbort = () => {
      if (timerId) clearTimeout(timerId);
      if (idleId && typeof window?.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("load", scheduleAfterLoad);
      }
      finish();
    };

    signal.addEventListener("abort", onAbort, { once: true });

    if (typeof document !== "undefined" && document.readyState === "complete") {
      scheduleAfterLoad();
    } else if (typeof window !== "undefined") {
      window.addEventListener("load", scheduleAfterLoad, { once: true });
    } else {
      finish();
    }
  });
}

/**
 * Deferred, throttled, Vercel-safe EXACT media size calculator:
 * 1. Immediately returns cached exact sizes from localStorage (0 requests).
 * 2. Checks Resource Timing API once (O(1) Map lookup, zero repeated URL loops).
 * 3. After page media finishes loading (idle), sends sequential mini-batches (6 URLs)
 *    to `/api/media-sizes` (which uses GET Range: bytes=0-0, NEVER HEAD).
 * 4. Persists measured exact byte sizes permanently by stable S3 path.
 */
export function useMediaSizes(mediaItems = []) {
  // Stable signature prevents re-running effects on parent re-renders with identical items
  const mediaSignature = useMemo(
    () => mediaItems.map((m) => `${m.type}:${getStableMediaKey(m.url)}`).join("|"),
    [mediaItems]
  );

  const [state, setState] = useState({
    sizes: {},
    exactMap: {},
    measuredCount: 0,
    totalCount: 0,
    isMeasuring: false,
    hasEstimates: false,
  });

  useEffect(() => {
    hydrateCache();

    const controller = new AbortController();
    let cancelled = false;

    const uniqueByKey = new Map();
    for (const item of mediaItems || []) {
      if (!item?.url) continue;
      const key = getStableMediaKey(item.url);
      if (key && !uniqueByKey.has(key)) {
        uniqueByKey.set(key, item);
      }
    }

    const targetKeys = new Set(uniqueByKey.keys());
    const timingHits = readResourceTimingMap(targetKeys);

    const sizes = {};
    const exactMap = {};
    const uncachedUrls = [];
    let measuredCount = 0;
    let newlyCached = false;

    for (const [key, item] of uniqueByKey.entries()) {
      const cachedBytes = exactSizeCache.get(key) || timingHits.get(key) || 0;
      if (cachedBytes > 0) {
        if (!exactSizeCache.has(key)) {
          exactSizeCache.set(key, cachedBytes);
          newlyCached = true;
        }
        sizes[item.url] = cachedBytes;
        exactMap[item.url] = true;
        measuredCount++;
      } else {
        sizes[item.url] = 0;
        exactMap[item.url] = false;
        uncachedUrls.push(item.url);
      }
    }

    if (newlyCached) persistCache();

    (async () => {
      // Yield to avoid synchronous setState inside useEffect (eslint react-hooks/set-state-in-effect)
      await Promise.resolve();
      if (cancelled || controller.signal.aborted) return;

      setState({
        sizes,
        exactMap,
        measuredCount,
        totalCount: uniqueByKey.size,
        isMeasuring: uncachedUrls.length > 0,
        hasEstimates: false,
      });

      if (uncachedUrls.length === 0) return;

      // Wait until initial visible page media settles so we NEVER steal S3 bandwidth
      await waitForPageIdle(INITIAL_DELAY_MS, controller.signal);
      if (cancelled || controller.signal.aborted) return;

      const currentSizes = { ...sizes };
      const currentExact = { ...exactMap };
      let currentMeasured = measuredCount;
      let anyEstimated = false;

      for (let i = 0; i < uncachedUrls.length; i += CLIENT_BATCH_SIZE) {
        if (cancelled || controller.signal.aborted) return;
        const batch = uncachedUrls.slice(i, i + CLIENT_BATCH_SIZE);

        try {
          const res = await fetch("/api/media-sizes", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ urls: batch }),
            signal: controller.signal,
          });

          if (res.ok) {
            const data = await res.json();
            const returned = data?.sizes || {};
            let cacheUpdated = false;

            for (const url of batch) {
              const bytes = Number(returned[url]) || 0;
              if (bytes > 0) {
                const key = getStableMediaKey(url);
                exactSizeCache.set(key, bytes);
                currentSizes[url] = bytes;
                currentExact[url] = true;
                currentMeasured++;
                cacheUpdated = true;
              } else {
                const item = uniqueByKey.get(getStableMediaKey(url));
                currentSizes[url] = ESTIMATED_BYTES[item?.type] || ESTIMATED_BYTES.image;
                currentExact[url] = false;
                anyEstimated = true;
              }
            }

            if (cacheUpdated) persistCache();
          } else {
            for (const url of batch) {
              const item = uniqueByKey.get(getStableMediaKey(url));
              currentSizes[url] = ESTIMATED_BYTES[item?.type] || ESTIMATED_BYTES.image;
              currentExact[url] = false;
              anyEstimated = true;
            }
          }
        } catch (err) {
          if (err?.name === "AbortError") return;
          for (const url of batch) {
            const item = uniqueByKey.get(getStableMediaKey(url));
            currentSizes[url] = ESTIMATED_BYTES[item?.type] || ESTIMATED_BYTES.image;
            currentExact[url] = false;
            anyEstimated = true;
          }
        }

        if (!cancelled) {
          setState({
            sizes: { ...currentSizes },
            exactMap: { ...currentExact },
            measuredCount: currentMeasured,
            totalCount: uniqueByKey.size,
            isMeasuring: i + CLIENT_BATCH_SIZE < uncachedUrls.length,
            hasEstimates: anyEstimated,
          });
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaSignature]);

  return state;
}
