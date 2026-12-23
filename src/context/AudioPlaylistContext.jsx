import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { AudioPlaylistContext, AudioProgressContext } from "./audioPlaylistContextDef";
import { toProxiedMediaUrl, unwrapProxiedUrl } from "../utils/mediaProxy";

const STORAGE_KEY_QUEUE = "notion_audio_queue";
const STORAGE_KEY_TITLES = "notion_audio_custom_titles";
const STORAGE_KEY_LOOP = "notion_audio_is_looping";

// Strip ephemeral AWS S3 query signatures (and proxy wrapper) so custom titles & queue dedup survive URL rotation
function getStableAudioKey(url) {
  if (!url || typeof url !== "string") return "";
  const raw = unwrapProxiedUrl(url);
  try {
    const parsed = new URL(raw, "https://dummy.base");
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return raw.split("?")[0];
  }
}

export function AudioPlaylistProvider({ children }) {
  // Custom track names saved permanently in localStorage (migrates legacy full-URL keys cleanly)
  const [customTitles, setCustomTitles] = useState(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_TITLES);
      const parsed = saved ? JSON.parse(saved) : {};
      const normalized = {};
      for (const [rawKey, title] of Object.entries(parsed)) {
        if (typeof title === "string" && title.trim()) {
          normalized[getStableAudioKey(rawKey)] = title.trim();
        }
      }
      return normalized;
    } catch {
      return {};
    }
  });

  // Playlist queue items: [ { id, key, url, title } ]
  const [queue, setQueue] = useState(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_QUEUE);
      const parsed = saved ? JSON.parse(saved) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item) => item?.url)
        .map((item) => ({
          ...item,
          key: item.key || getStableAudioKey(item.url),
        }));
    } catch {
      return [];
    }
  });

  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [audioError, setAudioError] = useState("");
  const [isLoopingCurrent, setIsLoopingCurrent] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_KEY_LOOP) === "true";
    } catch {
      return false;
    }
  });

  // Separate fast-ticking progress state so article body & buttons don't re-render 4x/sec
  const [progress, setProgress] = useState({ currentTime: 0, duration: 0 });

  // Hidden persistent HTML5 Audio element
  const audioRef = useRef(null);
  const isLoopingRef = useRef(isLoopingCurrent);

  useEffect(() => {
    isLoopingRef.current = isLoopingCurrent;
  }, [isLoopingCurrent]);

  // Sync queue to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_QUEUE, JSON.stringify(queue));
    } catch {
      // Storage unavailable or quota exceeded
    }
  }, [queue]);

  // Sync custom titles to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_TITLES, JSON.stringify(customTitles));
    } catch {
      // Storage unavailable or quota exceeded
    }
  }, [customTitles]);

  // Sync loop preference
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_LOOP, String(isLoopingCurrent));
    } catch {
      // Storage unavailable
    }
  }, [isLoopingCurrent]);

  // Resolve title using stable S3 path key so renames survive 1-hour URL expiry
  const getTrackTitle = useCallback(
    (url, defaultTitle = "Audio Track") => {
      if (!url) return defaultTitle;
      const stableKey = getStableAudioKey(url);
      if (customTitles[stableKey] && customTitles[stableKey].trim().length > 0) {
        return customTitles[stableKey].trim();
      }
      return defaultTitle;
    },
    [customTitles]
  );

  const currentTrack = queue[currentIndex] || null;

  // Initialize persistent HTML5 Audio element ONCE (listeners never thrash on loop toggle)
  useEffect(() => {
    if (!audioRef.current) {
      audioRef.current = new Audio();
      audioRef.current.preload = "none";
    }
    const audio = audioRef.current;

    const handleTimeUpdate = () => {
      setProgress((prev) => ({
        currentTime: audio.currentTime || 0,
        duration: prev.duration || audio.duration || 0,
      }));
    };

    const handleLoadedMetadata = () => {
      setProgress((prev) => ({
        currentTime: prev.currentTime,
        duration: audio.duration || 0,
      }));
    };

    const handleEnded = () => {
      if (isLoopingRef.current) {
        audio.currentTime = 0;
        audio.play().catch((err) => {
          if (err?.name !== "AbortError") setIsPlaying(false);
        });
      } else {
        setQueue((prevQueue) => {
          if (prevQueue.length === 0) {
            setIsPlaying(false);
            return prevQueue;
          }
          setCurrentIndex((prevIdx) => {
            if (prevIdx < prevQueue.length - 1) {
              return prevIdx + 1;
            }
            setIsPlaying(false);
            return 0;
          });
          return prevQueue;
        });
      }
    };

    const handleError = () => {
      setIsPlaying(false);
      setAudioError("Track link expired or unreachable — reopen the post and click + to refresh.");
    };

    audio.addEventListener("timeupdate", handleTimeUpdate);
    audio.addEventListener("loadedmetadata", handleLoadedMetadata);
    audio.addEventListener("ended", handleEnded);
    audio.addEventListener("error", handleError);

    return () => {
      audio.removeEventListener("timeupdate", handleTimeUpdate);
      audio.removeEventListener("loadedmetadata", handleLoadedMetadata);
      audio.removeEventListener("ended", handleEnded);
      audio.removeEventListener("error", handleError);
    };
  }, []);

  // Single authoritative effect for swapping src and playing/pausing (eliminates playTrack race)
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    if (!currentTrack?.url) {
      audio.pause();
      audio.removeAttribute("src");
      return;
    }

    if (isPlaying) {
      const playbackUrl = toProxiedMediaUrl(currentTrack.url);
      if (audio.src !== playbackUrl) {
        audio.src = playbackUrl;
        audio.currentTime = 0;
      }
      audio.play().catch((err) => {
        if (err?.name === "AbortError") return;
        setIsPlaying(false);
        setAudioError("Unable to play track — link may have expired (re-add from post).");
      });
    } else {
      audio.pause();
      audio.preload = "none";
    }
  }, [currentTrack, isPlaying]);

  // Rename a track persistently using stable path key
  const renameTrack = useCallback((url, newTitle) => {
    if (!url || !newTitle) return;
    const cleanTitle = newTitle.trim();
    if (!cleanTitle) return;
    const stableKey = getStableAudioKey(url);

    setCustomTitles((prev) => ({
      ...prev,
      [stableKey]: cleanTitle,
    }));

    setQueue((prev) =>
      prev.map((item) =>
        (item.key || getStableAudioKey(item.url)) === stableKey
          ? { ...item, title: cleanTitle }
          : item
      )
    );
  }, []);

  // Add track to queue (or refresh its signed S3 URL if the same file is re-added!)
  const addToQueue = useCallback(
    (track) => {
      if (!track || !track.url) return;
      const stableKey = getStableAudioKey(track.url);
      const resolvedTitle = getTrackTitle(track.url, track.title || "Audio Track");

      setQueue((prev) => {
        const existingIdx = prev.findIndex(
          (item) => (item.key || getStableAudioKey(item.url)) === stableKey
        );
        if (existingIdx !== -1) {
          // Refresh the expiring signed S3 URL in place without duplicating the song
          const updated = [...prev];
          updated[existingIdx] = {
            ...updated[existingIdx],
            url: track.url,
            title: resolvedTitle,
            key: stableKey,
          };
          return updated;
        }
        return [
          ...prev,
          {
            id: `track-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            key: stableKey,
            url: track.url,
            title: resolvedTitle,
          },
        ];
      });

      setAudioError("");
      return true;
    },
    [getTrackTitle]
  );

  // Remove track from queue
  const removeFromQueue = useCallback(
    (index) => {
      setQueue((prev) => {
        const next = prev.filter((_, idx) => idx !== index);
        if (index === currentIndex) {
          if (next.length === 0) {
            setIsPlaying(false);
            setProgress({ currentTime: 0, duration: 0 });
            setAudioError("");
          } else if (index >= next.length) {
            setCurrentIndex(next.length - 1);
          }
        } else if (index < currentIndex) {
          setCurrentIndex((c) => Math.max(0, c - 1));
        }
        return next;
      });
    },
    [currentIndex]
  );

  // Reorder queue via drag-and-drop
  const reorderQueue = useCallback(
    (fromIndex, toIndex) => {
      if (fromIndex === toIndex) return;
      setQueue((prev) => {
        const result = Array.from(prev);
        const [removed] = result.splice(fromIndex, 1);
        result.splice(toIndex, 0, removed);

        if (currentIndex === fromIndex) {
          setCurrentIndex(toIndex);
        } else if (fromIndex < currentIndex && toIndex >= currentIndex) {
          setCurrentIndex((c) => c - 1);
        } else if (fromIndex > currentIndex && toIndex <= currentIndex) {
          setCurrentIndex((c) => c + 1);
        }

        return result;
      });
    },
    [currentIndex]
  );

  // Play specific track by index (src swap happens cleanly inside the effect)
  const playTrack = useCallback((index) => {
    setAudioError("");
    setProgress({ currentTime: 0, duration: 0 });
    setCurrentIndex(index);
    setIsPlaying(true);
  }, []);

  // Toggle play/pause
  const togglePlay = useCallback(() => {
    if (queue.length === 0) return;
    setAudioError("");
    setIsPlaying((prev) => !prev);
  }, [queue.length]);

  // Next track
  const nextTrack = useCallback(() => {
    if (queue.length <= 1) return;
    setAudioError("");
    setProgress({ currentTime: 0, duration: 0 });
    setCurrentIndex((prev) => (prev < queue.length - 1 ? prev + 1 : 0));
    setIsPlaying(true);
  }, [queue.length]);

  // Previous track
  const prevTrack = useCallback(() => {
    if (queue.length <= 1) return;
    setAudioError("");
    setProgress({ currentTime: 0, duration: 0 });
    setCurrentIndex((prev) => (prev > 0 ? prev - 1 : queue.length - 1));
    setIsPlaying(true);
  }, [queue.length]);

  // Toggle infinite single track loop
  const toggleLoop = useCallback(() => {
    setIsLoopingCurrent((prev) => !prev);
  }, []);

  // Seek playback position
  const seekTo = useCallback((seconds) => {
    if (audioRef.current && !Number.isNaN(seconds)) {
      audioRef.current.currentTime = seconds;
      setProgress((prev) => ({ ...prev, currentTime: seconds }));
    }
  }, []);

  // Clear queue
  const clearQueue = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute("src");
    }
    setQueue([]);
    setCurrentIndex(0);
    setIsPlaying(false);
    setAudioError("");
    setProgress({ currentTime: 0, duration: 0 });
  }, []);

  const contextValue = useMemo(
    () => ({
      queue,
      currentIndex,
      currentTrack,
      isPlaying,
      isLoopingCurrent,
      audioError,
      customTitles,
      getTrackTitle,
      addToQueue,
      removeFromQueue,
      reorderQueue,
      playTrack,
      togglePlay,
      nextTrack,
      prevTrack,
      toggleLoop,
      seekTo,
      renameTrack,
      clearQueue,
    }),
    [
      queue,
      currentIndex,
      currentTrack,
      isPlaying,
      isLoopingCurrent,
      audioError,
      customTitles,
      getTrackTitle,
      addToQueue,
      removeFromQueue,
      reorderQueue,
      playTrack,
      togglePlay,
      nextTrack,
      prevTrack,
      toggleLoop,
      seekTo,
      renameTrack,
      clearQueue,
    ]
  );

  return (
    <AudioPlaylistContext.Provider value={contextValue}>
      <AudioProgressContext.Provider value={progress}>
        {children}
      </AudioProgressContext.Provider>
    </AudioPlaylistContext.Provider>
  );
}
