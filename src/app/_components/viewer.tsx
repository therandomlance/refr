"use client";
import { Icon } from "./icon";

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { api } from "refr/trpc/react";
import { isAutoVisualGroupLabel, visualGroupTitle } from "refr/lib/clusters";
import { useViewerList } from "./viewer-store";
import { TagInput } from "./tag-input";
import { ConfirmDialog } from "./dialog";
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

/** gap between adjacent panes in the swipe track, px */
const PANE_GAP = 16;
const SNAP_MS = 220;

function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia(query);
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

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
  // carousel open.
  const [leftOpen, setLeftOpen] = usePersistentBoolean("refr:viewer-left", () => false);
  const [rightOpen, setRightOpen] = usePersistentBoolean("refr:viewer-right", () =>
    typeof window === "undefined" || window.innerWidth >= 640,
  );
  const [carouselOpen, setCarouselOpen] = usePersistentBoolean("refr:viewer-carousel", () => true);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  // phone layout: the thumbnail strip lives in a bottom-sheet popup instead of over the image
  const isPhone = useMediaQuery("(max-width: 640px)");
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [sheetOpen, setSheetOpen] = useState(false);
  useEffect(() => { if (!isPhone) setSheetOpen(false); }, [isPhone]);
  const sheetRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (sheetOpen) sheetRef.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: "center" });
  }, [sheetOpen]);

  // Swipe track: prev / current / next panes slide with the finger. Transforms are
  // written straight to the DOM during a drag so moves don't re-render React.
  const trackRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; axis: "x" | "y" | null; dx: number; lastX: number; lastT: number; v: number } | null>(null);
  const pendingNav = useRef<number | null>(null);
  const settling = useRef(false);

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
  const [zoom, setZoom] = useState<ZoomState>(ZOOM_RESET);
  useEffect(() => setZoom(ZOOM_RESET), [currentId, controlledIndex]);
  const zoomed = zoom.zoom > 1;

  // keep the previous file while the next one loads so the info panel stays mounted
  // (unmounting it reflows the stage and replays its slide-in animation)
  const file = api.files.byId.useQuery({ id: currentId }, { placeholderData: (prev) => prev });
  /** the current file's data; undefined while the previous file is standing in */
  const currentFile = file.isPlaceholderData ? undefined : file.data;
  /** what the info panel shows: the current file, or the previous one until it loads */
  const panelFile = file.data;
  const settings = api.settings.get.useQuery();
  const mlStatus = api.ml.status.useQuery();

  const tagsQ = api.tags.forFiles.useQuery({ fileIds: [currentId] });
  const suggestedQ = api.ml.suggestTagsForFile.useQuery(
    { fileId: currentId },
    { enabled: mlStatus.data?.state === "ready" },
  );
  const visualSummaryQ = api.clusters.summary.useQuery(undefined, { staleTime: 60_000 });
  const visualGroupsQ = api.clusters.forFile.useQuery(
    { fileId: currentId },
    { enabled: (visualSummaryQ.data?.built ?? false) && (visualSummaryQ.data?.groupCount ?? 0) > 0 },
  );
  const setTags = useTagEdit();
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
  const nav = (delta: number) => {
    if (onNavigate && controlledIndex !== undefined) {
      onNavigate(controlledIndex + delta);
      return;
    }
    const next = items[listIndex + delta];
    if (next) {
      setId(next.id);
      if (listIndex + delta > items.length - 10) loadMore?.();
    }
  };

  // Warm the browser cache with the neighbouring originals so arrow navigation
  // doesn't wait on a full download (videos are skipped — too heavy to prefetch).
  // ponytail: no cancellation — fast scrubbing may leave a few stale fetches running.
  const prevId = items[listIndex - 1]?.mediaType === "image" ? items[listIndex - 1]!.id : null;
  const nextId = items[listIndex + 1]?.mediaType === "image" ? items[listIndex + 1]!.id : null;
  useEffect(() => {
    if (listIndex < 0) return;
    for (const id of [nextId, prevId]) {
      if (!id) continue;
      const img = new Image();
      img.decoding = "async";
      img.src = `/api/file/${id}`;
    }
  }, [listIndex, prevId, nextId]);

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
    if (sheetOpen) {
      if (action === "close") setSheetOpen(false);
      return;
    }
    // grid tile actions keep their keys in the viewer (FILE_SHORTCUTS precedence)
    if (FILE_SHORTCUTS.favorite.match(e)) {
      toggleFavorite();
      return;
    }
    switch (action) {
      case "prev": nav(-1); break;
      case "next": nav(1); break;
      case "close": onClose(); break;
      case "panels":
        setLeftOpen((l) => {
          const next = !(l || rightOpen);
          setRightOpen(next);
          return next;
        });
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

  const setTrack = (px: number, ms = 0) => {
    const el = trackRef.current;
    if (!el) return;
    el.style.transition = ms ? `transform ${ms}ms cubic-bezier(.2,.75,.3,1)` : "none";
    el.style.transform = px ? `translate3d(${px}px,0,0)` : "";
  };
  const finishSwipe = () => {
    const dir = pendingNav.current;
    if (dir == null) return;
    pendingNav.current = null;
    nav(dir); // the layout effect below re-centres the track once the new id renders
    // safety net if navigation didn't actually change the item
    window.setTimeout(() => {
      if (!settling.current) return;
      settling.current = false;
      setTrack(0);
    }, 300);
  };
  // after navigation commits, the pane that slid into the middle is now the "cur" pane
  // at 0 — reset the track in the same frame so nothing visibly jumps
  useLayoutEffect(() => {
    if (!settling.current) return;
    settling.current = false;
    setTrack(0);
  }, [currentId, controlledIndex]);

  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.target as HTMLElement;
    if (
      pendingNav.current != null || e.touches.length > 1 || zoomed ||
      (window.visualViewport?.scale ?? 1) > 1.01 || // pinch-zoomed: let the browser pan
      t.closest("button, input, a, .carousel")
    ) {
      drag.current = null;
      return;
    }
    const p = e.touches[0]!;
    drag.current = { x: p.clientX, y: p.clientY, axis: null, dx: 0, lastX: p.clientX, lastT: e.timeStamp, v: 0 };
  };
  const onTouchMove = (e: React.TouchEvent) => {
    const d = drag.current;
    if (!d) return;
    if (e.touches.length > 1) {
      drag.current = null;
      setTrack(0, SNAP_MS);
      return;
    }
    const p = e.touches[0]!;
    const dx = p.clientX - d.x;
    const dy = p.clientY - d.y;
    if (!d.axis) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      d.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
    }
    if (d.axis !== "x") return;
    const dt = e.timeStamp - d.lastT;
    if (dt > 0) d.v = 0.8 * ((p.clientX - d.lastX) / dt) + 0.2 * d.v;
    d.lastX = p.clientX;
    d.lastT = e.timeStamp;
    // rubber-band past either end of the list
    d.dx = (dx < 0 ? nextItem : prevItem) ? dx : dx * 0.25;
    setTrack(d.dx);
  };
  const onTouchEnd = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.axis !== "x") return;
    const width = trackRef.current?.clientWidth ?? window.innerWidth;
    const dir = d.dx < 0 ? 1 : -1;
    const target = dir > 0 ? nextItem : prevItem;
    const flung = Math.abs(d.v) > 0.45 && Math.sign(d.v) === Math.sign(d.dx) && Math.abs(d.dx) > 24;
    if (!target || !(Math.abs(d.dx) > width * 0.22 || flung)) {
      setTrack(0, SNAP_MS);
      return;
    }
    pendingNav.current = dir;
    settling.current = true;
    if (reduceMotion) {
      finishSwipe();
      return;
    }
    // finish the slide at the finger's speed (clamped) so a fast fling doesn't decelerate
    const remaining = width + PANE_GAP - Math.abs(d.dx);
    const ms = Math.round(Math.min(SNAP_MS, Math.max(120, remaining / Math.max(Math.abs(d.v), 0.1))));
    setTrack(-dir * (width + PANE_GAP), ms);
    // transitionend can be skipped (hidden tab, interrupted transition)
    window.setTimeout(finishSwipe, ms + 80);
  };

  const removeTag = (tag: string) => {
    if (settings.data?.skipTagRemoveConfirm) {
      setTags.mutate({ fileIds: [currentId], add: [], remove: [tag] });
    } else {
      setConfirmRemove(tag);
    }
  };

  const carouselItems = items.slice(
    Math.max(0, listIndex - 10),
    Math.min(items.length, listIndex + 11),
  );
  // ponytail: the phone sheet shows a wider window around the current item, not the whole list
  const sheetStart = Math.max(0, baseIndex - 60);
  const sheetItems = sheetOpen ? items.slice(sheetStart, Math.min(items.length, baseIndex + 61)) : [];
  const jumpTo = (id: string, index = items.findIndex((x) => x.id === id)) =>
    onNavigate ? onNavigate(index) : setId(id);

  return (
    <div className="viewer">
      <StudyFilterDefs />
      {leftOpen && panelFile && (
        <div className="vside left" onClick={(e) => e.stopPropagation()}>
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
        className="stage"
        data-backdrop=""
        onClick={(e) => !onNavigate && (e.target as HTMLElement).dataset.backdrop !== undefined && onClose()}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={() => { if (drag.current) { drag.current = null; setTrack(0, SNAP_MS); } }}
      >
        <div
          className="vtrack"
          ref={trackRef}
          data-backdrop=""
          onTransitionEnd={(e) => { if (e.target === e.currentTarget) finishSwipe(); }}
        >
          {/* keyed by list position so the pane sliding in keeps its <img> element when it
              becomes current — no reload/flash at the end of a swipe */}
          {prevItem && (
            <div key={baseIndex - 1} className="vpane prev" aria-hidden="true">
              <PaneImage key={prevItem.id} id={prevItem.id} mediaType={prevItem.mediaType} />
            </div>
          )}
          <div key={baseIndex} className="vpane cur" data-backdrop="">
            {mediaType === "image" ? (
              <StudyImage key={currentId} id={currentId} tools={study.tools} zoom={zoom} setZoom={setZoom} />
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
              <PaneImage key={nextItem.id} id={nextItem.id} mediaType={nextItem.mediaType} />
            </div>
          )}
        </div>
        {overlayTop}
        <StudyBar
          study={study}
          isVideo={isVideo}
          zoom={zoom.zoom}
          onResetZoom={() => setZoom(ZOOM_RESET)}
        />
        {!onNavigate && listIndex >= 0 && items.length > 1 && (
          <div className="vpos" aria-live="polite">{listIndex + 1} / {items.length}{hasMore ? "+" : ""}</div>
        )}
        <button className="vbtn" aria-label="Close viewer" style={{ top: 14, right: 14 }} onClick={onClose}><Icon name="close" /></button>
        <button className="vbtn" style={{ top: 14, left: 14 }} onClick={() => setLeftOpen(!leftOpen)} title="Info" aria-label="Toggle file information" aria-expanded={leftOpen}><Icon name="info" /></button>
        <button className="vbtn" style={{ top: 14, right: 60 }} onClick={() => setRightOpen(!rightOpen)} title="Tags" aria-label="Toggle tags" aria-expanded={rightOpen}><Icon name="tag" /></button>
        <button
          className={`vbtn ${currentFile?.meta?.favorite ? "fav-on text-accent" : ""}`}
          style={{ top: 14, right: 106 }}
          onClick={toggleFavorite}
          title={`${currentFile?.meta?.favorite ? "Remove from favorites" : "Add to favorites"} (${FILE_SHORTCUTS.favorite.hint()})`}
          aria-label="Favorite"
          aria-pressed={currentFile?.meta?.favorite ?? false}
        >
          <Icon name="heart" />
        </button>
        <button className="nav prev" aria-label="Previous image" style={{ left: 18 }} onClick={() => nav(-1)}><Icon name="left" /></button>
        <button className="nav next" aria-label="Next image" style={{ right: 18 }} onClick={() => nav(1)}><Icon name="right" /></button>
        {!isPhone && carouselOpen && items.length > 1 && (
          <div className="carousel" onClick={(e) => e.stopPropagation()}>
            {carouselItems.map((it) => (
              <button type="button"
                key={it.id}
                aria-label={`Open image ${items.indexOf(it) + 1}`}
                aria-current={it.id === currentId ? "true" : undefined}
                onClick={() => jumpTo(it.id)}
              >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={thumbUrl(it.id)}
                className={it.id === currentId ? "cur" : ""}
                alt=""
              />
              </button>
            ))}
          </div>
        )}
        {isPhone ? (
          items.length > 1 && (
            <button
              className="vbtn vsheet-toggle"
              onClick={() => setSheetOpen(true)}
              aria-label="Show all images"
              aria-haspopup="dialog"
              aria-expanded={sheetOpen}
            >
              <Icon name="grid" />
            </button>
          )
        ) : (
          <button
            className="vbtn"
            style={{ bottom: carouselOpen ? 100 : 14, left: "50%", transform: "translateX(-50%)", width: 30, height: 20, borderRadius: 4, fontSize: 11 }}
            onClick={() => setCarouselOpen(!carouselOpen)}
            aria-label="Toggle image strip"
            aria-expanded={carouselOpen}
          >
            <Icon name={carouselOpen ? "down" : "up"} />
          </button>
        )}
      </div>

      {sheetOpen && (
        <div className="vsheet-bg" onClick={() => setSheetOpen(false)}>
          <div className="vsheet" role="dialog" aria-modal="true" aria-label="Images" onClick={(e) => e.stopPropagation()}>
            <div className="vsheet-head">
              <span>{baseIndex + 1} / {items.length}{hasMore ? "+" : ""}</span>
              <button className="vbtn" aria-label="Close image list" onClick={() => setSheetOpen(false)}><Icon name="close" /></button>
            </div>
            <div className="vsheet-grid" ref={sheetRef}>
              {sheetItems.map((it, j) => {
                const i = sheetStart + j;
                const cur = i === baseIndex;
                return (
                  <button type="button"
                    key={`${i}`}
                    aria-label={`Open image ${i + 1}`}
                    aria-current={cur ? "true" : undefined}
                    className={cur ? "cur" : ""}
                    onClick={() => { jumpTo(it.id, i); setSheetOpen(false); }}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={thumbUrl(it.id)} alt="" loading="lazy" />
                  </button>
                );
              })}
            </div>
            {hasMore && loadMore && (
              <button className="btn mt-3 w-full" onClick={() => loadMore()}>Load more</button>
            )}
          </div>
        </div>
      )}

      {rightOpen && (
        <div className="vside" onClick={(e) => e.stopPropagation()}>
          <h3>Tags</h3>
          <TagInput
            placeholder="Add tag…"
            onCommit={(raw) => {
              const tag = raw.replace(/^[-~=]+/, "");
              if (tag) setTags.mutate({ fileIds: [currentId], add: [tag], remove: [] });
            }}
          />
          <div className="mt-3">
            {(tagsQ.data ?? []).map((t) => (
              <span key={t} className="chip">
                {t}
                <button className="x" aria-label={`Remove tag ${t}`} onClick={() => removeTag(t)}><Icon name="close" /></button>
              </span>
            ))}
          </div>
          {mlStatus.data?.state === "ready" && (suggestedQ.data?.length ?? 0) > 0 && (
            <>
              <h3>Suggested</h3>
              {(suggestedQ.data ?? []).map((s) => (
                <button type="button"
                  key={s.tag}
                  className="chip cursor-pointer border border-dashed border-line-strong"
                  onClick={() => setTags.mutate({ fileIds: [currentId], add: [s.tag], remove: [] })}
                  disabled={setTags.isPending}
                >
                  + {s.tag}
                </button>
              ))}
            </>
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
}: {
  study: ReturnType<typeof useStudyTools>;
  isVideo: boolean;
  zoom: number;
  onResetZoom: () => void;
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
    <div className="vstudybar" role="toolbar" aria-label="Study tools" onClick={(e) => e.stopPropagation()}>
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

/** Image in a swipe-track pane: the original for images (neighbours are already
 *  prefetched), the thumbnail for anything else or if the original can't render.
 *  Used for the current AND neighbour panes so the element survives becoming current. */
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
