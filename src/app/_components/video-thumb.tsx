"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { videoPreviewUrl } from "refr/lib/thumbs";
import {
  hasFailedVideoPreview,
  markFailedVideoPreview,
  VIDEO_PREVIEW_HOVER_DELAY_MS,
} from "refr/lib/video-preview";

/**
 * Overlays a muted, looping short preview clip over a video tile's static
 * thumbnail while the user hovers over the tile with a mouse/pen. Unmounts on
 * pointer leave or when the viewer / another tab is active.
 */
export function VideoThumbPreview({
  id,
  paused,
}: {
  id: string;
  paused: boolean;
}) {
  const sentinelRef = useRef<HTMLSpanElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [hovered, setHovered] = useState(false);
  const [ready, setReady] = useState(false);
  const [docHidden, setDocHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false));

  useEffect(() => {
    const onVis = () => setDocHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  useEffect(() => {
    const tile = sentinelRef.current?.closest<HTMLElement>(".tile");
    if (!tile || paused || docHidden || hasFailedVideoPreview(id)) {
      setHovered(false);
      setReady(false);
      return;
    }

    let dwellTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelDwell = () => {
      if (dwellTimer !== null) {
        clearTimeout(dwellTimer);
        dwellTimer = null;
      }
    };

    const scheduleStart = () => {
      if (hasFailedVideoPreview(id) || dwellTimer !== null) return;
      dwellTimer = setTimeout(() => {
        dwellTimer = null;
        setHovered(true);
      }, VIDEO_PREVIEW_HOVER_DELAY_MS);
    };

    const stop = () => {
      cancelDwell();
      setHovered(false);
      setReady(false);
    };

    const onEnter = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      scheduleStart();
    };
    const onLeave = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      stop();
    };

    // If the cursor is already resting on this tile (e.g. after closing the viewer),
    // start the preview without requiring the user to leave and re-enter.
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.("(hover: hover)").matches &&
      tile.matches(":hover")
    ) {
      scheduleStart();
    }

    tile.addEventListener("pointerenter", onEnter);
    tile.addEventListener("pointerleave", onLeave);
    tile.addEventListener("pointercancel", stop);
    return () => {
      cancelDwell();
      tile.removeEventListener("pointerenter", onEnter);
      tile.removeEventListener("pointerleave", onLeave);
      tile.removeEventListener("pointercancel", stop);
      setHovered(false);
      setReady(false);
    };
  }, [id, paused, docHidden]);

  const active = hovered && !paused && !docHidden;

  const tryPlay = useCallback(() => {
    const v = videoRef.current;
    if (!v || !active) return;
    v.muted = true;
    v.defaultMuted = true;
    void v.play().then(() => setReady(true)).catch(() => undefined);
  }, [active]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = true;
    v.defaultMuted = true;
    if (active) {
      void v.play().then(() => setReady(true)).catch(() => undefined);
    } else {
      v.pause();
    }
  }, [active]);

  const handlePlaying = useCallback(() => {
    setReady(true);
  }, []);

  const handleError = useCallback(() => {
    markFailedVideoPreview(id);
    setHovered(false);
    setReady(false);
  }, [id]);

  return (
    <>
      <span ref={sentinelRef} className="video-thumb-sentinel" aria-hidden="true" />
      {active && (
        <video
          ref={videoRef}
          src={videoPreviewUrl(id)}
          className={ready ? "video-thumb-ready" : undefined}
          muted
          autoPlay
          loop
          playsInline
          disablePictureInPicture
          disableRemotePlayback
          preload="auto"
          aria-hidden="true"
          tabIndex={-1}
          onLoadedData={tryPlay}
          onCanPlay={tryPlay}
          onPlaying={handlePlaying}
          onError={handleError}
        />
      )}
    </>
  );
}
