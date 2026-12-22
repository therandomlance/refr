"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { fitContain, zoomAt, zoomTo, ZOOM_RESET, type ZoomState } from "refr/lib/zoom";
import { studyFilter, type StudyTools } from "./study-tools";
import { thumbUrl } from "refr/lib/thumbs";

/** SVG filters for the value-step (notan) view: luminance → N discrete levels.
 *  Rendered once by the viewer; referenced from CSS as url(#refr-value-N). */
export function StudyFilterDefs() {
  const levels = (n: number) => Array.from({ length: n }, (_, i) => (i / (n - 1)).toFixed(3)).join(" ");
  const lum = "0.2126 0.7152 0.0722 0 0";
  return (
    <svg width="0" height="0" aria-hidden="true" focusable="false" style={{ position: "absolute" }}>
      <defs>
        {[2, 3, 5].map((n) => (
          <filter key={n} id={`refr-value-${n}`} colorInterpolationFilters="sRGB">
            <feColorMatrix type="matrix" values={`${lum} ${lum} ${lum} 0 0 0 1 0`} />
            <feComponentTransfer>
              <feFuncR type="discrete" tableValues={levels(n)} />
              <feFuncG type="discrete" tableValues={levels(n)} />
              <feFuncB type="discrete" tableValues={levels(n)} />
            </feComponentTransfer>
          </filter>
        ))}
      </defs>
    </svg>
  );
}

const GRID_LINES: Record<Exclude<StudyTools["grid"], "off">, number[]> = {
  thirds: [100 / 3, 200 / 3],
  "4x4": [25, 50, 75],
};

/** Composition grid over an image box (viewer + board tiles). Stroke widths are
 *  divided by the `--zoom` CSS variable an ancestor sets, so lines stay thin. */
export function GridOverlay({ grid }: { grid: StudyTools["grid"] }) {
  if (grid === "off") return null;
  const lines = GRID_LINES[grid];
  return (
    <svg className="vgrid" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      {(["under", "over"] as const).map((layer) => (
        <g key={layer} className={layer}>
          {lines.map((v) => (
            <g key={v}>
              <line x1={v} y1={0} x2={v} y2={100} vectorEffect="non-scaling-stroke" />
              <line x1={0} y1={v} x2={100} y2={v} vectorEffect="non-scaling-stroke" />
            </g>
          ))}
        </g>
      ))}
    </svg>
  );
}

/**
 * The current viewer image with study tools applied: flip, filters, a composition
 * grid that tracks the image box, and wheel/drag/double-click zoom + pan.
 * Zoom state is owned by the viewer (it resets per image and has a hotkey).
 */
