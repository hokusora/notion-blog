import { useState } from "react";
import { toProxiedMediaUrl } from "../utils/mediaProxy";

/**
 * Renders Notion S3 images via Cloudflare Worker proxy (when configured)
 * with a clean visible fallback & Retry button on network failure instead
 * of silently leaving an empty blank gap.
 */
export default function MediaImage({
  src,
  alt = "Post media",
  className = "",
  loading = "lazy",
  decoding = "async",
  fetchPriority,
  onClick,
  onLoad,
  fallbackClassName = "",
  ...rest
}) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);

  const baseSrc = toProxiedMediaUrl(src);
  const effectiveSrc =
    attempt > 0 && baseSrc
      ? `${baseSrc}${baseSrc.includes("?") ? "&" : "?"}_r=${attempt}`
      : baseSrc;

  if (!src) return null;

  if (failed) {
    return (
      <div
        className={`flex flex-col items-center justify-center gap-2 p-6 rounded-2xl border border-current/25 bg-current/5 text-center text-xs ${fallbackClassName}`}
      >
        <span className="opacity-80">Failed to load image (network timeout)</span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
          className="px-3 py-1 rounded-full border border-current text-inherit hover:bg-current/10 transition-colors cursor-pointer font-semibold"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <img
      src={effectiveSrc}
      alt={alt}
      loading={loading}
      decoding={decoding}
      fetchPriority={fetchPriority}
      onClick={onClick}
      onLoad={onLoad}
      onError={() => setFailed(true)}
      className={className}
      {...rest}
    />
  );
}
