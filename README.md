# Hoku Sol — Notion-Powered Blog

A personal multilingual blog powered by React, Vite, Express/Vercel Serverless API routes, and Notion as the headless CMS (with fullscreen lightbox gallery, exact content media payload calculator, and persistent audio playlist).

---

## Media Slowdown Postmortem & Performance Fix (`fix/media-performance`)

### What Happened
After adding the **Image Lightbox Gallery**, **Audio Playlist**, and **Media Size Calculator** (commit `424ce66` deployed on `hokusol.asia`), media files from Notion AWS S3 loaded ~20× slower on all devices (Chrome on S23 Ultra and Zenbook UX5406SA), even on smaller ~50 MB pages.

### Root Causes
1. **`HEAD` → `403` → `Range GET` storm in `/api/media-sizes`:** The original endpoint sent up to 50 parallel `HEAD` requests per batch to Notion AWS S3 presigned URLs. Notion signs those URLs strictly for `GET`, so `HEAD` returned `403 SignatureDoesNotMatch` and triggered 50 fallback `Range GET` requests (100 S3 hits per call), saturating S3 and triggering throttling.
2. **Double-mounted sidebar widgets:** `ArticleDetail.jsx` rendered both desktop (`hidden lg:block`) and mobile (`lg:hidden`) copies of `TableOfContents` and `AudioPlaylistCard` in the DOM simultaneously—doubling hooks, API calls, and scroll/observer listeners.
3. **Eager media preloading (`preload="metadata"`):** Inline `<audio>` and `<video>` tags immediately opened streaming HTTP connections to S3 before the user clicked play, starving images on the same S3 origin.
4. **Full-size gallery thumbnails:** `ImageLightboxModal.jsx` attached full multi-MB S3 URLs to every sidebar thumbnail at once and destroyed/recreated DOM nodes via React `key` props on navigation.
5. **100% browser cache miss on reload:** `/api/post` returned `Cache-Control: no-store` and `api/_notion.js` regenerated fresh `X-Amz-Signature` URLs on every refresh while also running redundant `notion-to-md` conversions (`getPageMarkdown`).
6. **Main-thread & audio re-render overhead:** `mediaSizeCalculator.js` ran nested `O(N × R)` `new URL()` loops on every resource load, and `AudioPlaylistContext` re-rendered all consumers ~4×/second on `timeupdate` while keying saved track names by expiring signed S3 URLs.

### Solutions Implemented
- **Exact, Vercel-safe `/api/media-sizes` (`api/media-sizes.js` + `src/utils/mediaSizeCalculator.js`):**
  - Eliminated `HEAD` requests completely. Uses `GET` with `Range: bytes=0-0`, reads `Content-Range`, and **immediately cancels the body stream** (~1 byte per uncached file).
  - Deferred until after page load settles (`load` + `requestIdleCallback`), sent in small sequential batches (6 URLs client-side, concurrency 3 server-side) so Vercel Serverless never times out and S3 is never throttled.
  - Permanently cached by **stable S3 path** (`origin + pathname`, ignoring ephemeral `X-Amz-Signature`) in both server memory and client `localStorage` (`notion_media_exact_sizes_v1`). Falls back to `~` estimates only if a remote host truly blocks range requests.
- **Single-mount responsive sidebar (`src/hooks/useIsDesktop.js` + `src/pages/ArticleDetail.jsx`):** Renders only one `TableOfContents` and one `AudioPlaylistCard` matching the active viewport (`min-width: 1024px`).
- **Lazy-windowed lightbox gallery (`src/components/ImageLightboxModal.jsx`):** Uses `IntersectionObserver` (`rootMargin: 200px`) inside the thumbnail drawer so thumbnails only fetch when scrolled near view, keeps the main `<img>` node mounted without destructive `key` remounts, and gently preloads only adjacent slides after `onLoad`.
- **Lean, resilient audio playlist (`src/context/AudioPlaylistContext.jsx` + `src/components/AudioPlaylistCard.jsx`):**
  - Strict `preload="none"` on all `<audio>` and `<video>` elements.
  - Split fast-ticking `{ currentTime, duration }` into `AudioProgressContext` so only the progress bar re-renders during playback.
  - Keyed `customTitles` and queue deduplication by stable S3 path (not expiring signatures), preserving custom track names permanently across 1-hour URL rotations and showing a clear notice if a saved link expires.
- **Faster `/api/post` & browser caching (`api/post.js`, `api/_notion.js`, `src/services/notion.js`):**
  - Skipped redundant `getPageMarkdown()` whenever structured Notion `blocks` exist (halves JSON size and cuts extra Notion API calls).
  - Enabled short `private, max-age=600` browser caching (15 min server TTL prod / 5 min dev; well under Notion's 60 min S3 expiry). Append `?refresh=true` anytime to force fresh Notion data.
- **Image decoding hints & dev parity:** Added `decoding="async"` to inline/hero images (`fetchPriority="high"` on hero cover) and added `/api/media-sizes` + `/api/verify-passcode` routes to `vite.config.js`.

### Results
| Metric | Before | After |
|---|---|---|
| Extra S3 requests on article open | 100–400 (`HEAD`→`403`→`Range GET` × 2) | **0** during initial load |
| Audio/video eager streaming | Saturated S3 connection pool | **None** (`preload="none"`) |
| Sidebar widget mounts per page | 2× (Desktop + Mobile) | **1×** |
| Gallery open burst downloads | All full-size drawer thumbnails | Visible window + 1 adjacent |
| Browser reload media cache | 0% hit (new signature every reload) | Reused for 10 min (`private, max-age=600`) |
| Saved audio track names (>1 hr) | Lost when S3 signature rotated | **Permanent** (keyed by stable path) |

### Rules to Avoid Repeating This
1. **Never send `HEAD` to Notion AWS S3 presigned URLs** — they are signed strictly for `GET` and will fail with `403`.
2. **Never fire unbounded parallel probes to S3 on initial page load** — always defer until idle, cap concurrency (≤ 3), chunk batches for Vercel's 10s limit, and cancel response bodies when reading headers.
3. **Never key `localStorage` or caches by full presigned URLs** — always strip query strings (`origin + pathname`) so caches and custom names survive `X-Amz-Signature` rotation.
4. **Always use `preload="none"` on `<audio>`/`<video>`** in media-heavy pages so hidden streams never starve image downloads.
5. **Never hide duplicate stateful React trees with CSS (`hidden lg:block` + `lg:hidden`)** — conditionally render one instance using `matchMedia`.
6. **Don't set `Cache-Control: no-store` on endpoints returning signed media URLs** unless explicitly forcing a `?refresh=true` bypass.
7. **Always verify fixes are actually committed & pushed** — unpushed local hotfixes won't fix production on Vercel (`hokusol.asia`).
