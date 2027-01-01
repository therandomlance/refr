"use client";
import { Icon } from "./icon";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "refr/trpc/react";
import { isAutoVisualGroupLabel, visualGroupTitle } from "refr/lib/clusters";
import { useViewerList } from "./viewer-store";
import { TagInput } from "./tag-input";
import { ConfirmDialog } from "./dialog";
import { SuggestedTagGroups } from "./suggested-tag-groups";
import { TagLabel } from "./tag-label";
import { formatDuration } from "./media-grid";
import { usePersistentBoolean } from "refr/lib/persistent-state";
import { useTagEdit } from "./tag-actions";
import { useActionFeedback } from "./action-feedback";
import { copyText } from "refr/lib/clipboard";
import type { FileSummary } from "refr/server/services/search";
import { FILE_SHORTCUTS, isTypingTarget, matchViewerShortcut, VIEWER_SHORTCUTS } from "refr/lib/keyboard";
import { ZOOM_RESET, type ZoomState } from "refr/lib/zoom";
import { studyFilter, useStudyTools } from "./study-tools";
import { StudyFilterDefs, StudyImage } from "./study-image";
import { Markdown } from "./markdown";
import { thumbUrl } from "refr/lib/thumbs";
import { isUnder } from "refr/lib/tag-names";
import {
  appendStagedTag,
  cleanPromptTag,
  excludedSuggestionPrefixSet,
  excludedSuggestionSet,
} from "refr/lib/tag-prompt";
import {
  resolveSuggestionBlacklist,
  splitSuggestionBlacklist,
} from "refr/lib/suggestion-blacklist";
import { PHONE_MAX_WIDTH, PHONE_MEDIA_QUERY, useMediaQuery } from "refr/lib/media-query";
import { createSwipeController, type SwipeController, type SwipeDir } from "refr/lib/viewer-swipe";
import { createWheelNavController, type WheelNavController } from "refr/lib/viewer-wheel";

/**
 * Fullscreen viewer (§10.2). Left panel: metadata + options. Right: tag manager
 * + suggested tags. Bottom: carousel of surrounding items. ←/→ nav, Esc, `f`.
 */
