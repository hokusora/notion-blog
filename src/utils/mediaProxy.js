// Routes Notion AWS S3 signed URLs through a Cloudflare Worker proxy (when configured)
// so browsers in Vietnam connect to nearby HN/HCMC/SG/HK edge nodes instead of timing out
// against `prod-files-secure.s3.us-west-2.amazonaws.com` (Oregon, USA).
//
// Set `VITE_MEDIA_PROXY_URL` in Vercel env vars (e.g. https://media.hokusol.asia or
// https://hokusol-media-proxy.<subdomain>.workers.dev). If unset, returns the original URL.

const NOTION_S3_HOST_REGEX =
  /^(?:prod-files-secure\.s3(?:\.[a-z0-9-]+)?\.amazonaws\.com|s3(?:\.[a-z0-9-]+|-us-west-2)\.amazonaws\.com)$/i;

function getProxyBase() {
  const raw =
    typeof import.meta !== "undefined" && import.meta.env
      ? import.meta.env.VITE_MEDIA_PROXY_URL
      : "";
  return typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
}

export function isNotionS3Url(url) {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && NOTION_S3_HOST_REGEX.test(parsed.hostname);
  } catch {
    return false;
  }
}

export function unwrapProxiedUrl(url) {
  if (!url || typeof url !== "string") return url;
  const proxyBase = getProxyBase();
  if (!proxyBase || !url.startsWith(proxyBase)) return url;
  try {
    const inner = new URL(url).searchParams.get("url");
    return inner || url;
  } catch {
    return url;
  }
}

export function toProxiedMediaUrl(url) {
  if (!url || typeof url !== "string") return url;
  const proxyBase = getProxyBase();
  if (!proxyBase) return url;
  const clean = url.trim();
  if (clean.startsWith(proxyBase)) return clean;
  if (!isNotionS3Url(clean)) return clean;
  return `${proxyBase}/?url=${encodeURIComponent(clean)}`;
}
