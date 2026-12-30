"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "refr/trpc/react";
import { ContextMenu, type MenuItem } from "refr/app/_components/context-menu";
import { ConfirmDialog, TagPromptDialog } from "refr/app/_components/dialog";
import { Icon } from "refr/app/_components/icon";
import { Markdown } from "refr/app/_components/markdown";
import { toggleWrap } from "refr/lib/markdown";
import { Viewer } from "refr/app/_components/viewer";
import { publishViewerList } from "refr/app/_components/viewer-store";
import { GridOverlay, StudyFilterDefs } from "refr/app/_components/study-image";
import { studyFilter, GRID_MODES, VALUE_STEPS } from "refr/app/_components/study-tools";
import { isTypingTarget, matchViewerShortcut, overlayOpen } from "refr/lib/keyboard";
import { zoomAt, type ZoomState } from "refr/lib/zoom";
import { thumbUrl } from "refr/lib/thumbs";
import { copyText } from "refr/lib/clipboard";
import { contrast } from "refr/lib/palette-colors";
import { usePersistentBoolean } from "refr/lib/persistent-state";
import { NARROW_MEDIA_QUERY, useMediaQuery } from "refr/lib/media-query";
import { useMobileChrome } from "refr/app/_components/mobile-chrome";
import { useActionFeedback } from "refr/app/_components/action-feedback";
import { useTagEdit } from "refr/app/_components/tag-actions";
import { SessionRunner } from "refr/app/_components/session-runner";
import type { HistoryEntry, SessionTemplate } from "refr/server/services/sessions";
import {
  aabb,
  alignItems,
  BOARD_GAP,
  BOARD_ITEM_WIDTH,
  BOARD_ZOOM,
  cornerResize,
  cropHandleDrag,
  distributeItems,
  imageAspect,
  matchItemSize,
  NO_STUDY,
  packItems,
  resetCropBox,
  resolveArrow,
  SNAP_SCREEN_PX,
  snapMove,
  snapResize,
  unionAabb,
  type AlignMode,
  type Arrow,
  type ArrowEnd,
  type Board,
  type BoardItem,
  type BoardStudy,
  type Box,
  type Corner,
  type CropHandle,
  type ImageCrop,
  type ImageItem,
  type LayoutEntry,
  type PaletteItem,
  type Pt,
  type SnapGuide,
  type TextItem,
} from "refr/lib/boards";
import type { FileSummary } from "refr/server/services/search";
import { useBoardDoc } from "./use-board-doc";
import { useReferenceWindow } from "refr/app/_components/reference-window";
import { BoardSuggestions } from "./board-suggestions";
import { ArrowPane, CropPane, LayoutPane, PalettePane, StudyPane, TextPane } from "./board-panes";
import { BoardPaletteDialog, BoardSessionDialog } from "./board-dialogs";
import { exportBoardPng } from "./board-export";

type Tool = "select" | "text" | "arrow";

type Gesture =
  | {
      kind: "pan";
      sx: number;
      sy: number;
      view: ZoomState;
      moved: boolean;
      tapItemId?: string;
      tapEmpty?: boolean;
      tapReveal?: boolean;
    }
  | { kind: "pinch"; dist: number; mid: Pt; view: ZoomState }
  | {
      kind: "move";
      sx: number;
      sy: number;
      items: Map<string, Pt>;
      arrows: Map<string, { from: ArrowEnd; to: ArrowEnd }>;
      moved: boolean;
      /** a link pressed inside a text box — followed on release if nothing moved */
      link?: string;
      /** a palette swatch clicked — copied on release if nothing moved */
      copyHex?: string;
      /** clicked (not dragged) one member of a multi-selection: narrow to it on release */
      collapseTo?: string;
      /** tapped an already-selected item in touch multi-select mode: deselect on release if not dragged */
      deselectOnTap?: string;
    }
  /** `inEdit`: resizing the text box being edited — part of the edit's undo step */
  | { kind: "resize"; id: string; corner: Corner; box: Box; aspect?: number; inEdit?: boolean }
  /** non-destructive image crop drag */
  | { kind: "crop"; id: string; handle: CropHandle; startBox: Box; startCrop: ImageCrop | undefined; naturalAspect: number; flipX: boolean }
  /** rubber-band selection; `base` = selection kept when shift was held */
  | { kind: "marquee"; start: Pt; base: Set<string> }
  | { kind: "rotate"; id: string; cx: number; cy: number }
  | { kind: "arrow-end"; id: string; end: "from" | "to"; created: boolean };

/** thumbnails are ~512px on the long edge; past that on screen, load the original */
export const THUMB_PX = 512;
const ARROW_PX = { s: 2, m: 4, l: 7 } as const;
const uid = () => crypto.randomUUID();

const viewKey = (name: string) => `refr:board-view:${name}`;
function readView(name: string): ZoomState | null {
  try {
    const v = JSON.parse(localStorage.getItem(viewKey(name)) ?? "null") as ZoomState | null;
    return v && [v.x, v.y, v.zoom].every(Number.isFinite) && v.zoom > 0 ? v : null;
  } catch { return null; }
}

