"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelPrewarmVideoPreview,
  enqueuePrewarmVideoPreview,
  getCachedVideoPreviewUrl,
  hasFailedVideoPreview,
  loadVideoPreviewUrl,
  markFailedVideoPreview,
  VIDEO_PREVIEW_HOVER_DELAY_MS,
  VIDEO_PREVIEW_PREWARM_DELAY_MS,
} from "refr/lib/video-preview";

type IntersectionCb = (visible: boolean) => void;
type SharedRootObserver = {
  observer: IntersectionObserver;
  callbacks: Map<Element, IntersectionCb>;
};

const rootObservers = new WeakMap<Element, SharedRootObserver>();
let viewportObserver: SharedRootObserver | null = null;

function getSharedObserver(root: Element | null): SharedRootObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  if (root) {
    let entry = rootObservers.get(root);
    if (!entry) {
      const callbacks = new Map<Element, IntersectionCb>();
      const observer = new IntersectionObserver(
        (records) => {
          for (const rec of records) callbacks.get(rec.target)?.(rec.isIntersecting);
        },
        { root, threshold: 0.05 },
      );
      entry = { observer, callbacks };
      rootObservers.set(root, entry);
    }
    return entry;
  }
  if (!viewportObserver) {
    const callbacks = new Map<Element, IntersectionCb>();
    const observer = new IntersectionObserver(
      (records) => {
        for (const rec of records) callbacks.get(rec.target)?.(rec.isIntersecting);
      },
      { threshold: 0.05 },
    );
    viewportObserver = { observer, callbacks };
  }
  return viewportObserver;
}

/**
 * Overlays a muted, looping short preview clip over a video/GIF tile's static
 * thumbnail while hovered with a mouse/pen. Gently pre-warms visible tiles into
 * a small in-memory Blob cache once scrolling settles so hovers play instantly.
 */
export function VideoThumbPreview({
  id,
  scrollRootRef,
  paused,
}: {
  id: string;
  scrollRootRef: React.RefObject<HTMLDivElement | null>;
  paused: boolean;
}) {
  const sentinelRef = useRef<HTMLSpanElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [docHidden, setDocHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false));

  useEffect(() => {
    const onVis = () => setDocHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Gentle background pre-warm for visible animated tiles on hover-capable devices.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || paused || docHidden || hasFailedVideoPreview(id) || getCachedVideoPreviewUrl(id)) return;
    if (typeof window === "undefined" || !window.matchMedia?.("(hover: hover)").matches) return;
    const shared = getSharedObserver(scrollRootRef.current);
    if (!shared) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancel = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      cancelPrewarmVideoPreview(id);
    };

    const onIntersect: IntersectionCb = (visible) => {
      if (!visible) {
        cancel();
        return;
      }
      if (timer !== null || getCachedVideoPreviewUrl(id) || hasFailedVideoPreview(id)) return;
      timer = setTimeout(() => {
        timer = null;
        enqueuePrewarmVideoPreview(id);
      }, VIDEO_PREVIEW_PREWARM_DELAY_MS);
    };

    shared.callbacks.set(el, onIntersect);
    shared.observer.observe(el);
    return () => {
      shared.callbacks.delete(el);
      shared.observer.unobserve(el);
      cancel();
    };
  }, [id, scrollRootRef, paused, docHidden]);

  // Mouse/pen hover listener on the enclosing .tile.
  useEffect(() => {
    const tile = sentinelRef.current?.closest<HTMLElement>(".tile");
    if (!tile || paused || docHidden) {
      setBlobUrl(null);
      setReady(false);
      return;
    }

    let dwellTimer: ReturnType<typeof setTimeout> | null = null;
    let fetchController: AbortController | null = null;

    const cancelPending = () => {
      if (dwellTimer !== null) {
        clearTimeout(dwellTimer);
        dwellTimer = null;
      }
      if (fetchController) {
        fetchController.abort();
        fetchController = null;
      }
    };

    const beginLoad = () => {
      const cached = getCachedVideoPreviewUrl(id);
      if (cached) {
        setBlobUrl(cached);
        return;
      }
      if (hasFailedVideoPreview(id) || fetchController) return;
      const controller = new AbortController();
      fetchController = controller;
      void loadVideoPreviewUrl(id, controller.signal).then((url) => {
        if (controller.signal.aborted) return;
        if (fetchController === controller) fetchController = null;
        if (url) setBlobUrl(url);
      });
    };

    const scheduleStart = () => {
      if (hasFailedVideoPreview(id)) return;
      // Already warmed/cached: start immediately with zero artificial dwell.
      if (getCachedVideoPreviewUrl(id)) {
        beginLoad();
        return;
      }
      if (dwellTimer !== null || fetchController) return;
      dwellTimer = setTimeout(() => {
        dwellTimer = null;
        beginLoad();
      }, VIDEO_PREVIEW_HOVER_DELAY_MS);
    };

    const stop = () => {
      cancelPending();
      setBlobUrl(null);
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
      cancelPending();
      tile.removeEventListener("pointerenter", onEnter);
      tile.removeEventListener("pointerleave", onLeave);
      tile.removeEventListener("pointercancel", stop);
      setBlobUrl(null);
      setReady(false);
    };
  }, [id, paused, docHidden]);

  const active = blobUrl !== null && !paused && !docHidden;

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
  }, [active, blobUrl]);

  const handlePlaying = useCallback(() => {
    setReady(true);
  }, []);

  const handleError = useCallback(() => {
    markFailedVideoPreview(id);
    setBlobUrl(null);
    setReady(false);
  }, [id]);

  return (
    <>
      <span ref={sentinelRef} className="video-thumb-sentinel" aria-hidden="true" />
      {active && (
        <video
          ref={videoRef}
          src={blobUrl}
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
