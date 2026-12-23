# Implementation Plan: Restoring Native S3 Speed & Zero-Throttling Media Optimization

## Executive Summary
Following the recent implementation of the Image Gallery View Mode, Audio Playlist, and Media File Calculator, media files loaded up to 20x slower across all devices—even on smaller pages. 

Our in-depth investigation identified three critical bottlenecks causing this slowdown:
1. **AWS S3 Anti-Abuse Throttling via Server-Side Probes (`/api/media-sizes.js`)**: Notion's presigned S3 URLs are cryptographically signed strictly for HTTP `GET`. Probing them with HTTP `HEAD` causes `403 SignatureDoesNotMatch` rejections, triggering a cascade of parallel byte-range `GET` probes for every single media item on page load. AWS S3's anti-abuse and QoS systems flagged this sudden burst of concurrent connections from the client and server IP, imposing aggressive IP-level throttling (429/503 SlowDown).
2. **Double Table-of-Contents Execution**: `ArticleDetail.jsx` renders `<TableOfContents />` twice (once in the desktop sidebar and once in the mobile drawer), doubling all server probes and S3 calls simultaneously.
3. **HTTP Socket Exhaustion via Preloaded Media**: Inline `<audio>` and `<video>` blocks were configured with `preload="metadata"`, compelling the browser to open simultaneous streaming range requests for every media block immediately on page load. Because browsers limit concurrent connections to the same host domain (typically 6 sockets), high-resolution image downloads were queued behind background audio/video stream initializations.

Based on your selections:
- **Media Size Calculation**: Switched to **Zero-network client estimation and browser Resource Timing API** (no extra S3 requests, zero rate-limiting risk).
- **Audio & Video Preloading**: Switched to **deferred preloading (`preload="none"`)** until play or user interaction is initiated.

---

## Proposed Changes

### 1. Optimize Media Size Calculation (`src/components/TableOfContents.jsx` & Client-Side Measurement)
- **Eliminate Burst S3 Network Probing**: Deprecate the aggressive server-side S3 probing from `/api/media-sizes.js` that caused IP throttling.
- **Implement Zero-Network & Performance Timing Engine**:
  - Read `window.performance.getEntriesByType('resource')` to automatically inspect `encodedBodySize` and `transferSize` for media elements as the browser naturally downloads them during reading.
  - Pair this with smart, client-side zero-network estimation based on standard media characteristics (e.g., typical image compression density from Notion image blocks, standard audio bitrates per minute of playtime, and video resolution profiles).
  - Progressive updates: as images load smoothly in the viewport, update the TOC media breakdown in real time with actual measured bytes without generating a single supplementary HTTP request.
- **Shared State / Deduplication**: Extract or synchronize media size tracking so the mobile drawer and desktop sidebar share one reactive state, preventing duplicate calculations.

### 2. Defer Audio & Video Network Preloading (`src/components/NotionBlockRenderer.jsx` & `src/pages/ArticleDetail.jsx`)
- Change all inline `<audio>` elements to `preload="none"`. Audio buffers will only open network sockets when the user presses play on an individual player or streams from the playlist.
- Change all inline `<video>` elements to `preload="none"`. Video streams will only open when the user chooses to play the video.
- This immediately frees up all browser network sockets (typically 6 per origin) exclusively for images and article content, eliminating the 20x latency delay.

### 3. Image Gallery Lightbox Optimization (`src/components/ImageLightboxModal.jsx`)
- Ensure the drawer thumbnail images use native browser lazy decoding (`loading="lazy"`, `decoding="async"`) and only load when the lightbox modal is actively opened by the user.
- Prevent any hidden thumbnail requests from competing with active in-page image reading.

### 4. Preserve All Existing Features & Dreamy Theme Styling
- **Image Lightbox**: Full-screen modal, thumbnail drawer toggle, zoom, next/previous keyboard navigation, and download shortcuts remain 100% functional.
- **Audio Playlist**: Floating/docked card, Notion caption extraction, custom track rename stored in `localStorage`, drag/reorder queue, infinite single-track loop, and persistent playback across routes remain intact.
- **TOC Media Calculator**: The media size breakdown in the Table of Contents will display total file size, image count & size, audio count & size, and video count & size inside the styled TOC box without slowing down the site.

---

## Verification Plan

### Automated Build & Syntax Verification
- Run `compile_applet` to ensure TypeScript/JSX compilation passes with zero syntax or dependency errors.
- Run `lint_applet` to verify code quality and clean imports.

### Network & Performance Verification
1. **Network Request Count**: Open browser DevTools Network tab on an article with multiple images, audio, and video files. Confirm that zero redundant probe requests are sent to S3 on initial page load.
2. **Initial Load Speed**: Verify that images load immediately at full native S3 bandwidth without socket queuing or 403/429/503 responses.
3. **Inline Media Playback**: Verify clicking play on an inline audio or video block immediately starts streaming without lag.
4. **Audio Playlist Functionality**: Verify tracks can still be added via the round `+` button, reordered, renamed, looped, and played continuously across navigation.
5. **Table of Contents Stats**: Verify the TOC reflects the calculated and progressively measured media totals accurately in both desktop and mobile views.