function shuffleIds(ids: string[]): string[] {
  const out = [...ids];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function BoardCanvas({ name, resetHiddenSignal }: { name: string; resetHiddenSignal: number }) {
  const reference = useReferenceWindow();
  const isNarrow = useMediaQuery(NARROW_MEDIA_QUERY);
  const mobileChrome = useMobileChrome();
  const notify = useActionFeedback();
  const utils = api.useUtils();
  const doc = useBoardDoc(name);
  const { board, apply, begin, end, cancel, undo, redo } = doc;

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [multiSelect, setMultiSelect] = useState(false);
  const [uiHidden, setUiHidden] = useState(false);
  const [tool, setTool] = useState<Tool>("select");

  useEffect(() => {
    if (!isNarrow) setUiHidden(false);
  }, [isNarrow]);

  useEffect(() => {
    mobileChrome.setImmersive(uiHidden);
    return () => mobileChrome.setImmersive(false);
  }, [mobileChrome, uiHidden]);
  const [snapOn, setSnapOn] = usePersistentBoolean("refr:board-snap", () => true);
  const [guides, setGuides] = useState<SnapGuide[]>([]);
  const [croppingId, setCroppingId] = useState<string | null>(null);
  const [editing, setEditingState] = useState<string | null>(null);
  // a ref too: the canvas pointerdown and the textarea blur both end an edit — only the first counts
  const editingRef = useRef<string | null>(null);
  const setEditing = (id: string | null) => { editingRef.current = id; setEditingState(id); };
  const editingCreated = useRef(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [actionsMenu, setActionsMenu] = useState<{ x: number; y: number } | null>(null);
  const [paletteDialog, setPaletteDialog] = useState(false);
  const [sessionDialog, setSessionDialog] = useState(false);
  const [activeSession, setActiveSession] = useState<{ template: SessionTemplate; entry: HistoryEntry } | null>(null);
  const [tagPrompt, setTagPrompt] = useState<{ mode: "add" | "remove"; fileIds: string[] } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [viewer, setViewer] = useState<string | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  /** marquee rectangle in canvas px, while dragging */
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const pointers = useRef(new Map<number, Pt>());
  // pointer capture retargets click/dblclick to the canvas, so remember what was pressed
  const pressedItem = useRef<string | null>(null);
  const lastMiddle = useRef<{ t: number; x: number; y: number } | null>(null);

  // ---- mutations for board actions
  const queueQ = api.queue.get.useQuery();
  const setQueue = api.queue.set.useMutation({
    meta: { customFeedback: true },
    onSuccess: () => void utils.queue.get.invalidate(),
  });
  const tagEdit = useTagEdit();
  const extractManyM = api.palettes.extractMany.useMutation({ meta: { customFeedback: true } });
  const savePaletteM = api.palettes.save.useMutation({
    meta: { customFeedback: true },
    onSuccess: (savedName) => {
      void utils.palettes.list.invalidate();
      notify({ message: `Saved palette "${savedName}" to Palettes.` });
    },
  });

  // ---- view: per device (localStorage), never part of the saved board
  const [view, setViewState] = useState<ZoomState | null>(null);
  const viewRef = useRef<ZoomState | null>(null);
  const viewTimer = useRef<number | undefined>(undefined);
  const setView = useCallback((fn: ZoomState | ((v: ZoomState) => ZoomState)) => {
    const prev = viewRef.current;
    if (!prev) return;
    const next = typeof fn === "function" ? fn(prev) : fn;
    viewRef.current = next;
    setViewState(next);
    window.clearTimeout(viewTimer.current);
    viewTimer.current = window.setTimeout(() => {
      try { localStorage.setItem(viewKey(name), JSON.stringify(next)); } catch { /* storage unavailable */ }
    }, 300);
  }, [name]);

  // the sidebar reset the board's hidden suggestions on the server — mirror it locally
  // so the next autosave doesn't write the old list back
  useEffect(() => {
    if (resetHiddenSignal > 0) apply((b) => (b.hidden.length ? { ...b, hidden: [] } : b), false);
  }, [resetHiddenSignal, apply]);

  // exit crop mode if the cropped item is deleted or deselected
  useEffect(() => {
    if (croppingId && (!selected.has(croppingId) || selected.size !== 1 || !board?.items.some((i) => i.id === croppingId && i.kind === "image"))) {
      setCroppingId(null);
    }
  }, [croppingId, selected, board?.items]);

  // ---- file metadata (aspect ratio, media type) for the board's images
  const fileIds = useMemo(
    () => [...new Set((board?.items ?? []).flatMap((i) => (i.kind === "image" ? [i.fileId] : [])))],
    [board?.items],
  );
  const filesQ = api.files.list.useQuery({ ids: fileIds }, { enabled: fileIds.length > 0, placeholderData: (prev) => prev });
  const meta = useMemo(() => new Map((filesQ.data?.items ?? []).map((f) => [f.id, f])), [filesQ.data]);
  const naturalAspect = useCallback((fileId: string) => {
    const f = meta.get(fileId);
    return f?.width && f.height ? f.height / f.width : 1;
  }, [meta]);
  const boxOf = useCallback((it: BoardItem): Box =>
    it.kind === "image"
      ? { x: it.x, y: it.y, w: it.w, h: it.w * imageAspect(naturalAspect(it.fileId), it.crop), rot: it.rot }
      : { x: it.x, y: it.y, w: it.w, h: it.h, rot: 0 },
  [naturalAspect]);
  const boxById = useCallback((b: Board) => {
    const byId = new Map(b.items.map((i) => [i.id, i]));
    return (itemId: string) => { const it = byId.get(itemId); return it ? boxOf(it) : null; };
  }, [boxOf]);

  const fitAll = useCallback((b: Board): ZoomState => {
    const el = canvasRef.current;
    const boxes = b.items.map(boxOf);
    if (!el || boxes.length === 0) return { x: el ? el.clientWidth / 2 : 0, y: el ? el.clientHeight / 2 : 0, zoom: 1 };
    const bbs = boxes.map(aabb);
    const minX = Math.min(...bbs.map((r) => r.x0));
    const minY = Math.min(...bbs.map((r) => r.y0));
    const maxX = Math.max(...bbs.map((r) => r.x1));
    const maxY = Math.max(...bbs.map((r) => r.y1));
    const pad = 48;
    const z = Math.max(BOARD_ZOOM.min, Math.min(2, (el.clientWidth - pad * 2) / Math.max(1, maxX - minX), (el.clientHeight - pad * 2) / Math.max(1, maxY - minY)));
    return { zoom: z, x: (el.clientWidth - (maxX - minX) * z) / 2 - minX * z, y: (el.clientHeight - (maxY - minY) * z) / 2 - minY * z };
  }, [boxOf]);

  // first view: this device's last view of the board, else frame the content
  useEffect(() => {
    if (viewRef.current || !board || (fileIds.length > 0 && !filesQ.data)) return;
    const v = readView(name) ?? fitAll(board);
    viewRef.current = v;
    setViewState(v);
  }, [board, fileIds.length, filesQ.data, fitAll, name]);

  // ---- coordinates
  const toWorld = (clientX: number, clientY: number): Pt => {
    const r = canvasRef.current!.getBoundingClientRect();
    const v = viewRef.current!;
    return { x: (clientX - r.left - v.x) / v.zoom, y: (clientY - r.top - v.y) / v.zoom };
  };
  const relCanvas = (clientX: number, clientY: number): Pt => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  };
  const itemAt = (clientX: number, clientY: number, skip?: string): string | null => {
    for (const el of document.elementsFromPoint(clientX, clientY)) {
      const id = (el as HTMLElement).closest?.<HTMLElement>("[data-item]")?.dataset.item;
      if (id && id !== skip) return id;
    }
    return null;
  };

  // ---- wheel zoom (native: React's onWheel is passive). Mounted once the view exists.
  const hasView = view !== null;
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement).closest(".board-pane, .board-toolbar, textarea")) return;
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const p = relCanvas(e.clientX, e.clientY);
      setView((v) => zoomAt(v, p, Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)), BOARD_ZOOM));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [setView, hasView]);

  const zoomBy = (factor: number) => {
    const el = canvasRef.current;
    if (el) setView((v) => zoomAt(v, { x: el.clientWidth / 2, y: el.clientHeight / 2 }, factor, BOARD_ZOOM));
  };

  // ---- selection helpers
  const selImages = (b: Board) => b.items.filter((i): i is ImageItem => i.kind === "image" && selected.has(i.id));
  const selTexts = (b: Board) => b.items.filter((i): i is TextItem => i.kind === "text" && selected.has(i.id));
  const selPalettes = (b: Board) => b.items.filter((i): i is PaletteItem => i.kind === "palette" && selected.has(i.id));
  const selItems = (b: Board) => b.items.filter((i) => selected.has(i.id));
  const selArrows = (b: Board) => b.arrows.filter((a) => selected.has(a.id));
  const mapSel = <T extends BoardItem>(b: Board, kind: T["kind"], fn: (i: T) => T): Board => ({
    ...b,
    items: b.items.map((i) => (i.kind === kind && selected.has(i.id) ? fn(i as T) : i)),
  });

  // ---- study tools (per image)
  const studyState = (b: Board) => {
    const imgs = selImages(b);
    const first = imgs[0];
    const st = (i: ImageItem) => i.study ?? NO_STUDY;
    return {
      flip: imgs.length > 0 && imgs.every((i) => i.flipX),
      gray: imgs.length > 0 && imgs.every((i) => st(i).gray),
      blur: imgs.length > 0 && imgs.every((i) => st(i).blur),
      value: first ? st(first).value : 0,
      grid: first ? st(first).grid : ("off" as const),
    };
  };
  const setStudy = (patch: (s: ReturnType<typeof studyState>) => Partial<BoardStudy & { flip: boolean }>) =>
    apply((b) => {
      const p = patch(studyState(b));
      return mapSel<ImageItem>(b, "image", (i) => {
        const { flip, ...study } = p;
        return { ...i, ...(flip !== undefined ? { flipX: flip } : {}), study: { ...(i.study ?? NO_STUDY), ...study } };
      });
    });
  const study = {
    flip: () => setStudy((s) => ({ flip: !s.flip })),
    gray: () => setStudy((s) => ({ gray: !s.gray })),
    blur: () => setStudy((s) => ({ blur: !s.blur })),
    value: () => setStudy((s) => ({ value: VALUE_STEPS[(VALUE_STEPS.indexOf(s.value) + 1) % VALUE_STEPS.length] })),
    grid: () => setStudy((s) => ({ grid: GRID_MODES[(GRID_MODES.indexOf(s.grid) + 1) % GRID_MODES.length] })),
  };

  // ---- crop helpers
  const toggleCrop = () => {
    const b = doc.current.current;
    if (!b) return;
    if (croppingId) { setCroppingId(null); return; }
    const imgs = selImages(b);
    if (imgs.length === 1 && selected.size === 1) setCroppingId(imgs[0]!.id);
  };
  const resetSelectedCrop = () => {
    apply((b) =>
      mapSel<ImageItem>(b, "image", (i) => {
        if (!i.crop) return i;
        const r = resetCropBox(boxOf(i), naturalAspect(i.fileId), i.flipX, i.crop);
        return { ...i, x: r.x, y: r.y, w: r.w, crop: undefined };
      }),
    );
  };

  // ---- layout helpers (align, distribute, match size, auto-pack)
  const toLayoutEntries = (items: BoardItem[]): LayoutEntry[] =>
    items.map((i) => ({
      id: i.id,
      box: boxOf(i),
      aspect: i.kind === "image" ? imageAspect(naturalAspect(i.fileId), i.crop) : undefined,
    }));

  const applyPositions = (moves: Map<string, Pt>) => {
    if (moves.size === 0) return;
    apply((b) => ({
      ...b,
      items: b.items.map((i) => {
        const p = moves.get(i.id);
        return p ? { ...i, x: p.x, y: p.y } : i;
      }),
    }));
  };
  const applyRects = (rects: Map<string, { x: number; y: number; w: number; h: number }>) => {
    if (rects.size === 0) return;
    apply((b) => ({
      ...b,
      items: b.items.map((i) => {
        const r = rects.get(i.id);
        if (!r) return i;
        return i.kind === "image" ? { ...i, x: r.x, y: r.y, w: r.w } : { ...i, x: r.x, y: r.y, w: r.w, h: r.h };
      }),
    }));
  };
  const runAlign = (mode: AlignMode) => {
    const b = doc.current.current;
    if (!b) return;
    applyPositions(alignItems(toLayoutEntries(selItems(b)), mode));
  };
  const runDistribute = (axis: "x" | "y") => {
    const b = doc.current.current;
    if (!b) return;
    applyPositions(distributeItems(toLayoutEntries(selItems(b)), axis));
  };
  const runMatchSize = (dim: "width" | "height") => {
    const b = doc.current.current;
    if (!b) return;
    applyRects(matchItemSize(toLayoutEntries(selItems(b)), dim));
  };
  const runPack = (onlySelected?: boolean) => {
    const b = doc.current.current;
    if (!b) return;
    const sel = selItems(b);
    const targets = onlySelected ?? sel.length >= 2 ? sel : b.items;
    if (targets.length < 2) return;
    applyRects(packItems(toLayoutEntries(targets), BOARD_GAP));
  };

  // ---- palette helpers
  const addPaletteItem = (pal: { name: string; colors: string[] }, at?: { x: number; y: number; w?: number }) => {
    const el = canvasRef.current;
    let x = at?.x ?? 0;
    let y = at?.y ?? 0;
    const w = at?.w ?? Math.max(320, pal.colors.length * 88);
    const h = 112;
    if (!at && el && viewRef.current) {
      const c = toWorld(el.getBoundingClientRect().left + el.clientWidth / 2, el.getBoundingClientRect().top + el.clientHeight / 2);
      x = c.x - w / 2;
      y = c.y - h / 2;
    }
    const item: PaletteItem = {
      kind: "palette",
      id: uid(),
      x,
      y,
      w,
      h,
      name: pal.name,
      colors: pal.colors,
      layout: "horizontal",
      showHex: true,
    };
    apply((b) => ({ ...b, items: [...b.items, item] }));
    setSelected(new Set([item.id]));
  };

  const extractSelectionPalette = () => {
    const b = doc.current.current;
    if (!b) return;
    const imgs = selImages(b);
    const ids = [...new Set(imgs.map((i) => i.fileId))];
    if (!ids.length) return;
    const bb = unionAabb(imgs.map((i) => aabb(boxOf(i))));
    extractManyM.mutate(
      { fileIds: ids, n: 5 },
      {
        onSuccess: (colors) => {
          addPaletteItem(
            { name: imgs.length === 1 ? "" : `${name} palette`, colors },
            { x: bb.x0, y: bb.y1 + 20, w: Math.max(320, Math.min(800, bb.x1 - bb.x0)) },
          );
          notify({ message: "Extracted palette onto board." });
        },
        onError: () => notify({ message: "Could not extract colors from selection.", error: true }),
      },
    );
  };

  // ---- item operations
  const removeSelected = () => {
    setCroppingId(null);
    apply((b) => {
      const boxes = boxById(b);
      // arrows attached to a removed item keep their drawn position as a free end
      const arrows = b.arrows.filter((a) => !selected.has(a.id)).map((a) => {
        const hit = ("item" in a.from && selected.has(a.from.item)) || ("item" in a.to && selected.has(a.to.item));
        if (!hit) return a;
        const r = resolveArrow(a, boxes, 0);
        if (!r) return a;
        return {
          ...a,
          from: "item" in a.from && selected.has(a.from.item) ? r.from : a.from,
          to: "item" in a.to && selected.has(a.to.item) ? r.to : a.to,
        };
      });
      return { ...b, items: b.items.filter((i) => !selected.has(i.id)), arrows };
    });
    setSelected(new Set());
  };
  /** images ask first; text/palettes/arrows alone are one undo away */
  const requestRemove = () => {
    if (board && selImages(board).length > 0) setConfirmRemove(true);
    else removeSelected();
  };
  const toFront = () => apply((b) => ({ ...b, items: [...b.items.filter((i) => !selected.has(i.id)), ...b.items.filter((i) => selected.has(i.id))] }));
  const toBack = () => apply((b) => ({ ...b, items: [...b.items.filter((i) => selected.has(i.id)), ...b.items.filter((i) => !selected.has(i.id))] }));
  /** copies keep their study view, crop, rotation and flip, so one image can be studied several ways side by side */
  const duplicateSelected = () => {
    const b0 = doc.current.current;
    if (!b0) return;
    const off = 32 / (viewRef.current?.zoom ?? 1); // a fixed on-screen nudge
    const copies = b0.items.filter((i) => selected.has(i.id)).map((i) => ({ ...i, id: uid(), x: i.x + off, y: i.y + off }));
    if (!copies.length) return;
    apply((b) => ({ ...b, items: [...b.items, ...copies] }));
    setSelected(new Set(copies.map((c) => c.id)));
  };
  const resetRotation = () => apply((b) => mapSel<ImageItem>(b, "image", (i) => ({ ...i, rot: 0 })));
  const patchTexts = (patch: Partial<TextItem>) => apply((b) => mapSel<TextItem>(b, "text", (i) => ({ ...i, ...patch })));
  const patchPalettes = (patch: Partial<PaletteItem>) => apply((b) => mapSel<PaletteItem>(b, "palette", (i) => ({ ...i, ...patch })));
  const patchArrows = (patch: Partial<Arrow>) => apply((b) => ({ ...b, arrows: b.arrows.map((a) => (selected.has(a.id) ? { ...a, ...patch } : a)) }));

  const addSuggested = useRef(0);
  const addImageAtCentre = (fileId: string) => {
    const el = canvasRef.current;
    if (!el || !viewRef.current) return;
    const c = toWorld(el.getBoundingClientRect().left + el.clientWidth / 2, el.getBoundingClientRect().top + el.clientHeight / 2);
    const jitter = (addSuggested.current++ % 6) * 28;
    const w = BOARD_ITEM_WIDTH * 0.75;
    apply((b) => ({
      ...b,
      items: [...b.items, { kind: "image", id: uid(), fileId, x: c.x - w / 2 + jitter, y: c.y - (w * naturalAspect(fileId)) / 2 + jitter, w, rot: 0, flipX: false }],
    }));
  };

  // ---- board-level actions (PNG export, queue, bulk tag, session)
  const targetImageFileIds = (b: Board): { ids: string[]; fromSel: boolean } => {
    const selIds = [...new Set(selImages(b).map((i) => i.fileId))];
    if (selIds.length > 0) return { ids: selIds, fromSel: true };
    return { ids: [...new Set(b.items.flatMap((i) => (i.kind === "image" ? [i.fileId] : [])))], fromSel: false };
  };

  const handleExportPng = async (onlySelected = false) => {
    const b = doc.current.current;
    if (!b || exporting) return;
    setExporting(true);
    try {
      const subset = onlySelected && selected.size > 0 ? selected : undefined;
      const ok = await exportBoardPng(
        subset ? `${name}-selection` : name,
        b,
        boxOf,
        (fid) => meta.get(fid)?.mediaType === "image",
        subset,
      );
      notify(ok ? { message: "Exported board PNG." } : { message: "Nothing to export.", error: true });
    } catch {
      notify({ message: "Could not export board PNG.", error: true });
    } finally {
      setExporting(false);
    }
  };

  const handleSendToQueue = () => {
    const b = doc.current.current;
    if (!b) return;
    const { ids } = targetImageFileIds(b);
    if (!ids.length) return;
    const existing = queueQ.data ?? [];
    const existingSet = new Set(existing);
    const fresh = ids.filter((id) => !existingSet.has(id));
    if (!fresh.length) {
      notify({ message: "All images are already in the queue." });
      return;
    }
    setQueue.mutate(
      { fileIds: [...existing, ...fresh] },
      {
        onSuccess: () => notify({ message: `Added ${fresh.length} image${fresh.length === 1 ? "" : "s"} to the queue.` }),
      },
    );
  };

  const startBoardSession = (opts: { seconds: number | null; autoScroll: boolean; shuffle: boolean; onlySelected: boolean }) => {
    const b = doc.current.current;
    if (!b) return;
    const pool = opts.onlySelected
      ? [...new Set(selImages(b).map((i) => i.fileId))]
      : [...new Set(b.items.flatMap((i) => (i.kind === "image" ? [i.fileId] : [])))];
    if (!pool.length) return;
    const ordered = opts.shuffle ? shuffleIds(pool) : pool;
    const blockTag = `Board: ${name}`;
    const template: SessionTemplate = {
      name: blockTag,
      avoidRecent: 0,
      blocks: [{ kind: "images", tag: blockTag, count: ordered.length, seconds: opts.seconds, autoScroll: opts.autoScroll }],
    };
    const entry: HistoryEntry = {
      date: new Date().toISOString(),
      blocks: [{ kind: "images", tag: blockTag, fileIds: ordered, seconds: opts.seconds, autoScroll: opts.autoScroll }],
    };
    setSessionDialog(false);
    setActiveSession({ template, entry });
  };

  // ---- text editing
  const startEdit = (id: string, created = false) => {
    begin();
    editingCreated.current = created;
    setEditing(id);
    setSelected(new Set([id]));
  };
  const finishEdit = (measuredH?: number) => {
    const id = editingRef.current;
    if (!id) return;
    setEditing(null);
    const it = doc.current.current?.items.find((i) => i.id === id);
    if (it?.kind === "text" && !it.text.trim()) {
      if (editingCreated.current) { cancel(); setSelected(new Set()); return; }
      apply((b) => ({ ...b, items: b.items.filter((i) => i.id !== id) }), false);
      setSelected(new Set());
    } else if (it?.kind === "text" && measuredH && measuredH > it.h + 1) {
      apply((b) => ({ ...b, items: b.items.map((i) => (i.id === id && i.kind === "text" ? { ...i, h: measuredH } : i)) }), false);
    }
    end();
  };
  const createText = (p: Pt) => {
    const t: TextItem = { kind: "text", id: uid(), x: p.x, y: p.y, w: 280, h: 72, text: "", size: "m", color: "fg", bg: "card", align: "left" };
    begin();
    apply((b) => ({ ...b, items: [...b.items, t] }), false);
    editingCreated.current = true;
    setEditing(t.id);
    setSelected(new Set([t.id]));
    setTool("select");
  };

  // ---- viewer
  const openViewer = (ids: string[], fileId: string) => {
    // (metadata may still be loading: fall back to a bare summary)
    const list: FileSummary[] = [...new Set(ids)].map(
      (id) => meta.get(id) ?? { id, mediaType: "image", width: null, height: null, duration: null, mtime: 0 },
    );
    publishViewerList({ items: list, loadMore: null, hasMore: false });
    setViewer(fileId);
  };
  const closeViewer = () => {
    setViewer(null);
    const p = new URLSearchParams(window.location.search);
    p.delete("v");
    window.history.replaceState(null, "", `${window.location.pathname}${p.size ? `?${p.toString()}` : ""}`);
  };

  // ---- keyboard
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyRef.current = (e) => {
    if (e.defaultPrevented || isTypingTarget(e.target) || overlayOpen() || !board || !viewRef.current) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && !e.altKey) {
      if (k === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((k === "z" && e.shiftKey) || k === "y") { e.preventDefault(); redo(); }
      else if (k === "a") { e.preventDefault(); setSelected(new Set([...board.items.map((i) => i.id), ...board.arrows.map((a) => a.id)])); }
      else if (k === "d" && !e.shiftKey && selected.size > 0) { e.preventDefault(); duplicateSelected(); }
      return;
    }
    if (e.altKey) return;
    if (e.key === " ") { e.preventDefault(); setSpaceDown(true); return; }
    if (croppingId && (e.key === "Escape" || e.key === "Enter" || (k === "c" && !e.shiftKey))) {
      e.preventDefault();
      setCroppingId(null);
      return;
    }
    if (e.key === "Escape") { if (tool !== "select") setTool("select"); else setSelected(new Set()); return; }
    if (k === "a" && !e.shiftKey) { setTool((t) => (t === "arrow" ? "select" : "arrow")); return; }
    const action = matchViewerShortcut(e);
    if (action === "resetZoom") { setView(fitAll(board)); return; }
    if (selected.size === 0) return;
    if (k === "c" && !e.shiftKey && selected.size === 1 && selImages(board).length === 1) {
      e.preventDefault();
      toggleCrop();
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); requestRemove(); }
    else if (e.key === "Enter") {
      const texts = selTexts(board);
      if (texts.length === 1) { e.preventDefault(); startEdit(texts[0]!.id); }
    }
    else if (e.key === "]") toFront();
    else if (e.key === "[") toBack();
    else if (selImages(board).length > 0 && action && action in study) study[action as keyof typeof study]();
  };
  useEffect(() => {
    const down = (e: KeyboardEvent) => keyRef.current(e);
    const up = (e: KeyboardEvent) => { if (e.key === " ") setSpaceDown(false); };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); };
  }, []);

  // ---- pointer gestures
  const onPointerDown = (e: React.PointerEvent) => {
    if (!board || !viewRef.current || e.button === 2) return;
    // a resize handle of the box being edited keeps the edit going (its mousedown
    // is prevented, so the textarea keeps focus)
    const editHandle = editingRef.current && (e.target as HTMLElement).closest(`[data-item="${editingRef.current}"] [data-handle]`);
    if (editingRef.current && !editHandle) finishEdit(document.querySelector<HTMLElement>(".board-text.editing")?.offsetHeight);
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      // a second finger turns whatever was happening into a pinch
      if (gesture.current && gesture.current.kind !== "pan") end();
      setMarquee(null);
      setGuides([]);
      const [a, b] = [...pointers.current.values()] as [Pt, Pt];
      gesture.current = { kind: "pinch", dist: Math.hypot(a.x - b.x, a.y - b.y), mid: relCanvas((a.x + b.x) / 2, (a.y + b.y) / 2), view: viewRef.current };
      return;
    }
    if (pointers.current.size > 2) return;
    const target = e.target as HTMLElement;
    const world = toWorld(e.clientX, e.clientY);

    // middle button / space / a finger on touch screens pans (one-finger drag on
    // empty space would otherwise be a marquee)
    // dblclick only fires for the primary button, so detect a middle double-click by hand
    if (e.button === 1) {
      const last = lastMiddle.current;
      lastMiddle.current = { t: e.timeStamp, x: e.clientX, y: e.clientY };
      if (last && e.timeStamp - last.t < 400 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 6) {
        lastMiddle.current = null;
        gesture.current = null;
        setView(fitAll(board));
        return;
      }
    }
    if (spaceDown || e.button === 1) {
      gesture.current = { kind: "pan", sx: e.clientX, sy: e.clientY, view: viewRef.current, moved: true };
      return;
    }

    // While mobile UI is hidden, single touch drags pan and single touch taps reveal the UI.
    if (e.pointerType === "touch" && uiHidden) {
      gesture.current = { kind: "pan", sx: e.clientX, sy: e.clientY, view: viewRef.current, moved: false, tapReveal: true };
      return;
    }

    // active crop mode: dragging a crop handle edits crop; clicking elsewhere exits crop
    if (croppingId) {
      const cropHandle = target.closest<HTMLElement>("[data-crop-handle]")?.dataset.cropHandle as CropHandle | undefined;
      if (cropHandle) {
        const cropItem = board.items.find((i): i is ImageItem => i.id === croppingId && i.kind === "image");
        if (cropItem) {
          begin();
          gesture.current = {
            kind: "crop",
            id: cropItem.id,
            handle: cropHandle,
            startBox: boxOf(cropItem),
            startCrop: cropItem.crop,
            naturalAspect: naturalAspect(cropItem.fileId),
            flipX: cropItem.flipX,
          };
          return;
        }
      }
      const onCroppingItem = target.closest<HTMLElement>(`[data-item="${croppingId}"]`);
      if (onCroppingItem) return; // keep crop mode active without moving the tile
      setCroppingId(null);
    }

    if (tool === "text") { createText(world); return; }
    if (tool === "arrow") {
      const on = itemAt(e.clientX, e.clientY);
      const a: Arrow = { id: uid(), from: on ? { item: on } : world, to: world, color: "fg", width: "m", heads: "end", dashed: false };
      begin();
      apply((b) => ({ ...b, arrows: [...b.arrows, a] }), false);
      setSelected(new Set([a.id]));
      gesture.current = { kind: "arrow-end", id: a.id, end: "to", created: true };
      return;
    }

    const endHandle = target.closest<SVGElement>("[data-arrow-end]");
    if (endHandle) {
      begin();
      gesture.current = { kind: "arrow-end", id: endHandle.dataset.arrow!, end: endHandle.dataset.arrowEnd as "from" | "to", created: false };
      return;
    }
    const itemEl = target.closest<HTMLElement>("[data-item]");
    const arrowId = target.closest<SVGElement>("[data-arrow]")?.dataset.arrow;
    const id = itemEl?.dataset.item ?? arrowId;
    pressedItem.current = itemEl?.dataset.item ?? null;
    if (!id) {
      if (e.pointerType === "touch") {
        gesture.current = { kind: "pan", sx: e.clientX, sy: e.clientY, view: viewRef.current, moved: false, tapEmpty: true };
        return;
      }
      const base = e.shiftKey ? new Set(selected) : new Set<string>();
      setSelected(base);
      gesture.current = { kind: "marquee", start: relCanvas(e.clientX, e.clientY), base };
      return;
    }
    const item = board.items.find((i) => i.id === id);
    const handle = target.closest<HTMLElement>("[data-handle]")?.dataset.handle;
    if (item && handle === "rotate" && item.kind === "image") {
      const r = itemEl!.getBoundingClientRect();
      begin();
      gesture.current = { kind: "rotate", id, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      return;
    }
    if (item && handle) {
      // text boxes can render taller than their stored height (content grows them)
      const box = item.kind === "text" ? { ...boxOf(item), h: Math.max(item.h, itemEl!.offsetHeight) } : boxOf(item);
      const inEdit = editingRef.current === id;
      if (!inEdit) begin();
      const lockedAspect = item.kind === "image" ? imageAspect(naturalAspect(item.fileId), item.crop) : undefined;
      gesture.current = { kind: "resize", id, corner: handle as Corner, box, aspect: lockedAspect, inEdit };
      return;
    }
    // Touch: an unselected item must be tapped to select first; dragging starts a canvas pan.
    if (e.pointerType === "touch" && !selected.has(id)) {
      gesture.current = { kind: "pan", sx: e.clientX, sy: e.clientY, view: viewRef.current, moved: false, tapItemId: id };
      return;
    }
    const additive = e.shiftKey || (e.pointerType === "touch" && multiSelect);
    let next = selected;
    let deselectOnTap: string | undefined;
    if (additive) {
      if (e.pointerType === "touch" && selected.has(id)) {
        deselectOnTap = id;
      } else {
        next = new Set(selected);
        if (next.has(id)) next.delete(id); else next.add(id);
      }
    } else if (!selected.has(id)) {
      next = new Set([id]);
    }
    setSelected(next);
    begin();
    gesture.current = {
      kind: "move",
      sx: e.clientX,
      sy: e.clientY,
      moved: false,
      link: target.closest("a")?.getAttribute("href") ?? undefined,
      copyHex: target.closest<HTMLElement>("[data-swatch]")?.dataset.swatch,
      collapseTo: !additive && next.size > 1 ? id : undefined,
      deselectOnTap,
      items: new Map(board.items.filter((i) => next.has(i.id)).map((i) => [i.id, { x: i.x, y: i.y }])),
      arrows: new Map(board.arrows.filter((a) => next.has(a.id)).map((a) => [a.id, { from: a.from, to: a.to }])),
    };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    const v = viewRef.current;
    if (!g || !v) return;
    switch (g.kind) {
      case "marquee": {
        const p = relCanvas(e.clientX, e.clientY);
        const rect = { x: Math.min(g.start.x, p.x), y: Math.min(g.start.y, p.y), w: Math.abs(p.x - g.start.x), h: Math.abs(p.y - g.start.y) };
        setMarquee(rect);
        // world-space rect; items hit by their rotated bounds, arrows by either end
        const a = { x: (rect.x - v.x) / v.zoom, y: (rect.y - v.y) / v.zoom };
        const b = { x: (rect.x + rect.w - v.x) / v.zoom, y: (rect.y + rect.h - v.y) / v.zoom };
        const inRect = (q: Pt) => q.x >= a.x && q.x <= b.x && q.y >= a.y && q.y <= b.y;
        const cur = doc.current.current!;
        const next = new Set(g.base);
        for (const it of cur.items) {
          const bb = aabb(boxOf(it));
          if (bb.x1 >= a.x && bb.x0 <= b.x && bb.y1 >= a.y && bb.y0 <= b.y) next.add(it.id);
        }
        const boxes = boxById(cur);
        for (const ar of cur.arrows) {
          const r = resolveArrow(ar, boxes);
          if (r && (inRect(r.from) || inRect(r.to))) next.add(ar.id);
        }
        setSelected(next);
        break;
      }
      case "pan":
        if (!g.moved && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < 6) break;
        g.moved = true;
        setView({ ...g.view, x: g.view.x + e.clientX - g.sx, y: g.view.y + e.clientY - g.sy });
        break;
      case "pinch": {
        const [a, b] = [...pointers.current.values()] as [Pt, Pt | undefined];
        if (!b) break;
        const mid = relCanvas((a.x + b.x) / 2, (a.y + b.y) / 2);
        const z = zoomAt(g.view, g.mid, Math.hypot(a.x - b.x, a.y - b.y) / g.dist, BOARD_ZOOM);
        setView({ zoom: z.zoom, x: z.x + mid.x - g.mid.x, y: z.y + mid.y - g.mid.y });
        break;
      }
      case "move": {
        let dx = (e.clientX - g.sx) / v.zoom;
        let dy = (e.clientY - g.sy) / v.zoom;
        if (!g.moved && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < 3) break;
        g.moved = true;
        const cur = doc.current.current!;
        if (snapOn && !e.altKey && g.items.size > 0) {
          const movingBoxes = cur.items
            .filter((i) => g.items.has(i.id))
            .map((i) => {
              const s = g.items.get(i.id)!;
              const b0 = boxOf(i);
              return aabb({ ...b0, x: s.x + dx, y: s.y + dy });
            });
          const others = cur.items.filter((i) => !g.items.has(i.id)).map((i) => aabb(boxOf(i)));
          const s = snapMove(unionAabb(movingBoxes), others, SNAP_SCREEN_PX / v.zoom);
          dx += s.dx;
          dy += s.dy;
          setGuides(s.guides);
        } else {
          setGuides([]);
        }
        const shift = (endPt: ArrowEnd): ArrowEnd => ("item" in endPt ? endPt : { x: endPt.x + dx, y: endPt.y + dy });
        apply((b) => ({
          ...b,
          items: b.items.map((i) => {
            const s = g.items.get(i.id);
            return s ? { ...i, x: s.x + dx, y: s.y + dy } : i;
          }),
          arrows: b.arrows.map((a) => {
            const s = g.arrows.get(a.id);
            return s ? { ...a, from: shift(s.from), to: shift(s.to) } : a;
          }),
        }), false);
        break;
      }
      case "resize": {
        const raw = cornerResize(g.box, g.corner, toWorld(e.clientX, e.clientY), g.aspect);
        let r = raw;
        const cur = doc.current.current!;
        if (snapOn && !e.altKey) {
          const others = cur.items.filter((i) => i.id !== g.id).map((i) => aabb(boxOf(i)));
          const s = snapResize(g.box, g.corner, raw, g.aspect, others, SNAP_SCREEN_PX / v.zoom);
          r = s.box;
          setGuides(s.guides);
        } else {
          setGuides([]);
        }
        apply((b) => ({
          ...b,
          items: b.items.map((i) => (i.id !== g.id ? i : i.kind === "image" ? { ...i, x: r.x, y: r.y, w: r.w } : { ...i, ...r })),
        }), false);
        break;
      }
      case "crop": {
        const res = cropHandleDrag(g.startBox, g.naturalAspect, g.flipX, g.startCrop, g.handle, toWorld(e.clientX, e.clientY));
        apply((b) => ({
          ...b,
          items: b.items.map((i) => (i.id === g.id && i.kind === "image" ? { ...i, x: res.x, y: res.y, w: res.w, crop: res.crop } : i)),
        }), false);
        break;
      }
      case "rotate": {
        let deg = (Math.atan2(e.clientY - g.cy, e.clientX - g.cx) * 180) / Math.PI + 90;
        if (e.shiftKey) deg = Math.round(deg / 15) * 15;
        deg = ((deg % 360) + 360) % 360;
        apply((b) => ({ ...b, items: b.items.map((i) => (i.id === g.id && i.kind === "image" ? { ...i, rot: deg } : i)) }), false);
        break;
      }
      case "arrow-end": {
        const p = toWorld(e.clientX, e.clientY);
        apply((b) => ({ ...b, arrows: b.arrows.map((a) => (a.id === g.id ? { ...a, [g.end]: p } : a)) }), false);
        break;
      }
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    if (g?.kind === "pinch") {
      if (pointers.current.size === 1 && viewRef.current) {
        // lifting one finger of a pinch continues as a pan from the remaining one
        const [p] = [...pointers.current.values()] as [Pt];
        gesture.current = { kind: "pan", sx: p.x, sy: p.y, view: viewRef.current, moved: true };
      } else if (pointers.current.size === 0) gesture.current = null;
      return;
    }
    if (pointers.current.size > 0) return;
    gesture.current = null;
    setGuides([]);
    if (!g) return;
    if (g.kind === "pan") {
      if (!g.moved && e.type === "pointerup") {
        if (g.tapReveal) {
          setUiHidden(false);
        } else if (g.tapItemId) {
          const tid = g.tapItemId;
          setSelected((cur) => {
            if (multiSelect) {
              const next = new Set(cur);
              next.add(tid);
              return next;
            }
            return new Set([tid]);
          });
        } else if (g.tapEmpty) {
          if (selected.size > 0) {
            setSelected(new Set());
          } else {
            setMenu(null);
            setActionsMenu(null);
            setUiHidden(true);
          }
        }
      }
      return;
    }
    if (g.kind === "arrow-end") {
      const b = doc.current.current!;
      const a = b.arrows.find((x) => x.id === g.id);
      const otherEnd = a?.[g.end === "to" ? "from" : "to"];
      const on = itemAt(e.clientX, e.clientY);
      if (a && on && !(otherEnd && "item" in otherEnd && otherEnd.item === on)) {
        apply((bd) => ({ ...bd, arrows: bd.arrows.map((x) => (x.id === g.id ? { ...x, [g.end]: { item: on } } : x)) }), false);
      }
      const r = a && resolveArrow(doc.current.current!.arrows.find((x) => x.id === g.id)!, boxById(doc.current.current!), 0);
      if (g.created && r && Math.hypot(r.to.x - r.from.x, r.to.y - r.from.y) * (viewRef.current?.zoom ?? 1) < 10) {
        cancel(); // a click with the arrow tool, not a drag
        setSelected(new Set());
      } else end();
      setTool("select");
      return;
    }
    if (g.kind === "move" && !g.moved && g.link) window.open(g.link, "_blank", "noopener,noreferrer");
    if (g.kind === "move" && !g.moved && g.copyHex) {
      const hex = g.copyHex;
      void copyText(hex).then((ok) =>
        notify(ok ? { message: `Copied ${hex.toUpperCase()}` } : { message: "Could not copy hex.", error: true }),
      );
    }
    if (g.kind === "move" && !g.moved && g.deselectOnTap) {
      const drop = g.deselectOnTap;
      setSelected((cur) => {
        const next = new Set(cur);
        next.delete(drop);
        return next;
      });
    } else if (g.kind === "move" && !g.moved && g.collapseTo) {
      setSelected(new Set([g.collapseTo]));
    }
    if (g.kind === "marquee") { setMarquee(null); return; }
    if (g.kind === "resize" && g.inEdit) return; // the edit's own undo step covers it
    end();
  };

  // ---- render
  if (doc.query.isError) {
    return <div role="alert" className="state-message m-auto">Could not load this board. <button className="btn" onClick={() => void doc.query.refetch()}>Try again</button></div>;
  }
  if (!board) return <p role="status" className="state-message m-auto">Loading board…</p>;

  const v = view ?? { x: 0, y: 0, zoom: 1 };
  const single = selected.size === 1;
  const imagesSel = selImages(board);
  const textsSel = selTexts(board);
  const palettesSel = selPalettes(board);
  const itemsSel = selItems(board);
  const arrowsSel = selArrows(board);
  const anyItemsSel = itemsSel.length > 0;
  const imageCount = board.items.filter((i) => i.kind === "image").length;
  const boxes = boxById(board);
  const imageIds = board.items.flatMap((i) => (i.kind === "image" ? [i.fileId] : []));
  const uniqueImageIds = [...new Set(imageIds)];
  const selImageIds = [...new Set(imagesSel.map((i) => i.fileId))];
  const hasCropSel = imagesSel.some((i) => !!i.crop);
  const croppingItem = croppingId ? board.items.find((i): i is ImageItem => i.id === croppingId && i.kind === "image") ?? null : null;

  const menuItems: MenuItem[] = [];
  if (single && imagesSel[0]) {
    menuItems.push({ label: "Open in viewer", onClick: () => openViewer(imageIds, imagesSel[0]!.fileId) });
    menuItems.push({ label: croppingId === imagesSel[0].id ? "Finish crop" : "Crop image", hint: "C", onClick: toggleCrop });
  }
  if (hasCropSel) menuItems.push({ label: "Reset crop", onClick: resetSelectedCrop });
  if (single && textsSel[0]) menuItems.push({ label: "Edit text", hint: "Enter", onClick: () => startEdit(textsSel[0]!.id) });
  if (imagesSel.length) {
    menuItems.push(
      { label: "Extract palette onto board", onClick: extractSelectionPalette },
      { label: "Flip horizontally", hint: "H", onClick: study.flip },
      { label: "Reset rotation", onClick: resetRotation },
    );
  }
  if (itemsSel.length >= 2) {
    menuItems.push(
      "sep",
      { label: "Auto-pack selection", onClick: () => runPack(true) },
      { label: "Match width", onClick: () => runMatchSize("width") },
      { label: "Match height", onClick: () => runMatchSize("height") },
    );
  }
  if (anyItemsSel) {
    if (menuItems.length) menuItems.push("sep");
    const n = itemsSel.length;
    menuItems.push(
      { label: n > 1 ? `Duplicate ${n}` : "Duplicate", hint: "Ctrl+D", onClick: duplicateSelected },
      { label: "Bring to front", hint: "]", onClick: toFront },
      { label: "Send to back", hint: "[", onClick: toBack },
    );
  }
  if (menuItems.length) menuItems.push("sep");
  menuItems.push({ label: selected.size > 1 ? `Remove ${selected.size} from board…` : "Remove from board…", hint: "Del", onClick: requestRemove, danger: true });

  const targetFiles = targetImageFileIds(board);
  const scopeLabel = targetFiles.fromSel ? `${targetFiles.ids.length} selected` : `all ${targetFiles.ids.length}`;
  const headerActions: MenuItem[] = [
    { label: "Pop out", onClick: () => reference.openBoard(name) },
    ...(board.items.length >= 2 ? [{ label: itemsSel.length >= 2 ? "Auto-pack selection" : "Auto-pack board", onClick: () => runPack() }] : []),
    { label: "Pin palette…", onClick: () => setPaletteDialog(true) },
    ...(board.items.length > 0 ? ["sep" as const] : []),
    ...(board.items.length > 0 ? [{ label: exporting ? "Exporting PNG…" : "Export board PNG", onClick: () => void handleExportPng(false) }] : []),
    ...(anyItemsSel && itemsSel.length < board.items.length ? [{ label: `Export ${itemsSel.length} selected as PNG`, onClick: () => void handleExportPng(true) }] : []),
    ...(uniqueImageIds.length > 0
      ? [
          "sep" as const,
          { label: `Start timed session (${uniqueImageIds.length})…`, onClick: () => setSessionDialog(true) },
          { label: `Add ${scopeLabel} to Queue`, onClick: handleSendToQueue },
          { label: `Add tag to ${scopeLabel}…`, onClick: () => setTagPrompt({ mode: "add", fileIds: targetFiles.ids }) },
          { label: `Remove tag from ${scopeLabel}…`, onClick: () => setTagPrompt({ mode: "remove", fileIds: targetFiles.ids }) },
        ]
      : []),
  ];

  const stopUi = {
    onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
    onDoubleClick: (e: React.MouseEvent) => e.stopPropagation(),
  };

  return (
    <div className="board-shell flex min-h-0 flex-1 flex-col" data-board-ui-hidden={uiHidden ? "true" : undefined}>
      <header className="page-header board-page-header">
        <div className="min-w-0 flex-1">
          <h1 className="truncate">{name}</h1>
          <p>{imageCount} image{imageCount === 1 ? "" : "s"} · {doc.saving ? "Saving…" : "Saved"}</p>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <button
            type="button"
            className="btn board-actions-btn"
            aria-label="Board actions"
            title="Board actions: pop out, export PNG, session, queue, bulk tag, auto-pack, palettes"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setActionsMenu({ x: r.left, y: r.bottom + 6 });
            }}
          >
            <Icon name="more" size={16} />
            {!isNarrow && <span>Actions</span>}
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <div
          ref={canvasRef}
          className={`board-canvas tool-${tool}${spaceDown ? " panning" : ""}`}
          style={{ backgroundPosition: `${v.x}px ${v.y}px`, backgroundSize: `${24 * v.zoom}px ${24 * v.zoom}px` }}
          onPointerDownCapture={() => { pressedItem.current = null; }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={(e) => {
            if (croppingId) { setCroppingId(null); return; }
            const id = pressedItem.current;
            const it = id ? board.items.find((i) => i.id === id) : null;
            if (it?.kind === "image") openViewer(imageIds, it.fileId);
            else if (it?.kind === "text") startEdit(it.id);
            else if (!id && !(e.target as Element).closest("[data-arrow]")) createText(toWorld(e.clientX, e.clientY));
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            const t = e.target as Element;
            const id = t.closest<HTMLElement>("[data-item]")?.dataset.item ?? t.closest<SVGElement>("[data-arrow]")?.dataset.arrow;
            if (!id) return;
            if (!selected.has(id)) setSelected(new Set([id]));
            setMenu({ x: e.clientX, y: e.clientY });
          }}
        >
          <StudyFilterDefs />
          {view && (
            <div
              className="board-world"
              style={{ transform: `translate(${v.x}px, ${v.y}px) scale(${v.zoom})`, "--z": 1 / v.zoom, "--zoom": v.zoom } as React.CSSProperties}
            >
              {board.items.map((it) =>
                it.kind === "image" ? (
                  <ImageTile
                    key={it.id}
                    item={it}
                    height={it.w * imageAspect(naturalAspect(it.fileId), it.crop)}
                    selected={selected.has(it.id)}
                    handles={single && selected.has(it.id) && croppingId !== it.id}
                    cropping={croppingId === it.id}
                    full={(it.w / (it.crop?.w ?? 1)) * v.zoom > THUMB_PX && meta.get(it.fileId)?.mediaType === "image"}
                  />
                ) : it.kind === "palette" ? (
                  <PaletteTile
                    key={it.id}
                    item={it}
                    selected={selected.has(it.id)}
                    handles={single && selected.has(it.id)}
                  />
                ) : (
                  <TextTile
                    key={it.id}
                    item={it}
                    selected={selected.has(it.id)}
                    handles={single && selected.has(it.id)}
                    editing={editing === it.id}
                    onText={(text, minH) => apply((b) => ({
                      ...b,
                      items: b.items.map((i) => (i.id === it.id && i.kind === "text" ? { ...i, text, h: Math.max(i.h, minH) } : i)),
                    }), false)}
                    onDone={finishEdit}
                  />
                ),
              )}
              <svg className="board-arrows" aria-hidden="true">
                {board.arrows.map((a) => {
                  const r = resolveArrow(a, boxes);
                  return r ? <ArrowShape key={a.id} arrow={a} from={r.from} to={r.to} selected={selected.has(a.id)} /> : null;
                })}
              </svg>
              {guides.length > 0 && <SnapGuidesLayer guides={guides} />}
            </div>
          )}

          {marquee && (
            <div className="board-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} />
          )}
          {board.items.length === 0 && (
            <div className="state-message board-empty">
              This board is empty. Select images in Search, Browse or Queue and press <kbd>B</kbd>, or double-click here to add text.
            </div>
          )}

          {/* panes (left) and toolbar (right) share one wrapping bar so they never overlap */}
          <div className="board-chrome">
            <div className="board-panes" {...stopUi}>
              {croppingItem && (
                <CropPane hasCrop={!!croppingItem.crop} onReset={resetSelectedCrop} onDone={() => setCroppingId(null)} />
              )}
              {itemsSel.length >= 2 && (
                <LayoutPane
                  count={itemsSel.length}
                  onAlign={runAlign}
                  onDistribute={runDistribute}
                  onMatchSize={runMatchSize}
                  onPack={() => runPack(true)}
                />
              )}
              {imagesSel.length > 0 && (
                <StudyPane
                  state={studyState(board)}
                  canCrop={single && imagesSel.length === 1}
                  cropping={!!croppingId}
                  hasCrop={hasCropSel}
                  onFlip={study.flip}
                  onGray={study.gray}
                  onBlur={study.blur}
                  onValue={study.value}
                  onGrid={study.grid}
                  onCrop={toggleCrop}
                  onResetCrop={resetSelectedCrop}
                />
              )}
              {textsSel[0] && <TextPane text={textsSel[0]} onChange={patchTexts} onEdit={() => startEdit(textsSel[0]!.id)} />}
              {palettesSel[0] && (
                <PalettePane
                  palette={palettesSel[0]}
                  onChange={patchPalettes}
                  onSaveToLibrary={() => {
                    const p = palettesSel[0]!;
                    savePaletteM.mutate({ name: p.name.trim() || `${name} palette`, colors: p.colors, folder: "", overwrite: false });
                  }}
                />
              )}
              {arrowsSel[0] && <ArrowPane arrow={arrowsSel[0]} onChange={patchArrows} />}
            </div>

            <div className="board-toolbar" role="toolbar" aria-label="Board" {...stopUi}>
              <button type="button" title="Undo (Ctrl+Z)" aria-label="Undo" disabled={!doc.canUndo} onClick={undo}><Icon name="undo" /></button>
              <button type="button" title="Redo (Ctrl+Shift+Z)" aria-label="Redo" disabled={!doc.canRedo} onClick={redo}><Icon name="redo" /></button>
              <span className="sep" />
              <button type="button" className={tool === "select" ? "on" : ""} aria-pressed={tool === "select"} title="Select (Esc)" aria-label="Select tool" onClick={() => setTool("select")}><Icon name="cursor" /></button>
              {isNarrow && (
                <button
                  type="button"
                  className={multiSelect ? "on" : ""}
                  aria-pressed={multiSelect}
                  title="Multi-select items by tapping"
                  aria-label="Multi-select mode"
                  onClick={() => { setTool("select"); setMultiSelect((v) => !v); }}
                >
                  <Icon name="check" size={16} />
                </button>
              )}
              <button type="button" className={tool === "text" ? "on" : ""} aria-pressed={tool === "text"} title="Text box (or double-click the board)" aria-label="Text tool" onClick={() => setTool(tool === "text" ? "select" : "text")}><Icon name="text" /></button>
              <button type="button" className={tool === "arrow" ? "on" : ""} aria-pressed={tool === "arrow"} title="Arrow (A) — start or end on an item to attach" aria-label="Arrow tool" onClick={() => setTool(tool === "arrow" ? "select" : "arrow")}><Icon name="arrow" /></button>
              <button type="button" title="Pin a saved or extracted color palette" aria-label="Pin palette" onClick={() => setPaletteDialog(true)}><Icon name="palette" /></button>
              <span className="sep" />
              <button
                type="button"
                className={snapOn ? "on" : ""}
                aria-pressed={snapOn}
                title={snapOn ? "Snapping on (hold Alt while dragging to bypass)" : "Snapping off"}
                aria-label="Toggle snapping"
                onClick={() => setSnapOn((x) => !x)}
              >
                <Icon name="magnet" size={16} />
              </button>
              <button
                type="button"
                disabled={board.items.length < 2}
                title={itemsSel.length >= 2 ? "Auto-pack selected items" : "Auto-pack all items"}
                aria-label="Auto-pack"
                onClick={() => runPack()}
              >
                <Icon name="pack" size={16} />
              </button>
              {selected.size > 0 && (
                <>
                  <span className="sep" />
                  <button
                    type="button"
                    title="Selected item actions"
                    aria-label="Selected item actions"
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setMenu({ x: r.left, y: r.bottom + 6 });
                    }}
                  >
                    <Icon name="more" size={16} />
                  </button>
                  {anyItemsSel && <button type="button" title="Bring to front (])" onClick={toFront}>Front</button>}
                  {anyItemsSel && <button type="button" title="Send to back ([)" onClick={toBack}>Back</button>}
                  <button type="button" className="danger" title="Remove from board (Del)" aria-label="Remove from board" onClick={requestRemove}><Icon name="close" /></button>
                </>
              )}
              <span className="sep" />
              <button type="button" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.25)}>−</button>
              <button type="button" title="Zoom to 100%" onClick={() => {
                const el = canvasRef.current;
                if (el) setView((cur) => zoomAt(cur, { x: el.clientWidth / 2, y: el.clientHeight / 2 }, 1 / cur.zoom, BOARD_ZOOM));
              }}>{Math.round(v.zoom * 100)}%</button>
              <button type="button" aria-label="Zoom in" onClick={() => zoomBy(1.25)}>+</button>
              <button type="button" title="Fit all (0)" onClick={() => setView(fitAll(board))}>Fit</button>
            </div>
          </div>
        </div>

        <BoardSuggestions
          fileIds={fileIds}
          hidden={board.hidden}
          onAdd={addImageAtCentre}
          onHide={(id) => apply((b) => ({ ...b, hidden: [...b.hidden, id] }), false)}
          onOpen={openViewer}
        />
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={menuItems} />}
      {actionsMenu && <ContextMenu x={actionsMenu.x} y={actionsMenu.y} onClose={() => setActionsMenu(null)} items={headerActions} />}
      {paletteDialog && (
        <BoardPaletteDialog
          boardName={name}
          extractFileIds={selImageIds.length > 0 ? selImageIds : uniqueImageIds}
          selectedCount={selImageIds.length}
          onPick={(p) => addPaletteItem(p)}
          onClose={() => setPaletteDialog(false)}
        />
      )}
      {sessionDialog && (
        <BoardSessionDialog
          boardName={name}
          allCount={uniqueImageIds.length}
          selectedCount={selImageIds.length}
          onStart={startBoardSession}
          onClose={() => setSessionDialog(false)}
        />
      )}
      {tagPrompt && (
        <TagPromptDialog
          title={tagPrompt.mode === "add" ? `Add tags to ${tagPrompt.fileIds.length} image${tagPrompt.fileIds.length === 1 ? "" : "s"}` : `Remove tags from ${tagPrompt.fileIds.length} image${tagPrompt.fileIds.length === 1 ? "" : "s"}`}
          label={tagPrompt.mode === "add" ? "Tags to add" : "Tags to remove"}
          confirmLabel={tagPrompt.mode === "add" ? "Add" : "Remove"}
          suggestFor={tagPrompt.mode === "add" ? tagPrompt.fileIds : undefined}
          removeFor={tagPrompt.mode === "remove" ? tagPrompt.fileIds : undefined}
          onSubmit={(tags) => {
            tagEdit.mutate({
              fileIds: tagPrompt.fileIds,
              add: tagPrompt.mode === "add" ? tags : [],
              remove: tagPrompt.mode === "remove" ? tags : [],
            });
          }}
          onClose={() => setTagPrompt(null)}
        />
      )}
      {confirmRemove && (
        <ConfirmDialog
          title="Remove from board"
          body={<>Remove {selected.size === 1 ? "this item" : `${selected.size} items`} from <b>{name}</b>? The images stay in your library, and Undo brings them back.</>}
          confirmLabel="Remove"
          danger
          onConfirm={removeSelected}
          onClose={() => setConfirmRemove(false)}
        />
      )}
      {viewer && <Viewer fileId={viewer} onClose={closeViewer} />}
      {activeSession && (
        <SessionRunner
          template={activeSession.template}
          entry={activeSession.entry}
          recordHistory={false}
          onClose={() => setActiveSession(null)}
        />
      )}
    </div>
  );
}

