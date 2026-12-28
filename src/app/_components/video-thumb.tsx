"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { videoPreviewUrl } from "refr/lib/thumbs";
import {
  VIDEO_PREVIEW_DWELL_MS,
  videoPreviewScheduler,
  type VideoPreviewHandle,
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
          for (const rec of records) {
            callbacks.get(rec.target)?.(rec.isIntersecting);
          }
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
        for (const rec of records) {
          callbacks.get(rec.target)?.(rec.isIntersecting);
        }
      },
      { threshold: 0.05 },
    );
    viewportObserver = { observer, callbacks };
  }
  return viewportObserver;
}

/**
 * Overlays a muted, looping short preview clip over a video tile's static
 * thumbnail once the tile settles in the viewport. Unmounts when offscreen and
 * pauses while the tab or viewer is covering the grid.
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
  const handleRef = useRef<VideoPreviewHandle | null>(null);
  const hoveredRef = useRef(false);
  const [active, setActive] = useState(false);
  const [ready, setReady] = useState(false);
  const [docHidden, setDocHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false));

  // Track browser tab visibility so background tabs don't keep decoding previews.
  useEffect(() => {
    const onVis = () => setDocHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Track hover on the enclosing .tile without causing MediaGrid re-renders.
  useEffect(() => {
    const tile = sentinelRef.current?.closest<HTMLElement>(".tile");
    if (!tile) return;
    const onEnter = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      hoveredRef.current = true;
      if (handleRef.current) videoPreviewScheduler.setHovered(handleRef.current, true);
    };
    const onLeave = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      hoveredRef.current = false;
      if (handleRef.current) videoPreviewScheduler.setHovered(handleRef.current, false);
    };
    tile.addEventListener("pointerenter", onEnter);
    tile.addEventListener("pointerleave", onLeave);
    return () => {
      tile.removeEventListener("pointerenter", onEnter);
      tile.removeEventListener("pointerleave", onLeave);
    };
  }, [id]);

  // Observe viewport intersection with a brief dwell so fast scrolling doesn't trigger encodes.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || paused || docHidden || videoPreviewScheduler.hasFailed(id)) {
      if (handleRef.current) {
        videoPreviewScheduler.unregister(handleRef.current);
        handleRef.current = null;
      }
      setActive(false);
      setReady(false);
      return;
    }

    const shared = getSharedObserver(scrollRootRef.current);
    if (!shared) return;

    let dwellTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelDwell = () => {
      if (dwellTimer !== null) {
        clearTimeout(dwellTimer);
        dwellTimer = null;
      }
    };

    const detachHandle = () => {
      cancelDwell();
      if (handleRef.current) {
        videoPreviewScheduler.unregister(handleRef.current);
        handleRef.current = null;
      }
    };

    const onIntersect: IntersectionCb = (visible) => {
      if (!visible) {
        detachHandle();
        setActive(false);
        setReady(false);
        return;
      }
      if (handleRef.current || dwellTimer !== null || videoPreviewScheduler.hasFailed(id)) return;
      const delay = hoveredRef.current ? 0 : VIDEO_PREVIEW_DWELL_MS;
      dwellTimer = setTimeout(() => {
        dwellTimer = null;
        if (handleRef.current || videoPreviewScheduler.hasFailed(id)) return;
        handleRef.current = videoPreviewScheduler.register(
          id,
          (nextActive) => {
            setActive(nextActive);
            if (!nextActive) setReady(false);
          },
          hoveredRef.current,
        );
      }, delay);
    };

    shared.callbacks.set(el, onIntersect);
    shared.observer.observe(el);

    return () => {
      shared.callbacks.delete(el);
      shared.observer.unobserve(el);
      detachHandle();
      setActive(false);
      setReady(false);
    };
  }, [id, scrollRootRef, paused, docHidden]);

  const shouldPlay = active && !paused && !docHidden;

  // Ensure muted autoplay & pause/resume work reliably across Safari/Firefox/Chrome.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = true;
    v.defaultMuted = true;
    if (shouldPlay) {
      void v.play().catch(() => undefined);
    } else {
      v.pause();
    }
  }, [shouldPlay]);

  const handleLoaded = useCallback(() => {
    if (handleRef.current) videoPreviewScheduler.markLoaded(handleRef.current);
    const v = videoRef.current;
    if (v && shouldPlay) {
      v.muted = true;
      void v.play().catch(() => undefined);
    }
  }, [shouldPlay]);

  const handlePlaying = useCallback(() => {
    if (handleRef.current) videoPreviewScheduler.markLoaded(handleRef.current);
    setReady(true);
  }, []);

  const handleError = useCallback(() => {
    if (handleRef.current) {
      videoPreviewScheduler.markFailed(handleRef.current);
      handleRef.current = null;
    }
    setActive(false);
    setReady(false);
  }, []);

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
          onLoadedData={handleLoaded}
          onPlaying={handlePlaying}
          onError={handleError}
        />
      )}
    </>
  );
}