export function StudyImage({
  id,
  tools,
  zoom,
  setZoom,
  initialSize,
  interactive = true,
}: {
  id: string;
  tools: StudyTools;
  zoom: ZoomState;
  setZoom?: (z: ZoomState | ((prev: ZoomState) => ZoomState)) => void;
  /** known natural dimensions so the box sizes before the original finishes loading */
  initialSize?: { w: number; h: number } | null;
  /** false for off-screen swipe-track neighbours (no wheel/zoom/backdrop handlers, low fetch priority) */
  interactive?: boolean;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const thumbRef = useRef<HTMLImageElement>(null);
  const [fullNat, setFullNat] = useState<{ w: number; h: number } | null>(null);
  const [thumbNat, setThumbNat] = useState<{ w: number; h: number } | null>(null);
  const [fullLoaded, setFullLoaded] = useState(false);
  const [fullError, setFullError] = useState(false);
  const [thumbError, setThumbError] = useState(false);
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const panDrag = useRef<{ x: number; y: number; sx: number; sy: number } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // cached images can finish before React attaches onLoad
  useLayoutEffect(() => {
    const img = imgRef.current;
    if (img?.complete && img.naturalWidth > 0) {
      setFullNat({ w: img.naturalWidth, h: img.naturalHeight });
      setFullLoaded(true);
    }
    const thumb = thumbRef.current;
    if (thumb?.complete && thumb.naturalWidth > 0) {
      setThumbNat({ w: thumb.naturalWidth, h: thumb.naturalHeight });
    }
  }, [id]);

  useLayoutEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (width > 0 && height > 0) {
        setBox((prev) => (prev?.width === width && prev.height === height ? prev : { width, height }));
      }
    };
    measure();
    // the element's own window: inside the pop-out reference window it's another document
    const RO = el.ownerDocument.defaultView?.ResizeObserver ?? ResizeObserver;
    const ro = new RO(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // native listener: React's onWheel is passive and can't preventDefault
  useEffect(() => {
    if (!interactive || !setZoom) return;
    const el = frameRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const p = { x: e.clientX - (r.left + r.width / 2), y: e.clientY - (r.top + r.height / 2) };
      setZoom((s) => zoomAt(s, p, Math.exp(-dy * 0.0015)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [interactive, setZoom]);

  const fallbackNat = initialSize && initialSize.w > 0 && initialSize.h > 0 ? initialSize : null;
  const displayNat = fullNat ?? fallbackNat ?? (fullError ? thumbNat : null);
  const fitted = displayNat && box ? fitContain(displayNat.w, displayNat.h, box) : null;
  const zoomed = interactive && zoom.zoom > 1;

  const onDoubleClick = (e: React.MouseEvent) => {
    if (!interactive || !setZoom) return;
    if (zoomed) return setZoom(ZOOM_RESET);
    const r = frameRef.current!.getBoundingClientRect();
    const p = { x: e.clientX - (r.left + r.width / 2), y: e.clientY - (r.top + r.height / 2) };
    // 1:1 pixels; images already shown at native size get a plain 2×
    const oneToOne = fullNat && fitted ? fullNat.w / fitted.width : 2;
    setZoom((s) => zoomTo(s, p, oneToOne > 1.05 ? oneToOne : 2));
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (!zoomed || !setZoom || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    panDrag.current = { x: e.clientX, y: e.clientY, sx: zoom.x, sy: zoom.y };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = panDrag.current;
    if (!d || !setZoom) return;
    setZoom((s) => ({ ...s, x: d.sx + e.clientX - d.x, y: d.sy + e.clientY - d.y }));
  };
  const endPan = () => { panDrag.current = null; };

  const onFullLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setFullNat({ w: img.naturalWidth, h: img.naturalHeight });
    }
    if (typeof img.decode === "function") {
      // keep the thumbnail visible until the full-res bitmap is decoded so mobile
      // browsers don't flash blank while decoding large originals off-thread
      void img.decode().catch(() => undefined).finally(() => {
        if (mountedRef.current) setFullLoaded(true);
      });
    } else {
      setFullLoaded(true);
    }
  };

  const filter = studyFilter(tools);
  const activeZoom = interactive ? zoom : ZOOM_RESET;
  const transform = `translate(${activeZoom.x}px, ${activeZoom.y}px) scale(${activeZoom.zoom})${tools.flip ? " scaleX(-1)" : ""}`;
  const showThumb = (!fullLoaded || fullError) && !thumbError;

  return (
    <div className="vstudy-frame" ref={frameRef} data-backdrop={interactive ? "" : undefined}>
      <div
        className={`vstudy${fitted ? "" : " pending"}${zoomed ? " zoomed" : ""}`}
        style={{ width: fitted?.width, height: fitted?.height, transform, "--zoom": activeZoom.zoom } as React.CSSProperties}
        onDoubleClick={interactive ? onDoubleClick : undefined}
        onPointerDown={interactive ? onPointerDown : undefined}
        onPointerMove={interactive ? onPointerMove : undefined}
        onPointerUp={interactive ? endPan : undefined}
        onPointerCancel={interactive ? endPan : undefined}
      >
        {showThumb && (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            ref={thumbRef}
            className="vstudy-thumb"
            src={thumbUrl(id)}
            alt=""
            draggable={false}
            style={{ filter }}
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setThumbNat({ w: img.naturalWidth, h: img.naturalHeight });
              }
            }}
            onError={() => setThumbError(true)}
          />
        )}
        {!fullError && (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            ref={imgRef}
            className={`vstudy-full${fullLoaded ? "" : " loading"}`}
            src={`/api/file/${id}`}
            alt=""
            draggable={false}
            decoding="async"
            fetchPriority={interactive ? "high" : "low"}
            style={{ filter }}
            onLoad={onFullLoad}
            onError={() => setFullError(true)}
          />
        )}
        {fitted && <GridOverlay grid={tools.grid} />}
      </div>
    </div>
  );
}