const CORNERS: Corner[] = ["nw", "ne", "sw", "se"];
const CROP_HANDLES: CropHandle[] = ["nw", "ne", "sw", "se", "n", "s", "e", "w"];

function Handles({ rotate }: { rotate: boolean }) {
  return (
    <>
      {/* preventDefault on mousedown: resizing a box mid-edit mustn't blur its textarea */}
      {CORNERS.map((c) => <div key={c} data-handle={c} className={`board-handle corner ${c}`} aria-hidden="true" onMouseDown={(e) => e.preventDefault()} />)}
      {rotate && <div data-handle="rotate" className="board-handle rotate" aria-hidden="true" />}
    </>
  );
}

function CropHandles() {
  return (
    <>
      {CROP_HANDLES.map((h) => (
        <div
          key={h}
          data-crop-handle={h}
          className={`board-crop-handle ${h.length === 2 ? "corner " : ""}${h}`}
          aria-hidden="true"
        />
      ))}
    </>
  );
}

function SnapGuidesLayer({ guides }: { guides: SnapGuide[] }) {
  return (
    <svg className="board-guides" aria-hidden="true">
      {guides.map((g, idx) => {
        if (g.kind === "line") {
          return g.axis === "x" ? (
            <line key={idx} className="board-guide-line" x1={g.pos} y1={g.from} x2={g.pos} y2={g.to} />
          ) : (
            <line key={idx} className="board-guide-line" x1={g.from} y1={g.pos} x2={g.to} y2={g.pos} />
          );
        }
        const label = `${Math.round(g.value)}`;
        return (
          <g key={idx}>
            {g.boxes.map((bb, bi) => {
              if (g.axis === "w") {
                const y = bb.y1 + 10;
                return (
                  <g key={bi}>
                    <line className="board-guide-size" x1={bb.x0} y1={y} x2={bb.x1} y2={y} />
                    <line className="board-guide-cap" x1={bb.x0} y1={y - 5} x2={bb.x0} y2={y + 5} />
                    <line className="board-guide-cap" x1={bb.x1} y1={y - 5} x2={bb.x1} y2={y + 5} />
                    {bi === 0 && (
                      <text className="board-guide-label" x={(bb.x0 + bb.x1) / 2} y={y + 14} textAnchor="middle">
                        w {label}
                      </text>
                    )}
                  </g>
                );
              }
              const x = bb.x1 + 10;
              return (
                <g key={bi}>
                  <line className="board-guide-size" x1={x} y1={bb.y0} x2={x} y2={bb.y1} />
                  <line className="board-guide-cap" x1={x - 5} y1={bb.y0} x2={x + 5} y2={bb.y0} />
                  <line className="board-guide-cap" x1={x - 5} y1={bb.y1} x2={x + 5} y2={bb.y1} />
                  {bi === 0 && (
                    <text className="board-guide-label" x={x + 8} y={(bb.y0 + bb.y1) / 2} dominantBaseline="middle">
                      h {label}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        );
      })}
    </svg>
  );
}

export function ImageTile({ item, height, selected, handles, cropping = false, full }: {
  item: ImageItem;
  height: number;
  selected: boolean;
  handles: boolean;
  cropping?: boolean;
  /** shown big enough on screen that the thumbnail would look soft */
  full: boolean;
}) {
  const s = item.study ?? NO_STUDY;
  const src = full ? `/api/file/${item.fileId}` : thumbUrl(item.fileId);
  const filter = studyFilter({ flip: item.flipX, ...s });
  const cropImgStyle: React.CSSProperties = item.crop
    ? {
        position: "absolute",
        width: `${(1 / item.crop.w) * 100}%`,
        height: `${(1 / item.crop.h) * 100}%`,
        left: `${(-item.crop.x / item.crop.w) * 100}%`,
        top: `${(-item.crop.y / item.crop.h) * 100}%`,
        maxWidth: "none",
        objectFit: "fill",
        filter,
      }
    : { filter };

  return (
    <div
      data-item={item.id}
      className={`board-item${selected ? " sel" : ""}${cropping ? " cropping" : ""}`}
      style={{ left: item.x, top: item.y, width: item.w, height, transform: item.rot ? `rotate(${item.rot}deg)` : undefined }}
    >
      {cropping && (
        <div className="board-img-ghost" style={item.flipX ? { transform: "scaleX(-1)" } : undefined} aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt=""
            draggable={false}
            style={item.crop ? cropImgStyle : { left: 0, top: 0, width: "100%", height: "100%", filter }}
          />
        </div>
      )}
      <div className="board-img" style={item.flipX ? { transform: "scaleX(-1)" } : undefined}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt=""
          draggable={false}
          style={cropImgStyle}
        />
        <GridOverlay grid={s.grid} />
        {cropping && <div className="board-crop-grid" aria-hidden="true" />}
      </div>
      {cropping ? <CropHandles /> : handles && <Handles rotate />}
    </div>
  );
}

export function PaletteTile({ item, selected, handles }: {
  item: PaletteItem;
  selected: boolean;
  handles: boolean;
}) {
  return (
    <div
      data-item={item.id}
      className={`board-item board-palette${selected ? " sel" : ""}`}
      style={{ left: item.x, top: item.y, width: item.w, height: item.h }}
    >
      {item.name && <div className="board-palette-head">{item.name}</div>}
      <div className={`board-palette-swatches${item.layout === "vertical" ? " vertical" : ""}`}>
        {item.colors.map((hex, i) => (
          <div
            key={`${hex}-${i}`}
            data-swatch={hex}
            className="board-palette-swatch"
            style={{ background: hex, color: contrast(hex) }}
            title={`Click to copy ${hex.toUpperCase()}`}
          >
            {item.showHex && <span className="board-palette-hex">{hex.toUpperCase()}</span>}
          </div>
        ))}
      </div>
      {handles && <Handles rotate={false} />}
    </div>
  );
}

/**
 * Replace a textarea's value through the browser's editing pipeline so the change
 * lands on its native undo stack (Ctrl+Z right after Ctrl+B works). Only the
 * differing span is replaced. execCommand("insertText") is deprecated but still
 * the only way to do this; the input event it fires runs the normal onChange.
 */
function replaceKeepingUndo(el: HTMLTextAreaElement, next: string) {
  const old = el.value;
  let p = 0;
  while (p < old.length && p < next.length && old[p] === next[p]) p++;
  let q = 0;
  while (q < old.length - p && q < next.length - p && old[old.length - 1 - q] === next[next.length - 1 - q]) q++;
  el.setSelectionRange(p, old.length - q);
  if (!document.execCommand("insertText", false, next.slice(p, next.length - q))) {
    // fallback: set the value directly and fire input so React's onChange sees it
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, next);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

export function TextTile({ item, selected, handles, editing, onText, onDone }: {
  item: TextItem;
  selected: boolean;
  handles: boolean;
  editing: boolean;
  onText: (text: string, minH: number) => void;
  onDone: (measuredH?: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const done = () => onDone(ref.current?.offsetHeight);
  return (
    <div
      ref={ref}
      data-item={item.id}
      className={`board-item board-text size-${item.size} c-${item.color} bg-${item.bg} align-${item.align}${selected ? " sel" : ""}${editing ? " editing" : ""}`}
      style={{ left: item.x, top: item.y, width: item.w, minHeight: item.h }}
    >
      {editing ? (
        <textarea
          autoFocus
          value={item.text}
          aria-label="Text box (markdown)"
          placeholder="Type… **bold** (Ctrl+B), *italic* (Ctrl+I), # heading, - list"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onChange={(e) => {
            const el = e.currentTarget;
            el.style.height = "auto";
            el.style.height = `${el.scrollHeight}px`;
            onText(el.value, el.scrollHeight);
          }}
          ref={(el) => { if (el) { el.style.height = "auto"; el.style.height = `${el.scrollHeight}px`; } }}
          onBlur={done}
          onKeyDown={(e) => {
            const mod = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
            if (e.key === "Escape" || (e.key === "Enter" && mod)) { e.preventDefault(); e.currentTarget.blur(); return; }
            const k = e.key.toLowerCase();
            if (mod && (k === "b" || k === "i")) {
              e.preventDefault(); // also keeps the browser's bookmarks / page-info shortcuts out
              const el = e.currentTarget;
              const r = toggleWrap(el.value, el.selectionStart, el.selectionEnd, k === "b" ? "**" : "*");
              replaceKeepingUndo(el, r.value);
              el.setSelectionRange(r.start, r.end);
            }
          }}
        />
      ) : item.text.trim() ? (
        <Markdown text={item.text} />
      ) : (
        <p className="board-text-empty">Double-click to edit</p>
      )}
      {handles && <Handles rotate={false} />}
    </div>
  );
}

export function ArrowShape({ arrow, from, to, selected }: { arrow: Arrow; from: Pt; to: Pt; selected: boolean }) {
  const w = ARROW_PX[arrow.width];
  const len = Math.hypot(to.x - from.x, to.y - from.y) || 1;
  const u = { x: (to.x - from.x) / len, y: (to.y - from.y) / len };
  const n = { x: -u.y, y: u.x };
  const head = Math.min(len / 2, 8 + w * 3);
  const headPts = (tip: Pt, dir: Pt) =>
    [tip, { x: tip.x - dir.x * head + n.x * head * 0.55, y: tip.y - dir.y * head + n.y * head * 0.55 }, { x: tip.x - dir.x * head - n.x * head * 0.55, y: tip.y - dir.y * head - n.y * head * 0.55 }]
      .map((p) => `${p.x},${p.y}`).join(" ");
  const endHead = arrow.heads !== "none";
  const startHead = arrow.heads === "both";
  // stop the line short of the heads so thick lines don't poke past the tips
  const a = startHead ? { x: from.x + u.x * head * 0.7, y: from.y + u.y * head * 0.7 } : from;
  const b = endHead ? { x: to.x - u.x * head * 0.7, y: to.y - u.y * head * 0.7 } : to;
  return (
    <g data-arrow={arrow.id} className={`board-arrow c-${arrow.color}${selected ? " sel" : ""}`}>
      <line className="hit" x1={from.x} y1={from.y} x2={to.x} y2={to.y} />
      {selected && <line className="halo" x1={from.x} y1={from.y} x2={to.x} y2={to.y} style={{ strokeWidth: `calc(${w}px + 6px * var(--z))` }} />}
      <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} strokeWidth={w} strokeDasharray={arrow.dashed ? `${w * 3} ${w * 2.5}` : undefined} />
      {endHead && <polygon points={headPts(to, u)} />}
      {startHead && <polygon points={headPts(from, { x: -u.x, y: -u.y })} />}
      {selected && (
        <>
          <circle data-arrow={arrow.id} data-arrow-end="from" className="end" cx={from.x} cy={from.y} />
          <circle data-arrow={arrow.id} data-arrow-end="to" className="end" cx={to.x} cy={to.y} />
        </>
      )}
    </g>
  );
}