export function Viewer({
  fileId,
  onClose,
  index: controlledIndex,
  onNavigate,
  overlayTop,
}: {
  fileId: string;
  onClose: () => void;
  /** session mode: navigation is caller-controlled */
  index?: number;
  onNavigate?: (index: number) => void;
  overlayTop?: React.ReactNode;
}) {
  const { items, loadMore, hasMore } = useViewerList();
  const router = useRouter();
  const notify = useActionFeedback();
  // ponytail: side panels + carousel remember their open/closed state across viewer
  // reopens and reloads. Defaults: left closed, right open on tablet+, closed on phone,
  // carousel open on tablet+, closed on phone.
  const [leftOpen, setLeftOpen] = usePersistentBoolean("refr:viewer-left", () => false);
  const [rightOpen, setRightOpen] = usePersistentBoolean("refr:viewer-right", () =>
    typeof window === "undefined" || window.innerWidth > PHONE_MAX_WIDTH,
  );
  const [carouselOpen, setCarouselOpen] = usePersistentBoolean("refr:viewer-carousel", () =>
    typeof window === "undefined" || window.innerWidth > PHONE_MAX_WIDTH,
  );
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [studyMenuOpen, setStudyMenuOpen] = useState(false);
  const [uiHidden, setUiHidden] = useState(false);

  const isPhone = useMediaQuery(PHONE_MEDIA_QUERY);
  const isCoarsePointer = useMediaQuery("(pointer: coarse)");
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const rightSideRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isPhone) {
      setStudyMenuOpen(false);
      setUiHidden(false);
    }
  }, [isPhone]);
  // Prevent both 82vw overlay panels from stacking on top of each other on mobile
  useEffect(() => {
    if (isPhone && leftOpen && rightOpen) setLeftOpen(false);
  }, [isPhone, leftOpen, rightOpen, setLeftOpen]);
  const toggleLeft = () => {
    setUiHidden(false);
    setLeftOpen((prev) => {
      const next = !prev;
      if (next && isPhone) {
        setRightOpen(false);
        setStudyMenuOpen(false);
      }
      return next;
    });
  };
  const toggleRight = () => {
    setUiHidden(false);
    setRightOpen((prev) => {
      const next = !prev;
      if (next && isPhone) {
        setLeftOpen(false);
        setStudyMenuOpen(false);
      }
      return next;
    });
  };

  // Swipe track: prev / current / next panes slide horizontally; vertical swipe closes.
  // Transforms are written straight to the DOM during a drag so moves don't re-render React.
  const viewerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const wheelNavRef = useRef<WheelNavController | null>(null);
  wheelNavRef.current ??= createWheelNavController();
  const swipeHooksRef = useRef<{
    hasNeighbor: (dir: SwipeDir) => boolean;
    onCommit: (dir: SwipeDir) => boolean;
    canDismiss: () => boolean;
    onDismiss: () => void;
    reduceMotion: () => boolean;
  }>({
    hasNeighbor: () => false,
    onCommit: () => false,
    canDismiss: () => true,
    onDismiss: () => undefined,
    reduceMotion: () => false,
  });
  const swipeRef = useRef<SwipeController | null>(null);
  swipeRef.current ??= createSwipeController({
    setTrack: (px, ms = 0) => {
      const el = trackRef.current;
      if (!el) return;
      el.style.transition = ms ? `transform ${ms}ms cubic-bezier(.2,.75,.3,1)` : "none";
      el.style.transform = px ? `translate3d(${px}px,0,0)` : "";
      const v = viewerRef.current;
      if (v?.style.opacity) {
        v.style.transition = "";
        v.style.opacity = "";
      }
    },
    setVertical: (py, ms = 0) => {
      const el = trackRef.current;
      if (!el) return;
      el.style.transition = ms ? `transform ${ms}ms cubic-bezier(.2,.75,.3,1)` : "none";
      el.style.transform = py ? `translate3d(0,${py}px,0)` : "";
      const v = viewerRef.current;
      if (v) {
        const ratio = Math.min(1, Math.abs(py) / Math.max(240, window.innerHeight * 0.5));
        v.style.transition = ms ? `opacity ${ms}ms ease-out` : "none";
        v.style.opacity = py ? String(Math.max(0.2, 1 - ratio * 0.75)) : "";
      }
    },
    getWidth: () => trackRef.current?.clientWidth ?? window.innerWidth,
    getHeight: () => trackRef.current?.clientHeight ?? window.innerHeight,
    hasNeighbor: (dir) => swipeHooksRef.current.hasNeighbor(dir),
    onCommit: (dir) => swipeHooksRef.current.onCommit(dir),
    canDismiss: () => swipeHooksRef.current.canDismiss(),
    onDismiss: () => swipeHooksRef.current.onDismiss(),
    reduceMotion: () => swipeHooksRef.current.reduceMotion(),
  });
  useEffect(() => () => swipeRef.current?.destroy(), []);

  // local id state lets us swap images without re-mounting the viewer
  const [localId, setLocalId] = useState(fileId);
  // setId's replaceState echoes back through Next as a new `fileId` prop some time later;
  // during fast swipes that echo can be for an image we've already left. Only adopt a
  // prop that still matches the URL (real navigation — back button, grid click — does).
  useEffect(() => {
    const v = new URLSearchParams(window.location.search).get("v");
    if (v === null || v === fileId) setLocalId(fileId); // boards pass fileId without a URL param
  }, [fileId]);
  const setId = (id: string) => {
    setLocalId(id);
    const p = new URLSearchParams(window.location.search);
    p.set("v", id);
    window.history.replaceState(null, "", `${window.location.pathname}?${p.toString()}`);
  };
  const currentId = onNavigate ? fileId : localId;

  const study = useStudyTools();
  const zoomKey = `${currentId}:${controlledIndex ?? ""}`;
  const zoomKeyRef = useRef(zoomKey);
  zoomKeyRef.current = zoomKey;
  const [zoomState, setZoomState] = useState<{ key: string; value: ZoomState }>({ key: zoomKey, value: ZOOM_RESET });
  const zoom = zoomState.key === zoomKey ? zoomState.value : ZOOM_RESET;
  const setZoom = useCallback((next: ZoomState | ((prev: ZoomState) => ZoomState)) => {
    setZoomState((cur) => {
      const key = zoomKeyRef.current;
      const prev = cur.key === key ? cur.value : ZOOM_RESET;
      const value = typeof next === "function" ? next(prev) : next;
      return { key, value };
    });
  }, []);
  const zoomed = zoom.zoom > 1;

  // keep the previous file while the next one loads so the info panel stays mounted
  // (unmounting it reflows the stage and replays its slide-in animation)
  const file = api.files.byId.useQuery({ id: currentId }, { placeholderData: (prev) => prev });
  /** the current file's data; undefined while the previous file is standing in */
  const currentFile = file.isPlaceholderData ? undefined : file.data;
  /** what the info panel shows: the current file, or the previous one until it loads */
  const panelFile = file.data;
  const settings = api.settings.get.useQuery();
  const mlStatus = api.ml.ready.useQuery(undefined, { staleTime: 60_000 });

  const tagsQ = api.tags.forFiles.useQuery({ fileIds: [currentId] }, { staleTime: 60_000 });
  const tagRulesQ = api.tagRules?.get?.useQuery?.(undefined, { staleTime: 5 * 60_000 });
  // Load suggestions immediately when the Tags sidebar is open without waiting on ml.ready
  // (server serves from cached embeddings + in-RAM tag matrix without hitting the sidecar).
  const suggestedQ = api.ml.suggestTagGroupsForFile.useQuery(
    { fileId: currentId },
    {
      enabled: rightOpen && mlStatus.data?.enabled !== false,
      staleTime: 60_000,
    },
  );
  const hasVisualGroupsQ = api.clusters.hasGroups.useQuery(undefined, { staleTime: 60_000 });
  const visualGroupsQ = api.clusters.forFile.useQuery(
    { fileId: currentId },
    { enabled: hasVisualGroupsQ.data === true },
  );
  const setTags = useTagEdit();
  const [staged, setStaged] = useState<{ fileId: string; tags: string[] }>({ fileId: currentId, tags: [] });
  const stagedRef = useRef(staged);
  stagedRef.current = staged;
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  const setTagsRef = useRef(setTags);
  setTagsRef.current = setTags;

  const queuedTags = useMemo(
    () => (staged.fileId === currentId ? staged.tags : []),
    [staged, currentId],
  );
  const blacklistSets = useMemo(
    () =>
      splitSuggestionBlacklist(
        resolveSuggestionBlacklist(settings.data?.ml?.suggestionBlacklist, tagRulesQ?.data),
      ),
    [settings.data?.ml?.suggestionBlacklist, tagRulesQ?.data],
  );
  const excludedSuggestions = useMemo(() => {
    const next = excludedSuggestionSet([...(tagsQ.data ?? []), ...queuedTags]);
    for (const t of blacklistSets.exact) next.add(t);
    return next;
  }, [tagsQ.data, queuedTags, blacklistSets.exact]);
  const excludedSuggestionPrefixes = useMemo(() => {
    const next = excludedSuggestionPrefixSet([...(tagsQ.data ?? []), ...queuedTags], tagRulesQ?.data);
    for (const p of blacklistSets.prefixes) next.add(p);
    return next;
  }, [tagsQ.data, queuedTags, tagRulesQ?.data, blacklistSets.prefixes]);

  const flushQueued = useCallback(() => {
    const { fileId: targetId, tags } = stagedRef.current;
    if (tags.length === 0) return;
    stagedRef.current = { fileId: targetId, tags: [] };
    setStaged({ fileId: currentIdRef.current, tags: [] });
    setTagsRef.current.mutate({ fileIds: [targetId], add: tags, remove: [] });
  }, []);

  const focusTagInput = () => {
    if (isCoarsePointer || typeof requestAnimationFrame !== "function") return;
    requestAnimationFrame(() => {
      rightSideRef.current?.querySelector<HTMLInputElement>(".taginput")?.focus({ preventScroll: true });
    });
  };

  const stageTag = (raw: string) => {
    const tag = cleanPromptTag(raw);
    if (!tag) return;
    if ((tagsQ.data ?? []).some((existing) => isUnder(existing, tag))) return;
    setStaged((prev) => {
      const base = prev.fileId === currentId ? prev.tags : [];
      const nextTags = appendStagedTag(base, tag, { rules: tagRulesQ?.data });
      const next = { fileId: currentId, tags: nextTags };
      stagedRef.current = next;
      return next;
    });
    focusTagInput();
  };

  const unstageTag = (tag: string) => {
    setStaged((prev) => {
      if (prev.fileId !== currentId) return prev;
      const next = { fileId: currentId, tags: prev.tags.filter((t) => t !== tag) };
      stagedRef.current = next;
      return next;
    });
    focusTagInput();
  };

  // Flush queued tags whenever the viewed image changes externally (e.g. session auto-advance,
  // browser Back/Forward) or when the viewer unmounts for any reason.
  useEffect(() => {
    if (stagedRef.current.fileId !== currentId) {
      flushQueued();
      const reset = { fileId: currentId, tags: [] };
      stagedRef.current = reset;
      setStaged(reset);
    }
  }, [currentId, flushQueued]);

  useEffect(() => () => flushQueued(), [flushQueued]);

  const handleClose = useCallback(() => {
    flushQueued();
    onClose();
  }, [flushQueued, onClose]);

  const utils = api.useUtils();
  const favorite = api.files.setFavorite.useMutation({
    meta: { customFeedback: true },
    onSuccess: () => {
      void utils.files.invalidate();
      void utils.search.invalidate();
    },
  });
  const unhide = api.duplicates.unhide.useMutation({
    onSuccess: () => {
      void utils.files.invalidate();
      void utils.search.invalidate();
      void utils.duplicates.invalidate();
    },
  });
  const toggleFavorite = () => favorite.mutate({ fileIds: [currentId], favorite: !(currentFile?.meta?.favorite ?? false) });

  // index of current file in the surrounding list
  const listIndex = items.findIndex((i) => i.id === currentId);
  // session mode may repeat a file, so trust the controlled index there
  const baseIndex = onNavigate && controlledIndex !== undefined ? controlledIndex : listIndex;
  const prevItem = baseIndex > 0 ? items[baseIndex - 1] : undefined;
  const nextItem = baseIndex >= 0 ? items[baseIndex + 1] : undefined;

  // Prefetch next & previous images' tags and suggested tags while viewing the current image
  // so stepping/swiping through images populates the sidebar in 0ms.
  const nextId = nextItem?.id;
  const prevId = prevItem?.id;
  const mlNotDisabled = mlStatus.data?.enabled !== false;
  useEffect(() => {
    if (!rightOpen) return;
    const neighborIds = [nextId, prevId].filter((id): id is string => Boolean(id && id !== currentId));
    for (const id of neighborIds) {
      void utils.tags.forFiles.prefetch({ fileIds: [id] }, { staleTime: 60_000 });
      if (mlNotDisabled) {
        void utils.ml.suggestTagGroupsForFile.prefetch({ fileId: id }, { staleTime: 60_000 });
      }
    }
  }, [rightOpen, nextId, prevId, currentId, mlNotDisabled, utils]);
  const nav = (delta: number): boolean => {
    if (onNavigate && controlledIndex !== undefined) {
      flushQueued();
      onNavigate(controlledIndex + delta);
      return true;
    }
    const next = items[listIndex + delta];
    if (!next || next.id === currentId) return false;
    flushQueued();
    setId(next.id);
    if (listIndex + delta > items.length - 10) loadMore?.();
    return true;
  };
  const navRef = useRef(nav);
  navRef.current = nav;

  // Scroll down/up over the stage moves to the next/previous image;
  // Ctrl/⌘ + scroll (and trackpad pinch) is left for StudyImage's zoom handler.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest(".carousel, .vbottom-dock, .vstudybar, .vui-overlay, [aria-modal='true']")) return;
      e.preventDefault();
      const dir = wheelNavRef.current?.step(e);
      if (dir) navRef.current(dir);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const copyPath = (path: string) => {
    void copyText(path).then((ok) =>
      notify(ok ? { message: "Path copied." } : { message: "Could not copy to the clipboard.", error: true }),
    );
  };

  // Viewer keymap (VIEWER_SHORTCUTS) — separate from the grid's FILE_SHORTCUTS.
  // The ref always holds the latest closure, so the listener never goes stale.
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyHandler.current = (e: KeyboardEvent) => {
    if (isTypingTarget(e.target)) return;
    const action = matchViewerShortcut(e);
    // grid tile actions keep their keys in the viewer (FILE_SHORTCUTS precedence)
    if (FILE_SHORTCUTS.favorite.match(e)) {
      toggleFavorite();
      return;
    }
    switch (action) {
      case "prev": nav(-1); break;
      case "next": nav(1); break;
      case "close":
        if (isPhone && studyMenuOpen) {
          setStudyMenuOpen(false);
        } else if (isPhone && (leftOpen || rightOpen)) {
          setLeftOpen(false);
          setRightOpen(false);
        } else {
          handleClose();
        }
        break;
      case "panels":
        if (isPhone) {
          if (leftOpen || rightOpen) {
            setLeftOpen(false);
            setRightOpen(false);
          } else {
            setRightOpen(true);
          }
        } else {
          setLeftOpen((l) => {
            const next = !(l || rightOpen);
            setRightOpen(next);
            return next;
          });
        }
        break;
      case "flip": study.toggleFlip(); break;
      case "gray": study.toggleGray(); break;
      case "blur": study.toggleBlur(); break;
      case "value": study.cycleValue(); break;
      case "grid": if (!isVideo) study.cycleGrid(); break;
      case "resetZoom": setZoom(ZOOM_RESET); break;
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Fall back to the list's media type so a swiped-in image shows immediately instead of
  // flashing "Loading…". Session lists claim "image" for everything; a video there just
  // shows its thumbnail (PaneImage's error fallback) until the file query resolves.
  const mediaType = currentFile?.mediaType ?? items[baseIndex]?.mediaType;
  const isVideo = mediaType === "video";

  swipeHooksRef.current = {
    hasNeighbor: (dir) => Boolean(dir > 0 ? nextItem : prevItem),
    onCommit: (dir) => nav(dir),
    canDismiss: () => !isPhone || (!leftOpen && !rightOpen),
    onDismiss: () => handleClose(),
    reduceMotion: () => reduceMotion,
  };

  // after navigation commits, the pane that slid into the middle is now the "cur" pane
  // at 0 — reset the track in the same frame so nothing visibly jumps
  useLayoutEffect(() => {
    swipeRef.current?.onNavigated();
  }, [currentId, controlledIndex]);

  // Single touch tap toggles all viewer UI (top bar, bottom carousel/dock, study menu, overlays).
  const tapRef = useRef<{ x: number; y: number; t: number; moved: boolean; multi: boolean } | null>(null);
  const lastTouchTapAt = useRef(0);

  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.target as HTMLElement;
    if (e.touches.length > 1) {
      if (tapRef.current) tapRef.current.multi = true;
      swipeRef.current?.cancel();
      return;
    }
    if (t.closest("button, input, textarea, select, a, video, .carousel, .vbottom-dock, .vstudybar, .vside, .session-hud-mobile")) {
      tapRef.current = null;
      swipeRef.current?.cancel();
      return;
    }
    const p = e.touches[0]!;
    tapRef.current = { x: p.clientX, y: p.clientY, t: e.timeStamp, moved: false, multi: false };
    if (zoomed || (window.visualViewport?.scale ?? 1) > 1.01) {
      swipeRef.current?.cancel();
      return;
    }
    swipeRef.current?.start(p.clientX, p.clientY, e.timeStamp);
  };
  const onTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length > 1) {
      if (tapRef.current) tapRef.current.multi = true;
      swipeRef.current?.cancel();
      return;
    }
    const p = e.touches[0]!;
    if (tapRef.current && !tapRef.current.moved) {
      if (Math.hypot(p.clientX - tapRef.current.x, p.clientY - tapRef.current.y) > 10) {
        tapRef.current.moved = true;
      }
    }
    swipeRef.current?.move(p.clientX, p.clientY, e.timeStamp);
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    swipeRef.current?.end(e.timeStamp);
    if (e.touches.length === 0 && tapRef.current) {
      const tap = tapRef.current;
      tapRef.current = null;
      if (!tap.moved && !tap.multi && e.timeStamp - tap.t < 350) {
        lastTouchTapAt.current = performance.now();
        if (isPhone) {
          setUiHidden((v) => {
            const next = !v;
            if (next) {
              setStudyMenuOpen(false);
              setLeftOpen(false);
              setRightOpen(false);
            }
            return next;
          });
        }
      }
    }
  };

  const removeTag = (tag: string) => {
    if (settings.data?.skipTagRemoveConfirm) {
      setTags.mutate({ fileIds: [currentId], add: [], remove: [tag] });
    } else {
      setConfirmRemove(tag);
    }
  };

  const carouselStart = Math.max(0, baseIndex - 20);
  const carouselItems = items.slice(
    carouselStart,
    Math.min(items.length, baseIndex + 21),
  );
  const jumpTo = (id: string, index = items.findIndex((x) => x.id === id)) => {
    if (onNavigate) {
      if (index !== controlledIndex) flushQueued();
      onNavigate(index);
    } else {
      if (id !== currentId) flushQueued();
      setId(id);
    }
  };

  // Keep the active thumbnail centered in the carousel strip on open and navigation.
  const carouselRef = useRef<HTMLDivElement>(null);
  const carouselWasOpen = useRef(false);
  useLayoutEffect(() => {
    const el = carouselRef.current;
    if (!carouselOpen || !el) {
      carouselWasOpen.current = false;
      return;
    }
    const cur = el.querySelector<HTMLElement>('[aria-current="true"]');
    if (cur) {
      const target = cur.offsetLeft - el.clientWidth / 2 + cur.clientWidth / 2;
      el.scrollTo({
        left: Math.max(0, target),
        behavior: carouselWasOpen.current && !reduceMotion ? "smooth" : "instant",
      });
    }
    carouselWasOpen.current = true;
  }, [carouselOpen, baseIndex, reduceMotion]);

  const anyStudyActive =
    study.tools.flip ||
    study.tools.gray ||
    study.tools.blur ||
    study.tools.value > 0 ||
    (!isVideo && study.tools.grid !== "off") ||
    (!isVideo && zoom.zoom > 1);

  return (
    <div ref={viewerRef} className="viewer" data-ui-hidden={uiHidden ? "true" : undefined}>
      <StudyFilterDefs />
      {isPhone && (leftOpen || rightOpen) && (
        <div
          className="vside-backdrop"
          onClick={(e) => {
            e.stopPropagation();
            setLeftOpen(false);
            setRightOpen(false);
          }}
        />
      )}
      {leftOpen && panelFile && (
        <div className="vside left" onClick={(e) => e.stopPropagation()}>
          <div className="vside-mobile-head">
            <span>Info</span>
            <button type="button" className="btn ghost sm" aria-label="Close info panel" onClick={() => setLeftOpen(false)}>
              <Icon name="close" />
            </button>
          </div>
          <h3>Metadata</h3>
          <div className="kv"><span>Size</span><b>{formatBytes(Number(panelFile.size))}</b></div>
          {panelFile.width && panelFile.height && (
            <div className="kv"><span>Dimensions</span><b>{panelFile.width} × {panelFile.height}</b></div>
          )}
          {panelFile.duration != null && (
            <div className="kv"><span>Duration</span><b>{formatDuration(panelFile.duration)}</b></div>
          )}
          <div className="kv"><span>Date</span><b>{new Date(panelFile.mtime).toLocaleString()}</b></div>
          <div className="kv"><span>Added</span><b>{new Date(panelFile.addedAt).toLocaleString()}</b></div>
          <div className="kv"><span>Type</span><b>{panelFile.mediaType}</b></div>
          {panelFile.meta?.takenAt && (
            <div className="kv"><span>Taken</span><b>{new Date(panelFile.meta.takenAt).toLocaleString()}</b></div>
          )}
          {panelFile.meta?.camera && <div className="kv"><span>Camera</span><b>{panelFile.meta.camera}</b></div>}
          {panelFile.meta?.duplicateOf && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-md bg-fill px-2 py-1.5 text-xs text-fg-muted">
              <span>Hidden as a duplicate</span>
              <button className="btn sm" onClick={() => unhide.mutate({ fileId: panelFile.id })}>Unhide</button>
            </div>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              className={`btn ${panelFile.meta?.favorite ? "fav-on text-accent" : ""}`}
              aria-pressed={panelFile.meta?.favorite ?? false}
              disabled={!currentFile}
              title={`Favorite (${FILE_SHORTCUTS.favorite.hint()})`}
              onClick={toggleFavorite}
            >
              <Icon name="heart" size={16} /> {panelFile.meta?.favorite ? "Favorite" : "Add to favorites"}
            </button>
            <a className="btn" href={`/api/file/${panelFile.id}`} target="_blank" rel="noopener noreferrer">Open original</a>
            <a className="btn" href={`/api/file/${panelFile.id}`} download={panelFile.paths[0]?.path.split("/").pop() ?? true}>Download</a>
          </div>
          <FileNotes key={panelFile.id} fileId={panelFile.id} source={panelFile.meta?.source ?? ""} note={panelFile.meta?.note ?? ""} />
          <h3>Paths</h3>
          {panelFile.paths.map((p) => (
            <button
              type="button"
              key={p.id}
              className="vpath mb-1 block w-full text-left text-xs break-all"
              title="Copy path"
              onClick={() => copyPath(p.path)}
            >
              {p.path}
            </button>
          ))}
          <h3>ID</h3>
          <div className="text-xs break-all text-fg-subtle">{panelFile.id}</div>
        </div>
      )}

      {/* clicking the dark backdrop (the stage itself, not the media/controls) closes;
          not in session mode (onNavigate) — a misclick shouldn't kill a timed session */}
      <div
        ref={stageRef}
        className="stage"
        data-backdrop=""
        onClick={(e) => {
          if (performance.now() - lastTouchTapAt.current < 500) return;
          if (!onNavigate && (e.target as HTMLElement).dataset.backdrop !== undefined) handleClose();
        }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={() => {
          tapRef.current = null;
          swipeRef.current?.cancel();
        }}
      >
        <div
          className="vtrack"
          ref={trackRef}
          data-backdrop=""
          onTransitionEnd={(e) => { if (e.target === e.currentTarget) swipeRef.current?.onTransitionEnd(e.propertyName); }}
        >
          {/* keyed by list position and using StudyImage for image neighbours too so the
              pane sliding in keeps its exact <img> element when it becomes current */}
          {prevItem && (
            <div key={baseIndex - 1} className="vpane prev" aria-hidden="true">
              {prevItem.mediaType === "image" ? (
                <StudyImage
                  key={prevItem.id}
                  id={prevItem.id}
                  tools={study.tools}
                  zoom={ZOOM_RESET}
                  initialSize={sizeOf(prevItem)}
                  interactive={false}
                />
              ) : (
                <PaneImage key={prevItem.id} id={prevItem.id} mediaType={prevItem.mediaType} />
              )}
            </div>
          )}
          <div key={baseIndex} className="vpane cur" data-backdrop="">
            {mediaType === "image" ? (
              <StudyImage
                key={currentId}
                id={currentId}
                tools={study.tools}
                zoom={zoom}
                setZoom={setZoom}
                initialSize={sizeOf(currentFile ?? items[baseIndex])}
                interactive
                wheelZoom="modifier"
              />
            ) : !currentFile && !file.isError ? <p role="status" className="state-message">Loading image…</p> : file.isError ? (
              <div role="alert" className="state-message">Could not load this file. <button className="btn" onClick={() => void file.refetch()}>Try again</button></div>
            ) : isVideo ? (
              <video
                key={currentId}
                src={`/api/file/${currentId}`}
                controls
                autoPlay
                style={{ transform: study.tools.flip ? "scaleX(-1)" : undefined, filter: studyFilter(study.tools) }}
              />
            ) : null}
          </div>
          {nextItem && (
            <div key={baseIndex + 1} className="vpane next" aria-hidden="true">
              {nextItem.mediaType === "image" ? (
                <StudyImage
                  key={nextItem.id}
                  id={nextItem.id}
                  tools={study.tools}
                  zoom={ZOOM_RESET}
                  initialSize={sizeOf(nextItem)}
                  interactive={false}
                />
              ) : (
                <PaneImage key={nextItem.id} id={nextItem.id} mediaType={nextItem.mediaType} />
              )}
            </div>
          )}
        </div>
        {overlayTop && <div className="vui-overlay">{overlayTop}</div>}
        {!isPhone && (
          <StudyBar
            study={study}
            isVideo={isVideo}
            zoom={zoom.zoom}
            onResetZoom={() => setZoom(ZOOM_RESET)}
          />
        )}
        {!onNavigate && listIndex >= 0 && items.length > 1 && (
          <div className="vpos" aria-live="polite">{listIndex + 1} / {items.length}{hasMore ? "+" : ""}</div>
        )}
        <button className="vbtn vbtn-close" aria-label="Close viewer" onClick={handleClose}><Icon name="close" /></button>
        <button className="vbtn vbtn-info" onClick={toggleLeft} title="Info" aria-label="Toggle file information" aria-expanded={leftOpen}><Icon name="info" /></button>
        <button className="vbtn vbtn-tags" onClick={toggleRight} title="Tags" aria-label="Toggle tags" aria-expanded={rightOpen}><Icon name="tag" /></button>
        <button
          className={`vbtn vbtn-fav ${currentFile?.meta?.favorite ? "fav-on text-accent" : ""}`}
          onClick={toggleFavorite}
          title={`${currentFile?.meta?.favorite ? "Remove from favorites" : "Add to favorites"} (${FILE_SHORTCUTS.favorite.hint()})`}
          aria-label="Favorite"
          aria-pressed={currentFile?.meta?.favorite ?? false}
        >
          <Icon name="heart" />
        </button>
        <button className="nav prev" aria-label="Previous image" style={{ left: 18 }} onClick={() => nav(-1)}><Icon name="left" /></button>
        <button className="nav next" aria-label="Next image" style={{ right: 18 }} onClick={() => nav(1)}><Icon name="right" /></button>
        {carouselOpen && items.length > 1 && (
          <div
            ref={carouselRef}
            className={`carousel${isPhone ? " carousel-mobile" : ""}${isPhone && overlayTop ? " carousel-above-hud" : ""}`}
            onClick={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
          >
            <div className="carousel-track">
              {carouselItems.map((it, j) => {
                const idx = carouselStart + j;
                const cur = idx === baseIndex;
                return (
                  <button
                    type="button"
                    key={`${idx}:${it.id}`}
                    aria-label={`Open image ${idx + 1}`}
                    aria-current={cur ? "true" : undefined}
                    onClick={() => jumpTo(it.id, idx)}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={thumbUrl(it.id)}
                      className={cur ? "cur" : ""}
                      alt=""
                      loading="lazy"
                    />
                  </button>
                );
              })}
              {hasMore && loadMore && carouselStart + carouselItems.length >= items.length && (
                <button
                  type="button"
                  className="carousel-more"
                  aria-label="Load more images"
                  onClick={() => loadMore()}
                >
                  <Icon name="plus" size={18} />
                </button>
              )}
            </div>
          </div>
        )}
        {isPhone ? (
          <div
            className={`vbottom-dock${carouselOpen && items.length > 1 ? " with-carousel" : ""}${isVideo || overlayTop ? " above-controls" : ""}`}
            onClick={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
          >
            {studyMenuOpen && (
              <StudyBar
                study={study}
                isVideo={isVideo}
                zoom={zoom.zoom}
                onResetZoom={() => setZoom(ZOOM_RESET)}
                className="vstudy-drawer"
              />
            )}
            <div className="vbottom-dock-bar">
              {items.length > 1 && (
                <button
                  type="button"
                  className={`vdock-btn${carouselOpen ? " on" : ""}`}
                  onClick={() => setCarouselOpen(!carouselOpen)}
                  aria-label="Toggle image strip"
                  aria-expanded={carouselOpen}
                >
                  <Icon name={carouselOpen ? "down" : "grid"} size={18} />
                </button>
              )}
              <button
                type="button"
                className={`vdock-btn${studyMenuOpen || anyStudyActive ? " on" : ""}`}
                onClick={() => setStudyMenuOpen((v) => !v)}
                aria-label="Study tools"
                aria-expanded={studyMenuOpen}
                aria-haspopup="true"
              >
                <Icon name="sliders" size={18} />
                {anyStudyActive && <span className="vdock-dot" aria-hidden="true" />}
              </button>
            </div>
          </div>
        ) : (
          items.length > 1 && (
            <button
              className="vbtn"
              style={{ bottom: carouselOpen ? 100 : 14, left: "50%", transform: "translateX(-50%)", width: 30, height: 20, borderRadius: 4, fontSize: 11 }}
              onClick={() => setCarouselOpen(!carouselOpen)}
              aria-label="Toggle image strip"
              aria-expanded={carouselOpen}
            >
              <Icon name={carouselOpen ? "down" : "up"} />
            </button>
          )
        )}
      </div>

      {rightOpen && (
        <div ref={rightSideRef} className="vside" onClick={(e) => e.stopPropagation()}>
          <div className="vside-mobile-head">
            <span>Tags</span>
            <button type="button" className="btn ghost sm" aria-label="Close tags panel" onClick={() => setRightOpen(false)}>
              <Icon name="close" />
            </button>
          </div>
          <h3>Tags</h3>
          <TagInput
            key={currentId}
            autoFocus={!isCoarsePointer}
            placeholder="Add tag…"
            onCommit={stageTag}
            onEmptyEnter={handleClose}
            onEmptyArrow={(dir) => { nav(dir); }}
            onEscape={() => {
              if (isPhone) setRightOpen(false);
              else handleClose();
            }}
          />
          <div className="mt-3 flex flex-wrap gap-1.5">
            {(tagsQ.data ?? []).map((t) => (
              <span key={t} className="chip" title={t}>
                <TagLabel tag={t} />
                <button className="x" aria-label={`Remove tag ${t}`} onClick={() => removeTag(t)}><Icon name="close" /></button>
              </span>
            ))}
            {queuedTags.map((t) => (
              <span
                key={`queued:${t}`}
                className="chip border border-dashed border-accent bg-accent-soft"
                title={`${t} — queued (applies on close or next/previous image)`}
              >
                <TagLabel tag={t} />
                <button
                  type="button"
                  className="x"
                  aria-label={`Remove queued tag ${t}`}
                  onClick={() => unstageTag(t)}
                >
                  <Icon name="close" />
                </button>
              </span>
            ))}
          </div>
          {mlStatus.data?.enabled !== false && (suggestedQ.data?.length ?? 0) > 0 && (
            <SuggestedTagGroups
              groups={suggestedQ.data!}
              excludeTags={excludedSuggestions}
              excludePrefixes={excludedSuggestionPrefixes}
              heading={<h3>Suggested</h3>}
              onPick={stageTag}
            />
          )}
          {(visualGroupsQ.data?.length ?? 0) > 0 && (() => {
            const primary = visualGroupsQ.data![0]!;
            const ancestors = visualGroupsQ.data!.slice(1);
            const thumbs = primary.previewIds.slice(0, 4);
            const collageClass =
              thumbs.length <= 1 ? "c1" : thumbs.length === 2 ? "c2" : thumbs.length === 3 ? "c3" : "c4";
            return (
              <>
                <h3>Visual group</h3>
                <button
                  type="button"
                  className="vgroup-viewer-card"
                  onClick={() => router.push(`/browse/visual/${primary.id}`)}
                >
                  <div className={`vgroup-viewer-collage ${collageClass}`}>
                    {thumbs.map((id) => (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img key={id} src={thumbUrl(id)} alt="" loading="lazy" />
                    ))}
                  </div>
                  <div className="min-w-0 flex-1 text-left">
                    <div className={`truncate text-xs font-medium ${isAutoVisualGroupLabel(primary.labelSource) ? "text-fg-muted" : "text-fg"}`}>
                      {isAutoVisualGroupLabel(primary.labelSource) && <span className="mr-0.5 text-fg-subtle" aria-hidden="true">*</span>}
                      {visualGroupTitle(primary.label, "Untitled group", primary.labelSource)}
                    </div>
                    <div className="text-[11px] tabular-nums text-fg-subtle">
                      {primary.size.toLocaleString()} images
                    </div>
                  </div>
                </button>
                {ancestors.length > 0 && (
                  <div className="mt-1.5 flex flex-col gap-0.5">
                    {ancestors.map((anc, i) => (
                      <button
                        key={anc.id}
                        type="button"
                        className="block w-full truncate text-left text-[11px] text-fg-muted hover:text-accent"
                        onClick={() => router.push(`/browse/visual/${anc.id}`)}
                      >
                        {i === 0 ? "Broader: " : "Top: "}
                        {isAutoVisualGroupLabel(anc.labelSource) ? "*" : ""}
                        {visualGroupTitle(anc.label, "Untitled group", anc.labelSource)} ({anc.size.toLocaleString()})
                      </button>
                    ))}
                  </div>
                )}
              </>
            );
          })()}
        </div>
      )}

      {confirmRemove && (
        <ConfirmDialog
          title="Remove tag"
          body={<>Remove <b>{confirmRemove}</b> from this file?</>}
          confirmLabel="Remove"
          onConfirm={() => setTags.mutate({ fileIds: [currentId], add: [], remove: [confirmRemove] })}
          onClose={() => setConfirmRemove(null)}
        />
      )}
    </div>
  );
}

/** Floating study-tool toggles (flip, grayscale, squint, value steps, grid, zoom reset). */
function StudyBar({
  study,
  isVideo,
  zoom,
  onResetZoom,
  className = "vstudybar",
}: {
  study: ReturnType<typeof useStudyTools>;
  isVideo: boolean;
  zoom: number;
  onResetZoom: () => void;
  className?: string;
}) {
  const t = study.tools;
  const btn = (label: string, key: keyof typeof VIEWER_SHORTCUTS, on: boolean, onClick: () => void, content: React.ReactNode) => (
    <button
      type="button"
      className={on ? "on" : ""}
      aria-pressed={on}
      aria-label={label}
      title={`${label} (${VIEWER_SHORTCUTS[key].hint()})`}
      onClick={onClick}
    >
      {content}
    </button>
  );
  return (
    <div className={className} role="toolbar" aria-label="Study tools" onClick={(e) => e.stopPropagation()}>
      {btn("Flip horizontally", "flip", t.flip, study.toggleFlip, <Icon name="flip" />)}
      {btn("Grayscale", "gray", t.gray, study.toggleGray, <Icon name="contrast" />)}
      {btn("Squint blur", "blur", t.blur, study.toggleBlur, <Icon name="blur" />)}
      {btn(t.value ? `Value steps: ${t.value}` : "Value steps", "value", t.value > 0, study.cycleValue,
        t.value ? <span className="vstudy-n">{t.value}</span> : <Icon name="steps" />)}
      {!isVideo && btn(t.grid === "off" ? "Grid overlay" : `Grid overlay: ${t.grid}`, "grid", t.grid !== "off", study.cycleGrid, <Icon name="gridlines" />)}
      {!isVideo && zoom > 1 && btn("Reset zoom", "resetZoom", true, onResetZoom, <span className="vstudy-n">{Math.round(zoom * 100)}%</span>)}
    </div>
  );
}

function sizeOf(it: { width: number | null; height: number | null } | undefined): { w: number; h: number } | null {
  return it?.width && it.height ? { w: it.width, h: it.height } : null;
}

/** Thumbnail preview for non-image (e.g. video) neighbour panes in the swipe track. */
function PaneImage({ id, mediaType }: { id: string; mediaType: FileSummary["mediaType"] }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={mediaType === "image" ? `/api/file/${id}` : thumbUrl(id)}
      alt=""
      draggable={false}
      onError={(e) => {
        const img = e.currentTarget;
        if (img.dataset.fallback) return;
        img.dataset.fallback = "1";
        img.src = thumbUrl(id);
      }}
    />
  );
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n;
  let u = -1;
  do { v /= 1024; u++; } while (v >= 1024 && u < units.length - 1);
  return `${v.toFixed(1)} ${units[u]}`;
}

/** Source URL + markdown note for a file (FileMeta), saved when a field loses focus. */
function FileNotes({ fileId, source, note }: { fileId: string; source: string; note: string }) {
  const utils = api.useUtils();
  const save = api.files.setMeta.useMutation({
    meta: { customFeedback: true },
    onSuccess: () => void utils.files.byId.invalidate({ id: fileId }),
  });
  const [src, setSrc] = useState(source);
  const [text, setText] = useState(note);
  const [editing, setEditing] = useState(false);
  const href = /^https?:\/\//i.test(source) ? source : null;
  return (
    <>
      <h3>Source</h3>
      <input
        className="input w-full text-xs"
        placeholder="Where this image came from (URL)"
        aria-label="Source URL"
        value={src}
        onChange={(e) => setSrc(e.target.value)}
        onBlur={() => src !== source && save.mutate({ fileId, source: src })}
      />
      {href && (
        <a className="mt-1 block truncate text-xs text-accent underline" href={href} target="_blank" rel="noopener noreferrer">{href}</a>
      )}
      <h3>Note</h3>
      {editing || !note ? (
        <textarea
          className="input min-h-20 w-full text-xs"
          placeholder="Notes (markdown)"
          aria-label="Note"
          value={text}
          autoFocus={editing}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => {
            setEditing(false);
            if (text !== note) save.mutate({ fileId, note: text });
          }}
        />
      ) : (
        <button type="button" className="block w-full text-left text-xs" title="Click to edit" onClick={() => setEditing(true)}>
          <Markdown text={note} />
        </button>
      )}
    </>
  );
}
