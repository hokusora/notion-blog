import { useState, useEffect } from "react";

const DESKTOP_MEDIA_QUERY = "(min-width: 1024px)";

/**
 * Matches Tailwind's `lg:` breakpoint so responsive widgets mount ONCE
 * instead of rendering duplicate hidden desktop + mobile trees in the DOM.
 */
export function useIsDesktop() {
  const [isDesktop, setIsDesktop] = useState(() => {
    if (typeof window === "undefined" || !window.matchMedia) return true;
    return window.matchMedia(DESKTOP_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia(DESKTOP_MEDIA_QUERY);
    const onChange = (e) => setIsDesktop(e.matches);

    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);

  return isDesktop;
}
