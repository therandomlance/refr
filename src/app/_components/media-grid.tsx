"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useSearchParams } from "next/navigation";
import { api } from "refr/trpc/react";
import type { FileSummary, Sort, Token } from "refr/server/services/search";
import { isPositiveColorToken, isVectorToken } from "refr/server/services/search";
import type { TimelineBucket } from "refr/lib/timeline";
import {
  buildTimelineLayout,
  restoreTimelineScrollTop,
  scrollTopToTimelineOffset,
  timelineOffset,
  timelineOffsetToScrollTop,
  timelinePosition,
  timelineRowHeight,
  timelineScrollScale,
  type TimelineLayout,
  type TimelineRow,
} from "refr/lib/timeline-layout";
import { buildRows, dedupeFiles, effectiveTileGap, squareEdgePad, squareMetrics, tilePad, tileWidth, SIZE_SCALE, PACK_GAP, PAD, type GridRow } from "refr/lib/grid-rows";
import { NARROW_MEDIA_QUERY, useMediaQuery } from "refr/lib/media-query";
import { useMobileChrome } from "./mobile-chrome";
import { publishViewerList } from "./viewer-store";
import { Viewer } from "./viewer";
import { ContextMenu } from "./context-menu";
import { TagPromptDialog } from "./dialog";
import { TimelineScrubber } from "./timeline-scrubber";
import { staticSuggestionOptions, useTagEdit } from "./tag-actions";
import { Icon } from "./icon";
import { useActionFeedback } from "./action-feedback";
import { FILE_SHORTCUTS, isTypingTarget, matchSuggestionShortcut, overlayOpen, resolveTileKeyTarget } from "refr/lib/keyboard";
import { compileTagBlacklist, layoutTileTags, type TagBlacklist } from "refr/lib/tagging";
import type { GridMenuActions } from "./file-menu";
import { moveQueueItemTo } from "refr/lib/queue-order";
import { thumbUrl } from "refr/lib/thumbs";
import { clearFailedVideoPreviews } from "refr/lib/video-preview";
import { VideoThumbPreview } from "./video-thumb";

export type GridSource =
  | { kind: "files"; pathPrefix?: string; tag?: string; clusterId?: number; untaggedOnly?: boolean }
  | { kind: "search"; tokens: Token[]; timelineFilter?: boolean }
  | { kind: "ids"; ids: string[] };

export type Layout = "horizontal" | "vertical" | "square";
export type Grouping = "day" | "month" | "year";
export type TileSize = "small" | "medium" | "large";

export function MediaGrid({
  source,
  selection,
  onSelectionChange,
  onContextMenu,
  onFileKey,
  onReorder,
  toolbar = true,
  toolbarActions,
  toolbarSearch,
  sort: controlledSort,
  onSortChange,
  recursive: controlledRecursive,
  onRecursiveChange,
  emptyState,
  header,
  hiddenIds,
  tileActions,
  tagBadges,
}: {
  source: GridSource;
  selection: Set<string>;
  onSelectionChange: (s: Set<string>) => void;
  onContextMenu?: (e: React.MouseEvent, fileId: string, grid?: GridMenuActions) => void;
  /** Tile-action shortcut hook (selection, else the hovered/focused tile); returns true if handled. */
  onFileKey?: (e: KeyboardEvent, fileIds: string[]) => boolean;
  onReorder?: (ids: string[]) => void;
  toolbar?: boolean;
  toolbarActions?: React.ReactNode;
  toolbarSearch?: React.ReactNode;
  sort?: Sort;
  onSortChange?: (s: Sort) => void;
  /** Optional controlled recursive toggle (Subfolders / Subtags). */
  recursive?: boolean;
  onRecursiveChange?: (v: boolean) => void;
  emptyState?: React.ReactNode;
  header?: React.ReactNode;
  /** Remove reviewed tiles and wrap survivors at the same fixed row height. */
  hiddenIds?: ReadonlySet<string>;
  /** per-tile overlay (replaces the selection checkbox, like the browse suggestion strips) */
  tileActions?: (f: FileSummary) => React.ReactNode;
  /** Offer the "Tags" toggle: each thumbnail lists its tags along the bottom.
   *  `context` = the tag being browsed (left out / shown relative). */
  tagBadges?: { context?: string | null };
}) {
  const [internalSort, setInternalSort] = useState<Sort>("date");
  const vectorMode = source.kind === "search" && source.tokens.some(isVectorToken);
  const suggestionMode = source.kind === "search" && source.tokens.some((token) => token.kind === "tag" && token.tag.startsWith("suggest:"));
  const clusterSimilarityMode =
    !vectorMode &&
    ((source.kind === "files" && (source.clusterId ?? 0) > 0) ||
      (source.kind === "search" &&
        source.tokens.some((t) => {
          if (t.kind !== "cluster" || t.negate || t.or) return false;
          const n = Number.parseInt(t.tag, 10);
          return Number.isInteger(n) && n > 0;
        })));
  const colorSimilarityMode =
    !vectorMode &&
    !clusterSimilarityMode &&
    source.kind === "search" &&
    source.tokens.some(isPositiveColorToken);
  const supportsSimilarity = vectorMode || clusterSimilarityMode || colorSimilarityMode;
  const rawSort = vectorMode ? "similarity" : controlledSort ?? internalSort;
  const sort: Sort = !supportsSimilarity && rawSort === "similarity" ? "date" : rawSort;
  const setSort = onSortChange ?? setInternalSort;
  const [grouping, setGrouping] = useState<Grouping>("day");
  const settings = api.settings.get.useQuery();
  const [layout, setLayout] = useState<Layout>(() => settings.data?.defaultThumbnailLayout ?? "horizontal");
  const [size, setSize] = useState<TileSize>(() => settings.data?.defaultThumbnailSize ?? "medium");
  const [showThumbnailTags, setShowThumbnailTags] = useState<boolean>(() => settings.data?.showThumbnailTags ?? true);
  const animatedVideoThumbnails = settings.data?.animatedVideoThumbnails ?? true;
  const tagHoverPanel = settings.data?.thumbnailTagHoverPanel ?? true;
  useEffect(() => {
    if (animatedVideoThumbnails) clearFailedVideoPreviews();
  }, [animatedVideoThumbnails]);
  const tagBlacklist = useMemo(
    () => compileTagBlacklist(settings.data?.thumbnailTagExclude),
    [settings.data?.thumbnailTagExclude],
  );
  const isNarrow = useMediaQuery(NARROW_MEDIA_QUERY);
  // Automatically transition full thumbnails to a square grid when the window narrows (rail moves to bottom).
  const effectiveLayout: Layout = isNarrow ? "square" : layout;
  const isSquare = effectiveLayout === "square";
  // include files from subfolders/subtags (default true; only relevant for
  // files sources with a pathPrefix or tag filter)
  const [internalIncludeKids, setInternalIncludeKids] = useState(true);
  const includeKids = controlledRecursive ?? internalIncludeKids;
  const setIncludeKids = onRecursiveChange ?? setInternalIncludeKids;
  const utils = api.useUtils();
  const notify = useActionFeedback();
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const viewMenuRef = useRef<HTMLDivElement>(null);
  const mobileChrome = useMobileChrome();
  useEffect(() => {
    mobileChrome.setPinned("grid-selection", selection.size > 0);
    return () => mobileChrome.setPinned("grid-selection", false);
  }, [mobileChrome, selection.size]);
  useEffect(() => {
    mobileChrome.setPinned("grid-view-menu", viewMenuOpen);
    return () => mobileChrome.setPinned("grid-view-menu", false);
  }, [mobileChrome, viewMenuOpen]);
  useEffect(() => {
    if (!viewMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!viewMenuRef.current?.contains(e.target as Node)) setViewMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setViewMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [viewMenuOpen]);
  const patchSettings = api.settings.patch.useMutation({
    onSuccess: () => void utils.settings.get.invalidate(),
  });
  const changeLayout = (l: Layout) => {
    setLayout(l);
    patchSettings.mutate({ defaultThumbnailLayout: l }); // persist so it survives reloads
  };
  const changeSize = (s: TileSize) => {
    setSize(s);
    patchSettings.mutate({ defaultThumbnailSize: s }); // persist so it survives reloads
  };
  const changeShowThumbnailTags = (v: boolean) => {
    setShowThumbnailTags(v);
    patchSettings.mutate({ showThumbnailTags: v });
  };
  useEffect(() => {
    if (settings.data?.defaultThumbnailLayout) setLayout(settings.data.defaultThumbnailLayout);
  }, [settings.data?.defaultThumbnailLayout]);
  useEffect(() => {
    if (settings.data?.defaultThumbnailSize) setSize(settings.data.defaultThumbnailSize);
  }, [settings.data?.defaultThumbnailSize]);
  useEffect(() => {
    if (settings.data?.showThumbnailTags !== undefined) setShowThumbnailTags(settings.data.showThumbnailTags);
  }, [settings.data?.showThumbnailTags]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const scrollId = useId();
  const [width, setWidth] = useState(1200);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [headerHeight, setHeaderHeight] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const latestScrollTop = useRef(0);
  const updateScrollTop = useCallback((top: number) => {
    latestScrollTop.current = top;
    setScrollTop(top);
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const read = () => { setWidth(el.clientWidth); setViewportHeight(el.clientHeight); };
    const ro = new ResizeObserver(read);
    ro.observe(el);
    read();
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const read = () => setHeaderHeight(el.clientHeight);
    const ro = new ResizeObserver(read);
    ro.observe(el);
    read();
    return () => ro.disconnect();
  }, []);

  // base row height + tile gap from the density setting, scaled by tile size; re-read on change
  const [baseRowH, setBaseRowH] = useState(200);
  const [gap, setGap] = useState(4);
  useEffect(() => {
    const read = () => {
      const css = getComputedStyle(document.documentElement);
      setBaseRowH(Number.parseFloat(css.getPropertyValue("--row-h")) || 200);
      const g = Number.parseFloat(css.getPropertyValue("--gap"));
      setGap(Number.isFinite(g) ? g : 4);
    };
    read();
    const mo = new MutationObserver(read);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-density"] });
    return () => mo.disconnect();
  }, []);
  const rowH = baseRowH * SIZE_SCALE[size];
  const tileGap = effectiveTileGap(gap, isNarrow);
  const pad = tilePad(isNarrow);

  // ---------------- data
  const sourceIds = source.kind === "ids" ? source.ids : null;
  const sourceIdsKey = sourceIds
    ? `${sourceIds.length}:${sourceIds[0] ?? ""}:${sourceIds[sourceIds.length - 1] ?? ""}`
    : "";
  const searchTimelineFilter =
    source.kind === "search" && source.tokens.length > 0 && source.timelineFilter ? true : undefined;
  const filterKey = JSON.stringify({
    k: source.kind,
    p: source.kind === "files" ? source.pathPrefix : undefined,
    t: source.kind === "files" ? source.tag : undefined,
    c: source.kind === "files" ? source.clusterId : undefined,
    u: source.kind === "files" ? source.untaggedOnly : undefined,
    s: source.kind === "search" ? source.tokens : undefined,
    tf: searchTimelineFilter,
    i: source.kind === "ids" ? sourceIdsKey : undefined,
    kids: includeKids,
    sort,
  });
  // Cold-start priority: let the fast 200-item first page (`filesQ` / `searchQ`)
  // hit SQLite BEFORE `timelineBuckets` (which scans all files) so images appear
  // immediately instead of blocking behind the scrubber scan on SQLite's single connection.
  // Warm cache hits still read cached `buckets` immediately (TanStack Query returns
  // cached data even while `enabled` is false).
  const [timelineUnlockedKey, setTimelineUnlockedKey] = useState("");
  const timelineUnlocked = timelineUnlockedKey === filterKey;
  // month buckets for the whole filtered library (timeline scrubber)
  const timelineQ = api.files.timeline.useQuery(
    {
      pathPrefix: source.kind === "files" ? source.pathPrefix : undefined,
      tag: source.kind === "files" ? source.tag : undefined,
      clusterId: source.kind === "files" ? source.clusterId : undefined,
      untaggedOnly: source.kind === "files" ? source.untaggedOnly : undefined,
      recursive: includeKids,
    },
    { enabled: source.kind === "files" && sort === "date" && timelineUnlocked },
  );
  const searchTimelineQ = api.search.timeline.useQuery(
    {
      tokens: source.kind === "search" ? source.tokens : [],
      ...(searchTimelineFilter ? { timelineFilter: true } : {}),
    },
    { enabled: source.kind === "search" && sort === "date" && !suggestionMode && !vectorMode && timelineUnlocked },
  );
  const buckets =
    source.kind === "files"
      ? timelineQ.data
      : source.kind === "search"
        ? searchTimelineQ.data
        : undefined;
  const timelineMode = sort === "date" && effectiveLayout !== "vertical" && !suggestionMode && !vectorMode && (buckets?.length ?? 0) > 0;
  const showTimeline = timelineMode;
  const [visibleMonths, setVisibleMonths] = useState({ key: "", indices: [0] });
  const filesQ = api.files.list.useInfiniteQuery(
    {
      pathPrefix: source.kind === "files" ? source.pathPrefix : undefined,
      tag: source.kind === "files" ? source.tag : undefined,
      clusterId: source.kind === "files" ? source.clusterId : undefined,
      untaggedOnly: source.kind === "files" ? source.untaggedOnly : undefined,
      recursive: includeKids,
      sort,
    },
    {
      enabled: source.kind === "files" && !timelineMode,
      getNextPageParam: (p) => p.nextCursor ?? undefined,
    },
  );
  const searchQ = api.search.query.useInfiniteQuery(
    {
      tokens: source.kind === "search" ? source.tokens : [],
      ...(searchTimelineFilter ? { timelineFilter: true } : {}),
      sort,
    },
    {
      ...(suggestionMode ? staticSuggestionOptions : {}),
      enabled: source.kind === "search" && !timelineMode,
      getNextPageParam: (p) => p.nextCursor ?? undefined,
    },
  );
  // Paginate explicit `ids` sources (queue, ad-hoc regroup) in 80-ID slices (~5.5 KB URL each)
  // so large ad-hoc groups (up to 25k files) never exceed Node's HTTP header/URL limit.
  const IDS_PAGE_SIZE = 80;
  const idsSlices = useMemo(() => {
    if (!sourceIds || sourceIds.length === 0) return [] as string[][];
    const chunks: string[][] = [];
    for (let i = 0; i < sourceIds.length; i += IDS_PAGE_SIZE) {
      chunks.push(sourceIds.slice(i, i + IDS_PAGE_SIZE));
    }
    return chunks;
  }, [sourceIds]);
  const idsFirstSlice = useMemo(() => idsSlices[0] ?? [], [idsSlices]);
  const idsQ = api.files.list.useQuery(
    { ids: source.kind === "ids" ? idsFirstSlice : [] },
    // a reorder changes the key; keep showing the old rows (re-sorted below)
    // instead of flashing an empty grid until the refetch lands
    { enabled: source.kind === "ids" && idsFirstSlice.length > 0, placeholderData: (prev) => prev },
  );
  const [idsExtra, setIdsExtra] = useState<{
    key: string;
    pageCount: number;
    items: FileSummary[];
    fetching: boolean;
    error: Error | null;
  }>({ key: "", pageCount: 1, items: [], fetching: false, error: null });
  const idsExtraActive = idsExtra.key === sourceIdsKey ? idsExtra : { key: sourceIdsKey, pageCount: 1, items: [], fetching: false, error: null };
  const idsLoadingMoreRef = useRef(false);
  const fetchNextIdsPage = useCallback(async () => {
    if (source.kind !== "ids" || idsLoadingMoreRef.current) return;
    const nextPageIdx = idsExtraActive.pageCount;
    const slice = idsSlices[nextPageIdx];
    if (!slice || slice.length === 0) return;
    idsLoadingMoreRef.current = true;
    const targetKey = sourceIdsKey;
    setIdsExtra((prev) => ({
      key: targetKey,
      pageCount: prev.key === targetKey ? prev.pageCount : 1,
      items: prev.key === targetKey ? prev.items : [],
      fetching: true,
      error: null,
    }));
    try {
      const res = await utils.client.files.list.query({ ids: slice });
      setIdsExtra((prev) => {
        if (prev.key !== targetKey) return prev;
        return {
          key: targetKey,
          pageCount: nextPageIdx + 1,
          items: [...prev.items, ...res.items],
          fetching: false,
          error: null,
        };
      });
    } catch (err) {
      setIdsExtra((prev) => {
        if (prev.key !== targetKey) return prev;
        return {
          ...prev,
          fetching: false,
          error: err instanceof Error ? err : new Error("Could not load images."),
        };
      });
    } finally {
      idsLoadingMoreRef.current = false;
    }
  }, [source.kind, idsExtraActive.pageCount, idsSlices, sourceIdsKey, utils.client.files.list]);
  const idsFlatItems = useMemo(
    () => [...(idsQ.data?.items ?? []), ...idsExtraActive.items],
    [idsQ.data?.items, idsExtraActive.items],
  );
  const idsTargetOrder = useMemo(
    () => (sourceIds ? sourceIds.slice(0, idsExtraActive.pageCount * IDS_PAGE_SIZE) : []),
    [sourceIds, idsExtraActive.pageCount],
  );
  const idsQueryState = {
    isLoading: idsQ.isLoading,
    isFetching: idsQ.isFetching || idsExtraActive.fetching,
    isError: idsQ.isError || idsExtraActive.error !== null,
    error: idsQ.error ?? idsExtraActive.error ?? { message: "" },
    refetch: () => (idsQ.isError ? idsQ.refetch() : fetchNextIdsPage()),
  };

  const filesData = filesQ.data;
  const searchData = searchQ.data;
  const firstPageQuery = source.kind === "files" ? filesQ : searchQ;
  const firstPageItems = firstPageQuery.data?.pages[0]?.items;
  const waitingForFirstPage = !firstPageQuery.data && firstPageQuery.isFetching;
  useEffect(() => {
    if (timelineUnlocked || sort !== "date" || source.kind === "ids" || suggestionMode || vectorMode) return;
    // Unlock timeline buckets once cached buckets exist, or once the first page
    // returned at least one file (0 results need no scrubber query) or errored.
    if ((buckets?.length ?? 0) > 0 || (firstPageItems && firstPageItems.length > 0) || firstPageQuery.isError) {
      setTimelineUnlockedKey(filterKey);
    }
  }, [timelineUnlocked, sort, source.kind, suggestionMode, vectorMode, buckets?.length, firstPageItems, firstPageQuery.isError, filterKey]);
  const previewMonths = useMemo(() => (buckets ?? []).map((b) => {
    // Use the server's timestamp range, not the browser's possibly different timezone.
    const items = firstPageItems?.filter((f) => f.mtime >= b.minMtime && f.mtime <= b.maxMtime);
    return items?.length ? { items, nextCursor: null, prevCursor: null } : undefined;
  }), [buckets, firstPageItems]);
  // Let an in-flight first page seed complete months before creating their queries.
  const monthQueriesRaw = api.useQueries((t) => timelineMode && !waitingForFirstPage ? (buckets ?? []).map((b, i) => {
    const preview = previewMonths[i];
    const options = {
      enabled: (visibleMonths.key === filterKey ? visibleMonths.indices : [0]).includes(i),
      staleTime: 60_000,
      // A month already covered by the first page needs no second request.
      initialData: preview?.items.length === b.count ? preview : undefined,
      initialDataUpdatedAt: firstPageQuery.dataUpdatedAt,
    };
    const month = { year: b.year, month: b.month };
    return source.kind === "files"
      ? t.files.list({
          pathPrefix: source.pathPrefix,
          tag: source.tag,
          clusterId: source.clusterId,
          untaggedOnly: source.untaggedOnly,
          recursive: includeKids,
          month,
        }, options)
      : t.search.query(
          {
            tokens: source.kind === "search" ? source.tokens : [],
            ...(searchTimelineFilter ? { timelineFilter: true } : {}),
            month,
          },
          options,
        );
  }) : [], {
    // Start thumbnail requests from the first page while dense months load.
    combine: (results) => results.map((q, i) => ({
      items: q.data?.items ?? previewMonths[i]?.items,
      partial: !q.data && !!previewMonths[i] && previewMonths[i].items.length < buckets![i]!.count,
      error: q.error,
      refetch: q.refetch,
    })),
  });
  // Keep referential stability across scroll/selection renders when no month's data changed;
  // otherwise timelineLayout, items, and the scroll-restoring useLayoutEffect rerun on every scroll tick.
  const prevMonthQueriesRef = useRef<typeof monthQueriesRaw | null>(null);
  const monthQueries = useMemo(() => {
    const prev = prevMonthQueriesRef.current;
    if (
      prev?.length === monthQueriesRaw.length &&
      prev.every((p, i) => {
        const cur = monthQueriesRaw[i]!;
        return p.items === cur.items && p.partial === cur.partial && p.error === cur.error;
      })
    ) {
      return prev;
    }
    prevMonthQueriesRef.current = monthQueriesRaw;
    return monthQueriesRaw;
  }, [monthQueriesRaw]);
  const items: FileSummary[] = useMemo(() => {
    const raw = timelineMode
      ? monthQueries.flatMap((q) => q.items ?? [])
      : source.kind === "ids"
        ? inIdOrder(idsFlatItems, idsTargetOrder)
        : ((source.kind === "files" ? filesData : searchData)?.pages.flatMap((p) => p.items) ?? []);
    return dedupeFiles(raw);
  }, [timelineMode, monthQueries, source.kind, idsFlatItems, idsTargetOrder, filesData, searchData]);
  const favoriteIds = useMemo(() => new Set(items.filter((f) => f.favorite).map((f) => f.id)), [items]);
  const allSelectedFav = selection.size > 0 && [...selection].every((id) => favoriteIds.has(id));
  // liking a selection is usually "done with these": the selection clears
  const favorite = api.files.setFavorite.useMutation({
    meta: { customFeedback: true },
    onSuccess: ({ favorite: on }, { fileIds }) => {
      void utils.files.invalidate();
      void utils.search.invalidate();
      if (on) onSelectionChange(new Set());
      notify({ message: `${on ? "Added" : "Removed"} ${fileIds.length === 1 ? "1 file" : `${fileIds.length} files`} ${on ? "to" : "from"} favorites.` });
    },
  });
  const visibleItems = useMemo(() => hiddenIds?.size ? items.filter((f) => !hiddenIds.has(f.id)) : items, [items, hiddenIds]);

  const fetchNextPage = source.kind === "ids"
    ? fetchNextIdsPage
    : source.kind === "files"
      ? filesQ.fetchNextPage
      : searchQ.fetchNextPage;
  const hasNextPage = timelineMode
    ? false
    : source.kind === "ids"
      ? idsExtraActive.pageCount < idsSlices.length
      : (source.kind === "files" ? filesQ : searchQ).hasNextPage;
  const activeQuery = source.kind === "ids" ? idsQueryState : source.kind === "files" ? filesQ : searchQ;
  const firstSearchPage = searchData?.pages[0];
  const searchNotice = source.kind === "search" && firstSearchPage && "notice" in firstSearchPage && typeof firstSearchPage.notice === "string" ? firstSearchPage.notice : undefined;
  useEffect(() => {
    if (source.kind !== "search" || !searchData?.pages.some((page) => "restart" in page && page.restart)) return;
    void utils.search.query.reset({
      tokens: source.tokens,
      ...(searchTimelineFilter ? { timelineFilter: true } : {}),
      sort,
    });
    scrollRef.current?.scrollTo({ top: 0 });
  }, [searchData, source, searchTimelineFilter, sort, utils]);

  // ---------------- layout math
  const aspectOf = (f: FileSummary) => (f.width && f.height ? f.width / f.height : 1);

  const timelineMonths = useMemo(() => {
    if (!timelineMode) return [] as (FileSummary[] | undefined)[];
    const seen = new Set<string>();
    return monthQueries.map((q) => {
      if (!q.items) return undefined;
      const out: FileSummary[] = [];
      for (const f of q.items) {
        if (hiddenIds?.has(f.id) || seen.has(f.id)) continue;
        seen.add(f.id);
        out.push(f);
      }
      return out;
    });
  }, [timelineMode, monthQueries, hiddenIds]);

  const timelineLayout = useMemo(() => buildTimelineLayout({
    buckets: timelineMode ? buckets ?? [] : [],
    months: timelineMonths,
    partialMonths: monthQueries.map((q) => q.partial),
    width, rowH, gap: tileGap, grouping, square: isSquare, narrow: isNarrow,
  }), [timelineMode, buckets, timelineMonths, monthQueries, width, rowH, tileGap, grouping, isSquare, isNarrow]);
  // Keep the track fixed while months load, as Immich does. Actual canvas
  // geometry changes underneath it, but a pointer coordinate keeps its date.
  const scrubberHeights = useMemo(() => buildTimelineLayout({
    buckets: buckets ?? [], months: [], width, rowH, gap: tileGap, grouping, square: isSquare, narrow: isNarrow,
  }).positions.map((p) => p.height), [buckets, width, rowH, tileGap, grouping, isSquare, isNarrow]);
  const rows: (GridRow | TimelineRow)[] = useMemo(() => {
    if (effectiveLayout === "vertical") return [];
    if (timelineMode) return timelineLayout.rows;
    return buildRows({
      items: visibleItems,
      width,
      rowH,
      gap: tileGap,
      grouping,
      doGrouping: sort === "date" && source.kind !== "ids",
      square: isSquare,
      narrow: isNarrow,
    });
  }, [visibleItems, effectiveLayout, isSquare, isNarrow, timelineMode, timelineLayout, width, rowH, tileGap, sort, grouping, source.kind]);

  // vertical: assign each item to the shortest column, kept as one flat list
  // keyed by file id so hiding/removing a tile shifts survivors across columns
  // via transform without unmounting their <img> elements.
  const colWidth = Math.round(rowH * 1.3);
  const colCount = Math.max(1, Math.floor((width - 36) / (colWidth + tileGap)));
  const masonry = useMemo(() => {
    if (effectiveLayout !== "vertical") {
      return { items: [] as { file: FileSummary; left: number; top: number; height: number }[], height: 0 };
    }
    const heights = new Array<number>(colCount).fill(0);
    const positioned: { file: FileSummary; left: number; top: number; height: number }[] = [];
    for (const f of visibleItems) {
      const c = heights.indexOf(Math.min(...heights));
      const h = colWidth / aspectOf(f);
      positioned.push({ file: f, left: c * (colWidth + tileGap), top: heights[c]!, height: h });
      heights[c]! += h + tileGap;
    }
    return { items: positioned, height: Math.max(0, ...heights) };
  }, [visibleItems, effectiveLayout, colCount, colWidth, tileGap]);

  // ---------------- virtualization
  // Stable per-content keys so prepended rows keep their measured sizes instead
  // of inheriting the old row-at-this-index (which makes the grid jump).
  const rowKey = useCallback(
    (i: number) => {
      const r = rows[i];
      if (!r) return `row-${i}`;
      if (r.type === "placeholder") return `month:${r.monthIndex}`;
      return r.type === "header"
        ? `h:${r.segs.flatMap((s) => s.ids).slice(0, 4).join(",")}`
        : `t:${r.files[0]?.id ?? i}`;
    },
    [rows],
  );
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: rowKey,
    estimateSize: (i) => timelineMode ? timelineRowHeight(rows[i]!, tileGap, isNarrow) : (rows[i]!.type === "header" ? 46 : (rows[i] as { height: number }).height + 2 * pad + tileGap),
    scrollMargin: headerHeight,
    overscan: 4,
  });
  const squareSide = isSquare ? squareMetrics(width, rowH, tileGap, isNarrow).side : 0;
  useLayoutEffect(() => {
    rowVirtualizer.measure();
  }, [timelineMode, rowH, tileGap, pad, isSquare, squareSide, rowVirtualizer]);

  const indexOf = useMemo(() => new Map(items.map((f, i) => [f.id, i])), [items]);

  // Like Immich, map the full timeline onto the *scrollable* range below the header.
  // Keeping the header outside this mapping ensures scrubber seeks land inside the
  // target month and interacting with header controls (e.g. image suggestions) never
  // triggers timeline scroll jumps when recent rows change underneath.
  const scrollScale = timelineScrollScale(timelineLayout.height, viewportHeight);
  const activeMonth = timelineMode
    ? timelinePosition(timelineLayout, scrollTopToTimelineOffset(scrollTop, headerHeight, scrollScale))
    : null;
  const seekToBucket = (bucket: TimelineBucket, fraction: number) => {
    const offset = timelineOffset(timelineLayout, { ...bucket, fraction });
    const top = timelineOffsetToScrollTop({
      offset,
      headerHeight,
      scrollScale,
      timelineHeight: timelineLayout.height,
      viewportHeight,
    });
    scrollRef.current?.scrollTo({ top, behavior: "instant" });
    updateScrollTop(scrollRef.current?.scrollTop ?? 0);
  };

  // Reset scroll to top on filter changes in non-timeline modes (e.g. switching visual groups
  // or toggling Untagged only under default "similarity" sort).
  const previousFilterKey = useRef(filterKey);
  useLayoutEffect(() => {
    if (previousFilterKey.current === filterKey) return;
    previousFilterKey.current = filterKey;
    if (!timelineMode && scrollRef.current) {
      scrollRef.current.scrollTop = 0;
      updateScrollTop(0);
    }
  }, [filterKey, timelineMode, updateScrollTop]);

  // Loading/resize changes geometry, not the month/fraction the user chose.
  const previousTimeline = useRef<{ key: string; layout: TimelineLayout; scale: number; headerHeight: number } | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const previous = previousTimeline.current;
    if (!timelineMode || !el) {
      previousTimeline.current = null;
      return;
    }
    if (previous?.key !== filterKey) {
      el.scrollTop = 0;
    } else {
      const nextScrollTop = restoreTimelineScrollTop({
        scrollTop: latestScrollTop.current,
        previousLayout: previous.layout,
        previousScale: previous.scale,
        previousHeaderHeight: previous.headerHeight,
        layout: timelineLayout,
        scale: scrollScale,
        headerHeight,
      });
      if (nextScrollTop !== null) el.scrollTop = nextScrollTop;
    }
    updateScrollTop(el.scrollTop);
    previousTimeline.current = { key: filterKey, layout: timelineLayout, scale: scrollScale, headerHeight };
  }, [timelineMode, filterKey, timelineLayout, scrollScale, headerHeight, updateScrollTop]);

  const virtualRows = rowVirtualizer.getVirtualItems();
  useEffect(() => {
    if (!timelineMode) return;
    const top = scrollTop;
    const indices = new Set<number>();
    for (const vr of virtualRows) {
      if (vr.end < top || vr.start > top + viewportHeight) continue;
      const index = (rows[vr.index] as TimelineRow).monthIndex;
      for (const i of [index - 1, index, index + 1]) {
        if (i >= 0 && i < timelineLayout.positions.length) indices.add(i);
      }
    }
    const next = [...indices].sort((a, b) => a - b);
    setVisibleMonths((prev) => prev.key === filterKey && prev.indices.join() === next.join()
      ? prev : { key: filterKey, indices: next });
  }, [timelineMode, virtualRows, rows, viewportHeight, timelineLayout.positions.length, filterKey, scrollTop]);

  // infinite scroll trigger (rows / square mode)
  useEffect(() => {
    const v = rowVirtualizer.getVirtualItems();
    const last = v[v.length - 1];
    const atEnd = last ? last.index >= rows.length - 3 : items.length > 0 && visibleItems.length === 0;
    if (effectiveLayout !== "vertical" && atEnd && hasNextPage && !activeQuery.isFetching) void fetchNextPage();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowVirtualizer.getVirtualItems(), rows.length, items.length, visibleItems.length, effectiveLayout, hasNextPage, activeQuery.isFetching]);

  // infinite scroll trigger (columns mode)
  useEffect(() => {
    if (effectiveLayout !== "vertical") return;
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 800 && hasNextPage) void fetchNextPage();
    };
    el.addEventListener("scroll", onScroll);
    return () => el.removeEventListener("scroll", onScroll);
  }, [effectiveLayout, hasNextPage, fetchNextPage]);

  // ---------------- selection
  const [selectingAll, setSelectingAll] = useState(false);
  const selectAllAbort = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setSelectingAll(false);
    return () => selectAllAbort.current?.abort();
  }, [filterKey, selection]);
  // All IDs for the current source (excluding hidden), or null if aborted/failed.
  const fetchAllIds = async (): Promise<Set<string> | null> => {
    if (source.kind !== "files") return new Set(visibleItems.map((f) => f.id));
    if (selectAllAbort.current && !selectAllAbort.current.signal.aborted) return null;
    const controller = new AbortController();
    selectAllAbort.current = controller;
    setSelectingAll(true);
    try {
      // ponytail: keep explicit IDs for existing bulk actions; use filter-based
      // selections if the complete ID set becomes too large for the browser.
      const all = new Set<string>();
      let cursor: string | null = null;
      do {
        const page = await utils.client.files.ids.query({
          pathPrefix: source.pathPrefix,
          tag: source.tag,
          clusterId: source.clusterId,
          untaggedOnly: source.untaggedOnly,
          recursive: includeKids,
          cursor,
        }, { signal: controller.signal });
        if (controller.signal.aborted) return null;
        for (const id of page.ids) if (!hiddenIds?.has(id)) all.add(id);
        cursor = page.nextCursor;
      } while (cursor);
      return all;
    } catch (error) {
      if (!controller.signal.aborted) notify({ message: error instanceof Error ? error.message : "Could not load all images. Please try again.", error: true });
      return null;
    } finally {
      if (selectAllAbort.current === controller) {
        selectAllAbort.current = null;
        if (!controller.signal.aborted) setSelectingAll(false);
      }
    }
  };
  const selectAll = async () => {
    const all = await fetchAllIds();
    if (all) onSelectionChange(all);
  };
  const invertSelection = async () => {
    const current = selection;
    const all = await fetchAllIds();
    if (!all) return;
    for (const id of current) all.delete(id);
    onSelectionChange(all);
  };
  const gridActions: GridMenuActions = {
    invertSelection: () => void invertSelection(),
    isFavorite: (id) => favoriteIds.has(id),
  };
  const anchor = useRef<number>(-1);
  const toggle = useCallback(
    (id: string) => {
      const next = new Set(selection);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      onSelectionChange(next);
    },
    [selection, onSelectionChange],
  );
  const toggleGroup = useCallback(
    (ids: string[]) => {
      const next = new Set(selection);
      if (ids.every((id) => next.has(id))) ids.forEach((id) => next.delete(id));
      else ids.forEach((id) => next.add(id));
      onSelectionChange(next);
    },
    [selection, onSelectionChange],
  );

  // click-drag range selection (ponytail: no rubber band, range replaces selection;
  // no auto-scroll — only rendered tiles can be entered). Mouse/pen drag freely;
  // touch long-presses first (to start selection) then drags to extend it via
  // elementFromPoint — touch pointerenter doesn't retarget during a scroll/drag.
  const dragFrom = useRef(-1);
  const dragged = useRef(false);
  const suppressClick = useRef(false);
  // long-press for touch: start a timer on pointerdown, cancel on move (>10px) or up.
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressStart = useRef({ x: 0, y: 0 });
  // tracks the pointer type & timestamp of the in-progress touch gesture so we can
  // suppress browser-synthesized long-press contextmenu events on touch devices.
  const lastPointerType = useRef("mouse");
  const lastTouchAt = useRef(0);
  // when true, the touch is in drag-select mode (long-press already fired) — pointermove
  // extends the selection to whatever tile is under the finger via elementFromPoint.
  const touchSelecting = useRef(false);
  useEffect(() => {
    const up = () => {
      if (dragged.current || touchSelecting.current) suppressClick.current = true;
      dragged.current = false;
      dragFrom.current = -1;
      touchSelecting.current = false;
      if (longPressTimer.current) {
        clearTimeout(longPressTimer.current);
        longPressTimer.current = null;
      }
    };
    window.addEventListener("pointerup", up);
    return () => window.removeEventListener("pointerup", up);
  }, []);
  // prevent the grid from scrolling while a touch drag-select is in progress — the finger
  // should sweep tiles into the selection, not pan the viewport. non-passive so preventDefault works.
  // Also: touchmove keeps firing during a browser-pan (unlike pointermove, which stops once
  // touch-action:pan-y hands off), so we cancel any pending long-press here when the finger
  // moves >10px — that's the scroll signal.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onTouchMove = (e: TouchEvent) => {
      if (touchSelecting.current) {
        e.preventDefault();
      } else if (longPressTimer.current) {
        const t = e.touches[0];
        if (t && (Math.abs(t.clientX - longPressStart.current.x) > 10 || Math.abs(t.clientY - longPressStart.current.y) > 10)) {
          clearTimeout(longPressTimer.current);
          longPressTimer.current = null;
        }
      }
    };
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => el.removeEventListener("touchmove", onTouchMove);
  }, []);
  const selectRange = useCallback(
    (a: number, b: number, additive = false) => {
      const [lo, hi] = [Math.min(a, b), Math.max(a, b)];
      const next = additive ? new Set(selection) : new Set<string>();
      for (let i = lo; i <= hi; i++) {
        const id = items[i]!.id;
        if (!hiddenIds?.has(id)) next.add(id);
      }
      onSelectionChange(next);
    },
    [items, hiddenIds, selection, onSelectionChange],
  );

  // selection bulk actions (⋮ menu)
  const [selMenu, setSelMenu] = useState<{ x: number; y: number } | null>(null);
  const [tagPrompt, setTagPrompt] = useState<{ mode: "add" | "remove"; fileIds: string[] } | null>(null);
  const tagAdded = useRef(false);
  const setTags = useTagEdit();

  const params = useSearchParams();
  const viewerId = params.get("v");

  // The viewer must not skip unloaded months between separately visited dates.
  const viewerRange = useMemo(() => {
    if (!timelineMode) return { items: visibleItems, next: null };
    const viewerMonth = monthQueries.findIndex((q) => q.items?.some((f) => f.id === viewerId));
    let start = viewerMonth >= 0 ? viewerMonth : (buckets?.findIndex((b) => b.year === activeMonth?.year && b.month === activeMonth.month) ?? 0);
    let end = start;
    while (start > 0 && monthQueries[start - 1]?.items && !monthQueries[start - 1]?.partial) start--;
    while (end + 1 < monthQueries.length && !monthQueries[end]?.partial && monthQueries[end + 1]?.items) end++;
    return {
      items: timelineMonths.slice(start, end + 1).flatMap((m) => m ?? []),
      next: (monthQueries[end]?.partial ? monthQueries[end] : monthQueries[end + 1]) ?? null,
    };
  }, [timelineMode, visibleItems, monthQueries, timelineMonths, viewerId, buckets, activeMonth?.year, activeMonth?.month]);
  useEffect(() => {
    publishViewerList({
      items: viewerRange.items,
      loadMore: timelineMode ? viewerRange.next ? () => void viewerRange.next?.refetch() : null : hasNextPage ? () => void fetchNextPage() : null,
      hasMore: timelineMode ? !!viewerRange.next : !!hasNextPage,
    });
  }, [viewerRange, timelineMode, hasNextPage, fetchNextPage]);

  // Esc clears the selection (skipped while viewer/menu/dialog is open — those consume Esc)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || selection.size === 0 || viewerId || selMenu || tagPrompt) return;
      onSelectionChange(new Set());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selection.size, viewerId, selMenu, tagPrompt, onSelectionChange]);

  // Grid shortcuts: Ctrl/Cmd+A select all, Ctrl/Cmd+I invert, Space toggle / Enter open
  // the key-target tile, everything else → onFileKey. Skipped while the user is typing
  // or an overlay owns the keyboard.
  // Key target: the hovered tile, or a tile the user Tabbed to, whichever was entered
  // last. Hover is read from the live DOM (:hover) so a tile that scrolled away or
  // unmounted is never targeted. Focus only counts when it arrived via Tab — not mouse-click
  // focus, and not focus a closing menu/dialog restores (:focus-visible can't tell those
  // apart: any keypress flips it on).
  const hoverAt = useRef(0);
  const focusAt = useRef(0);
  const tabAt = useRef(0);
  const tabFocused = useRef<string | null>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const pendingFocusId = useRef<string | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Tab") tabAt.current = performance.now(); };
    const onPointer = () => { tabFocused.current = null; };
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType !== "touch") lastPointer.current = { x: e.clientX, y: e.clientY };
    };
    const clearPointer = () => { lastPointer.current = null; };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("blur", clearPointer);
    document.documentElement.addEventListener("pointerleave", clearPointer);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("blur", clearPointer);
      document.documentElement.removeEventListener("pointerleave", clearPointer);
    };
  }, []);
  useEffect(() => {
    const nextId = pendingFocusId.current;
    if (!nextId) return;
    pendingFocusId.current = null;
    const container = scrollRef.current;
    if (!container) return;
    const tile = [...container.querySelectorAll<HTMLElement>("[data-file-id]")].find(
      (el) => el.dataset.fileId === nextId,
    );
    if (!tile) return;
    const btn = tile.querySelector<HTMLElement>(".tile-open") ?? tile;
    tabFocused.current = nextId;
    focusAt.current = performance.now();
    btn.focus({ preventScroll: true });
  }, [visibleItems]);
  const resolveKeyTarget = () =>
    resolveTileKeyTarget(document, "data-file-id", {
      hoverContainer: scrollRef.current,
      lastPointer: lastPointer.current,
      tabFocusedId: tabFocused.current,
      hoverAt: hoverAt.current,
      focusAt: focusAt.current,
    });
  const shortcutRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  shortcutRef.current = (e) => {
    if (e.key.toLowerCase() === "a" && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      void selectAll();
      return;
    }
    if (FILE_SHORTCUTS.invert.match(e)) {
      e.preventDefault();
      void invertSelection();
      return;
    }
    const resolved = resolveKeyTarget();
    const target = resolved?.id ?? null;
    if (e.key === " " || e.key === "Enter") {
      // Other focused controls (toolbar, tile checkbox, tile ⋮) keep their native
      // Space/Enter. A focused .tile-open never gets native activation: that would
      // "click" it, which opens or toggles depending on selection state.
      const active = document.activeElement as HTMLElement | null;
      const onTileOpen = !!active?.classList.contains("tile-open");
      if (!onTileOpen && active?.closest("button, a, input, select, [role='button']")) return;
      if (!target && !onTileOpen) return; // nothing targeted: Space scrolls as usual
      e.preventDefault();
      if (!target || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (e.key === "Enter") openViewer(target);
      else {
        anchor.current = indexOf.get(target) ?? -1;
        toggle(target);
      }
      return;
    }
    if (!onFileKey) return;
    const ids = selection.size > 0 ? [...selection] : target ? [target] : [];
    if (onFileKey(e, ids)) {
      e.preventDefault();
      if (hiddenIds && selection.size === 0 && resolved?.source === "focus" && matchSuggestionShortcut(e)) {
        const idx = visibleItems.findIndex((item) => item.id === resolved.id);
        pendingFocusId.current = idx >= 0 ? (visibleItems[idx + 1]?.id ?? visibleItems[idx - 1]?.id ?? null) : null;
      }
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || viewerId || selMenu || tagPrompt || overlayOpen()) return;
      shortcutRef.current(e);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewerId, selMenu, tagPrompt]);

  const openViewer = (id: string) => {
    const p = new URLSearchParams(window.location.search);
    p.set("v", id);
    window.history.pushState(null, "", `${window.location.pathname}?${p.toString()}`);
  };
  const closeViewer = () => {
    const p = new URLSearchParams(window.location.search);
    p.delete("v");
    window.history.pushState(null, "", p.size ? `${window.location.pathname}?${p.toString()}` : window.location.pathname);
  };

  const onTileClick = (e: React.MouseEvent, f: FileSummary, index: number) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (e.shiftKey && anchor.current >= 0) {
      selectRange(anchor.current, index, true);
    } else if (e.ctrlKey || e.metaKey || selection.size > 0) {
      // any plain click or tap toggles while a selection exists — viewer opens only
      // when nothing is selected
      anchor.current = index;
      toggle(f.id);
    } else {
      anchor.current = index;
      openViewer(f.id);
    }
  };

  // ---------------- dnd reorder (queue)
  // The hovered tile shows an insertion bar on the half the pointer is over
  // (left = before, right = after); the dragged tile dims in place.
  const dragId = useRef<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | null>(null);
  const endDrag = () => {
    dragId.current = null;
    setDraggingId(null);
    setDropAt(null);
  };
  const dragOver = (e: React.DragEvent, targetId: string) => {
    const src = dragId.current;
    if (!onReorder || !src) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const r = e.currentTarget.getBoundingClientRect();
    const after = e.clientX > r.left + r.width / 2;
    const ids = items.map((i) => i.id);
    // a drop that wouldn't move anything (on itself / its own neighbour edge) shows no bar
    const next = moveQueueItemTo(ids, src, targetId, after) === ids ? null : { id: targetId, after };
    setDropAt((cur) => (cur?.id === next?.id && cur?.after === next?.after ? cur : next));
  };
  const drop = (e: React.DragEvent, targetId: string) => {
    const src = dragId.current;
    const at = dropAt;
    endDrag();
    if (!src || !onReorder || at?.id !== targetId) return;
    e.preventDefault();
    const ids = items.map((i) => i.id);
    const next = moveQueueItemTo(ids, src, targetId, at.after);
    if (next !== ids) onReorder(next);
  };

  const renderTile = (f: FileSummary, innerWidth?: number, innerHeight?: number) => {
    const index = indexOf.get(f.id) ?? -1;
    return (
      <div
        key={f.id}
        data-file-id={f.id}
        className={`tile ${f.mediaType === "video" ? "vid" : ""} ${selection.has(f.id) ? "sel" : ""} ${draggingId === f.id ? "dragging" : ""} ${dropAt?.id === f.id ? (dropAt.after ? "drop-after" : "drop-before") : ""}`}
        draggable={!!onReorder}
        onDragStart={(e) => {
          if (!onReorder) return;
          // a native drag ends any pending click-drag range selection
          dragFrom.current = -1;
          dragId.current = f.id;
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", f.id);
          setTranslucentDragImage(e);
          setDraggingId(f.id);
        }}
        onDragOver={(e) => dragOver(e, f.id)}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropAt((cur) => (cur?.id === f.id ? null : cur));
        }}
        onDrop={(e) => drop(e, f.id)}
        onDragEnd={endDrag}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!onContextMenu) return;
          // Long-press on touch selects the tile instead of opening a context menu.
          const pt = (e.nativeEvent as PointerEvent).pointerType;
          if (pt === "touch" || lastPointerType.current === "touch" || touchSelecting.current || performance.now() - lastTouchAt.current < 1500) {
            return;
          }
          onContextMenu(e, f.id, gridActions);
        }}
        onTouchStart={() => {
          lastTouchAt.current = performance.now();
          lastPointerType.current = "touch";
        }}
        onFocus={() => {
          const now = performance.now();
          // ponytail: "arrived via Tab" = a Tab keydown just before this focus event
          if (now - tabAt.current < 100) tabFocused.current = f.id;
          else if (tabFocused.current !== f.id) tabFocused.current = null;
          focusAt.current = now;
        }}
        onPointerDown={(e) => {
          if (!(e.target as HTMLElement).closest(".tile-open")) return;
          suppressClick.current = false;
          lastPointerType.current = e.pointerType;
          if (e.pointerType === "touch") lastTouchAt.current = performance.now();
          if (e.button === 0 && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
            if (e.pointerType === "touch") {
              // long-press → toggle into selection, then enter drag-select mode so the
              // finger can sweep more tiles; cancelled by pointerup/move(>10px) below.
              longPressStart.current = { x: e.clientX, y: e.clientY };
              longPressTimer.current = setTimeout(() => {
                anchor.current = index;
                dragFrom.current = index;
                touchSelecting.current = true;
                suppressClick.current = true;
                if (navigator.vibrate) navigator.vibrate(15);
                longPressTimer.current = null;
                // ponytail: toggle (not replace) so a long-press on an already-selected
                // tile removes it; the subsequent drag extends from dragFrom.
                toggle(f.id);
              }, 500);
            } else {
              dragFrom.current = index;
            }
          }
        }}
        onPointerMove={(e) => {
          if (longPressTimer.current) {
            // a touch that moves >10px before the long-press fires is a scroll — cancel
            if (Math.abs(e.clientX - longPressStart.current.x) > 10 || Math.abs(e.clientY - longPressStart.current.y) > 10) {
              clearTimeout(longPressTimer.current);
              longPressTimer.current = null;
            }
          }
          if (touchSelecting.current && e.pointerType === "touch") {
            // sweep-select: find the tile under the finger and extend the range to it
            const el = document.elementFromPoint(e.clientX, e.clientY);
            const tile = el?.closest("[data-file-id]") as HTMLElement | null;
            const tid = tile?.dataset.fileId;
            if (tid) {
              const ti = indexOf.get(tid);
              if (ti !== undefined && ti !== dragFrom.current) selectRange(dragFrom.current, ti, true);
            }
          }
        }}
        onPointerUp={() => {
          if (longPressTimer.current) {
            clearTimeout(longPressTimer.current);
            longPressTimer.current = null;
          }
        }}
        onPointerCancel={() => {
          // browser took over the gesture (touch-action: pan-y scroll) — cancel the
          // long-press so scrolling never selects a tile
          if (longPressTimer.current) {
            clearTimeout(longPressTimer.current);
            longPressTimer.current = null;
          }
        }}
        onPointerEnter={(e) => {
          if (e.pointerType !== "touch") {
            hoverAt.current = performance.now();
            lastPointer.current = { x: e.clientX, y: e.clientY };
          }
          // mouse/pen drag-select; touch scroll fires pointerenter too but dragFrom
          // stays -1 on touch (long-press branch), so this never fires for touch
          if (dragFrom.current >= 0 && (e.buttons & 1) === 1 && dragFrom.current !== index && e.pointerType !== "touch") {
            // additive: dragging extends the selection, never de-selects tiles picked earlier
            selectRange(dragFrom.current, index, true);
            dragged.current = true;
          }
        }}
      >
        <button
          type="button"
          className="tile-open"
          aria-label={`Open ${f.mediaType} ${index + 1}`}
          onClick={(e) => onTileClick(e, f, index)}
          // Space must never activate (= open) the tile; the grid handles Space itself.
          // keyup too: Firefox fires the Space click on keyup.
          onKeyDown={(e) => e.key === " " && e.preventDefault()}
          onKeyUp={(e) => e.key === " " && e.preventDefault()}
        >
          <ThumbImg id={f.id} />
          {(f.mediaType === "video" || f.animated) && animatedVideoThumbnails && (
            <VideoThumbPreview id={f.id} scrollRootRef={scrollRef} paused={Boolean(viewerId)} />
          )}
          <span className="ovl" />
          {tagBadges && showThumbnailTags && (
            <TileTags
              id={f.id}
              tags={f.tags}
              context={tagBadges.context}
              leafOnly={isNarrow}
              tileWidth={innerWidth}
              tileHeight={innerHeight}
              isVideo={f.mediaType === "video"}
              hoverPanel={tagHoverPanel && !isNarrow}
              blacklist={tagBlacklist}
            />
          )}
        </button>
        {tileActions ? (
          tileActions(f)
        ) : (
          <button
            type="button"
            className="check"
            aria-label={`Select ${f.mediaType} ${index + 1}`}
            aria-pressed={selection.has(f.id)}
            onClick={(e) => {
              e.stopPropagation();
              anchor.current = index;
              toggle(f.id);
            }}
          >
            {selection.has(f.id) ? <Icon name="check" /> : null}
          </button>
        )}
        {onContextMenu && (
          <button
            type="button"
            className="tile-menu"
            aria-label={`Actions for ${f.mediaType} ${index + 1}`}
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              onContextMenu({ ...e, clientX: r.left, clientY: r.bottom }, f.id, gridActions);
            }}
          ><Icon name="more" /></button>
        )}
        {f.mediaType === "video" && (
          <div className="badge">{formatDuration(f.duration)}</div>
        )}
        {f.favorite && <div className="tile-fav" title="Favorite"><Icon name="heart" size={14} /></div>}
      </div>
    );
  };

  const hasExtraControls = Boolean(
    suggestionMode ||
    Boolean(toolbarActions) ||
    (source.kind === "files" && (source.pathPrefix ?? source.tag)),
  );
  const extraControls = hasExtraControls ? (
    <div className="gallery-extra-controls">
      {suggestionMode && (
        <button type="button" className="btn" disabled={searchQ.isFetching} onClick={() => void searchQ.refetch()}>
          Refresh suggestions
        </button>
      )}
      {toolbarActions}
      {source.kind === "files" && (source.pathPrefix ?? source.tag) && (
        <label className="flex items-center gap-1 text-xs text-fg-muted" title="Include files from subfolders/subtags">
          <input type="checkbox" checked={includeKids} onChange={(e) => setIncludeKids(e.target.checked)} />
          {source.pathPrefix ? "Subfolders" : "Subtags"}
        </label>
      )}
    </div>
  ) : null;

  const viewMenuControl = (
    <div className="gallery-view-menu-wrap" ref={viewMenuRef}>
      <button
        type="button"
        className={`btn gallery-view-btn ${viewMenuOpen ? "on" : ""}`}
        aria-label="View options"
        aria-expanded={viewMenuOpen}
        aria-haspopup="dialog"
        title="View options (size, layout, sort, grouping)"
        onClick={() => setViewMenuOpen((v) => !v)}
      >
        <Icon name="sliders" size={16} />
      </button>
      {viewMenuOpen && (
        <div className="gallery-view-popover" role="dialog" aria-label="View options">
          <div className="gallery-view-section">
            <span className="gallery-view-label">Thumbnail size</span>
            <div className="seg seg-fill" role="group" aria-label="Thumbnail size">
              {(["small", "medium", "large"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  className={size === s ? "on" : ""}
                  aria-label={`${s} thumbnails`}
                  aria-pressed={size === s}
                  onClick={() => changeSize(s)}
                >
                  {s === "small" ? "Small" : s === "medium" ? "Medium" : "Large"}
                </button>
              ))}
            </div>
          </div>
          {!isNarrow && (
            <div className="gallery-view-section">
              <span className="gallery-view-label">Layout</span>
              <div className="seg seg-fill" role="group" aria-label="Thumbnail layout">
                {(["horizontal", "vertical", "square"] as const).map((l) => (
                  <button
                    key={l}
                    type="button"
                    className={layout === l ? "on" : ""}
                    aria-pressed={layout === l}
                    title={l === "horizontal" ? "Full thumbnails in rows" : l === "vertical" ? "Full thumbnails in columns" : "Cropped square thumbnails"}
                    onClick={() => changeLayout(l)}
                  >
                    {l === "horizontal" ? "Rows" : l === "vertical" ? "Columns" : "Square"}
                  </button>
                ))}
              </div>
            </div>
          )}
          {source.kind !== "ids" && (
            <div className="gallery-view-section">
              <label className="gallery-view-label" htmlFor={`${scrollId}-sort`}>Sort</label>
              <select
                id={`${scrollId}-sort`}
                aria-label="Sort images"
                title={vectorMode ? "Semantic searches are ranked by similarity" : undefined}
                disabled={vectorMode}
                className="input w-full"
                value={sort}
                onChange={(e) => setSort(e.target.value as Sort)}
              >
                <option value="date">Date</option>
                {supportsSimilarity && (
                  <option value="similarity">
                    {clusterSimilarityMode ? "Most typical" : colorSimilarityMode ? "Color match" : "Similarity"}
                  </option>
                )}
                <option value="name">Name</option>
                <option value="size">Size</option>
                <option value="random">Random</option>
              </select>
            </div>
          )}
          {source.kind !== "ids" && sort === "date" && (
            <div className="gallery-view-section">
              <span className="gallery-view-label">Group by</span>
              <div className="seg seg-fill" role="group" aria-label="Group images">
                {(["day", "month", "year"] as const).map((g) => (
                  <button
                    key={g}
                    type="button"
                    className={grouping === g ? "on" : ""}
                    aria-pressed={grouping === g}
                    onClick={() => setGrouping(g)}
                  >
                    {g === "day" ? "Day" : g === "month" ? "Month" : "Year"}
                  </button>
                ))}
              </div>
            </div>
          )}
          {tagBadges && (
            <div className="gallery-view-section">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-fg">
                <input
                  type="checkbox"
                  checked={showThumbnailTags}
                  onChange={(e) => changeShowThumbnailTags(e.target.checked)}
                />
                Show tags on thumbnails
              </label>
            </div>
          )}
        </div>
      )}
    </div>
  );

  const selectionControls = selection.size > 0 ? (
    <div className="gallery-toolbar-end">
      <span className="text-xs text-fg-subtle">{selection.size} selected</span>
      <button type="button" className="btn" disabled={selectingAll} aria-busy={selectingAll} onClick={selectAll}>{selectingAll ? "Selecting…" : "Select all"}</button>
      <button type="button" className="btn" title="Clear selection" aria-label="Clear selection" onClick={() => onSelectionChange(new Set())}>
        <Icon name="close" />
      </button>
      <button type="button" className="btn" disabled={selectingAll} title="Selection actions" aria-label="Selection actions" onClick={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const first = selection.values().next().value;
        // the page's file menu acts on the whole selection when given a selected
        // id, so this gets queue/send-to/palette/similar too, not just tagging
        if (onContextMenu && first) onContextMenu({ ...e, clientX: rect.left, clientY: rect.bottom + 8 }, first, gridActions);
        else setSelMenu({ x: rect.left, y: rect.bottom + 8 });
      }}>
        <Icon name="more" />
      </button>
      <button
        type="button"
        className={`btn ${allSelectedFav ? "fav-on text-accent" : ""}`}
        disabled={selectingAll || favorite.isPending}
        title={allSelectedFav ? `Remove from favorites (${FILE_SHORTCUTS.favorite.hint()})` : `Add to favorites (${FILE_SHORTCUTS.favorite.hint()})`}
        aria-label={allSelectedFav ? "Remove selection from favorites" : "Add selection to favorites"}
        aria-pressed={allSelectedFav}
        onClick={() => favorite.mutate({ fileIds: [...selection] })}
      >
        <Icon name="heart" />
      </button>
    </div>
  ) : null;

  const showMobileSecondary = isNarrow && (selection.size > 0 || (Boolean(toolbarSearch) && hasExtraControls));

  return (
    <div className="media-grid-root flex min-h-0 flex-1 flex-col" data-has-selection={selection.size > 0 ? "true" : undefined}>
      {toolbar && (
        <div className="gallery-toolbar" data-has-selection={selection.size > 0 ? "true" : undefined}>
          <div className="gallery-toolbar-primary">
            {toolbarSearch && <div className="gallery-search">{toolbarSearch}</div>}
            {viewMenuControl}
            {(!isNarrow || !toolbarSearch) && extraControls}
            {!isNarrow && selectionControls}
          </div>
          {showMobileSecondary && (
            <div className="gallery-toolbar-secondary">
              {toolbarSearch && extraControls}
              {selectionControls}
            </div>
          )}
        </div>
      )}
      <div className="relative flex min-h-0 flex-1">
        <div
          id={scrollId}
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            updateScrollTop(el.scrollTop);
            mobileChrome.reportScroll(el.scrollTop, el.clientHeight, el.scrollHeight);
          }}
          className="media-grid-scroll scroll-thin min-w-0 flex-1 select-none overflow-y-auto px-4 pb-10"
          style={{ touchAction: "pan-y", overflowAnchor: "none" }}
        >
        <div ref={headerRef} className="mobile-chrome-spacer flow-root">
          {header}
          {searchNotice && <p role="status" className="state-message">{searchNotice}</p>}
        </div>
        {!timelineMode && activeQuery.isError && (
          <div role="alert" className="state-message">
            <p>Could not load images. {activeQuery.error.message}</p>
            <button className="btn mt-2" onClick={() => void activeQuery.refetch()}>Try again</button>
          </div>
        )}
        {!timelineMode && items.length === 0 && activeQuery.isLoading && (
          <p role="status" className="state-message">Loading images…</p>
        )}
        {!timelineMode && items.length === 0 && !activeQuery.isLoading && !activeQuery.isError && (
          <div className="empty-state">{emptyState ?? "Nothing here yet."}</div>
        )}
        {effectiveLayout !== "vertical" && rows.length > 0 && (
          <div style={{ height: rowVirtualizer.getTotalSize(), position: "relative" }}>
            {rowVirtualizer.getVirtualItems().flatMap((vr) => {
              const row = rows[vr.index]!;
              if (row.type === "tiles") {
                // Render tiles as flat direct children keyed by file id so hiding a
                // tile shifts surviving thumbnails (including across row wraps) via
                // transform without unmounting/reloading their <img> elements.
                const avail = isSquare ? width - squareEdgePad(isNarrow) : width - 36;
                const y = vr.start - headerHeight + pad;
                const groups = chunkGroups(row.files, row.groupSizes);
                const groupGap = row.groupSizes ? PACK_GAP : tileGap;
                let x = 0;
                const out: React.ReactNode[] = [];
                for (let gi = 0; gi < groups.length; gi++) {
                  const gf = groups[gi]!;
                  if (gi > 0) x += groupGap;
                  for (let fi = 0; fi < gf.length; fi++) {
                    const f = gf[fi]!;
                    if (fi > 0) x += tileGap;
                    const w = tileWidth(f, row.height, avail, isSquare, isNarrow);
                    const left = x;
                    x += w;
                    out.push(
                      <div
                        key={`tile:${f.id}`}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: w,
                          height: row.height,
                          padding: `0 ${pad}px`,
                          transform: `translate3d(${left}px, ${y}px, 0)`,
                        }}
                      >
                        {renderTileSized(f, Math.max(0, w - 2 * pad), row.height)}
                      </div>,
                    );
                  }
                }
                return out;
              }
              return (
                <div
                  key={vr.key}
                  data-index={vr.index}
                  ref={timelineMode ? undefined : rowVirtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vr.start - headerHeight}px)`,
                    height: timelineMode ? vr.size : undefined,
                  }}
                >
                  {row.type === "placeholder" ? (
                    <div className="tl-placeholder" style={{ height: row.height }} role={monthQueries[row.monthIndex]?.error ? "alert" : "status"}>
                      <div className="state-message">
                        {monthQueries[row.monthIndex]?.error ? <>
                          <p>Could not load images. {monthQueries[row.monthIndex]?.error?.message}</p>
                          <button className="btn mt-2" onClick={() => void monthQueries[row.monthIndex]?.refetch()}>Try again</button>
                        </> : "Loading images…"}
                      </div>
                    </div>
                  ) : (
                    <div className="ghead" style={{ gap: PACK_GAP }}>
                      {row.segs.map((s, i) => (
                        <div key={i} className="gseg" style={s.width ? { width: s.width, flex: "none" } : undefined}>
                          <button
                            type="button"
                            className={`gh-check ${s.ids.every((id) => selection.has(id)) ? "on" : ""}`}
                            title="Select group"
                            aria-label={`Select all from ${s.label}`}
                            aria-pressed={s.ids.every((id) => selection.has(id))}
                            onClick={() => toggleGroup(s.ids)}
                          >
                            {s.ids.every((id) => selection.has(id)) ? <Icon name="check" /> : null}
                          </button>
                          <div className="gseg-label">{s.label}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {effectiveLayout === "vertical" && (
          <div style={{ height: masonry.height, position: "relative" }}>
            {(() => {
              const overscanPx = Math.max(1200, rowH * 6);
              const minY = Math.max(0, scrollTop - headerHeight - overscanPx);
              const maxY = scrollTop - headerHeight + (viewportHeight || 1000) + overscanPx;
              return masonry.items
                .filter((c) => c.top + c.height >= minY && c.top <= maxY)
                .map((c) => (
                  <div
                    key={`tile:${c.file.id}`}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: colWidth,
                      height: c.height,
                      padding: PAD,
                      transform: `translate3d(${c.left}px, ${c.top}px, 0)`,
                    }}
                  >
                    {renderTileSized(c.file, Math.max(0, colWidth - 2 * PAD), Math.max(0, c.height - 2 * PAD))}
                  </div>
                ));
            })()}
          </div>
        )}
        {!timelineMode && items.length > 0 && activeQuery.isFetching && <p role="status" className="state-message">Loading images…</p>}
        </div>
        {showTimeline && (
          <TimelineScrubber buckets={buckets ?? []} heights={scrubberHeights} active={activeMonth} onSeek={seekToBucket} controls={scrollId} />
        )}
      </div>
      {viewerId && <Viewer fileId={viewerId} onClose={closeViewer} />}
      {selMenu && (
        <ContextMenu
          x={selMenu.x}
          y={selMenu.y}
          onClose={() => setSelMenu(null)}
          items={[
            { label: "Add tag…", hint: FILE_SHORTCUTS.addTag.hint(), onClick: () => { tagAdded.current = false; setTagPrompt({ mode: "add", fileIds: [...selection] }); } },
            { label: "Remove tag…", hint: FILE_SHORTCUTS.removeTag.hint(), onClick: () => { tagAdded.current = false; setTagPrompt({ mode: "remove", fileIds: [...selection] }); } },
            "sep",
            { label: "Invert selection", hint: FILE_SHORTCUTS.invert.hint(), onClick: gridActions.invertSelection },
          ]}
        />
      )}
      {tagPrompt && (
        <TagPromptDialog
          title={tagPrompt.mode === "add" ? "Add tags" : "Remove tags"}
          label={`Tags to ${tagPrompt.mode} on ${tagPrompt.fileIds.length} file${tagPrompt.fileIds.length === 1 ? "" : "s"}`}
          confirmLabel={tagPrompt.mode === "add" ? "Add" : "Remove"}
          suggestFor={tagPrompt.mode === "add" ? tagPrompt.fileIds : undefined}
          removeFor={tagPrompt.mode === "remove" ? tagPrompt.fileIds : undefined}
          onSubmit={(tags) => {
            if (tagPrompt.mode === "add" && tags.length > 0) tagAdded.current = true;
            setTags.mutate({
              fileIds: tagPrompt.fileIds,
              add: tagPrompt.mode === "add" ? tags : [],
              remove: tagPrompt.mode === "remove" ? tags : [],
            });
          }}
          onClose={() => {
            if (tagAdded.current) onSelectionChange(new Set());
            tagAdded.current = false;
            setTagPrompt(null);
          }}
        />
      )}
    </div>
  );

  function renderTileSized(f: FileSummary, innerWidth?: number, innerHeight?: number) {
    return (
      <div style={{ width: "100%", height: "100%" }}>{renderTile(f, innerWidth, innerHeight)}</div>
    );
  }
}

/** A thumbnail's tags as badges along its bottom edge. Uses tags embedded in
 *  `FileSummary` (fetched in one batched query per grid page); falls back to
 *  `tags.forFiles` only when a caller omits them. Progressively condenses to
 *  stay within 2 rows and reveals the full grouped list when hovering the tag
 *  rows (if enabled in Settings). */
function TileTags({
  id,
  tags,
  context,
  leafOnly,
  tileWidth,
  tileHeight,
  isVideo,
  hoverPanel,
  blacklist,
}: {
  id: string;
  tags?: string[];
  context?: string | null;
  leafOnly?: boolean;
  tileWidth?: number;
  tileHeight?: number;
  isVideo?: boolean;
  hoverPanel?: boolean;
  blacklist?: TagBlacklist | null;
}) {
  const q = api.tags.forFiles.useQuery({ fileIds: [id] }, { enabled: tags === undefined, staleTime: 60_000 });
  const raw = tags ?? q.data;
  const availableWidth = tileWidth !== undefined ? Math.max(0, tileWidth - 12) : undefined;
  const layout = useMemo(
    () => layoutTileTags(raw ?? [], context, { leafOnly, availableWidth, blacklist }),
    [raw, context, leafOnly, availableWidth, blacklist],
  );
  if (!layout.pills.length) return null;
  const showHoverPanel = Boolean(hoverPanel && (layout.tier > 1 || layout.hiddenCount > 0) && layout.groups.length > 0);
  const panelMaxHeight = tileHeight ? Math.max(72, tileHeight - (isVideo ? 42 : 16)) : undefined;
  return (
    <span
      className="tile-tags"
      data-tier={layout.tier}
      data-hover-panel={showHoverPanel ? "true" : undefined}
    >
      <span className="tile-tags-rows">
        {layout.pills.map((p) => (
          <span
            key={p.key}
            className={`tile-tag${p.overflow ? " tile-tag-more" : ""}`}
            title={p.title}
          >
            {p.prefix ? <><span className="tile-tag-pfx">{p.prefix}/</span>{p.label}</> : p.label}
          </span>
        ))}
      </span>
      {showHoverPanel && (
        <span
          className="tile-tags-panel scroll-thin"
          style={panelMaxHeight ? { maxHeight: panelMaxHeight } : undefined}
        >
          {layout.groups.map((g, gi) => (
            <span key={g.parent ?? `__flat_${gi}`} className="tile-tags-panel-group">
              {g.parent && <span className="tile-tags-panel-parent">{g.parent}/</span>}
              <span className="tile-tags-panel-leaves">
                {g.items.map((item) => (
                  <span
                    key={item.full}
                    className={`tile-tags-panel-chip${item.hidden ? " tile-tags-panel-chip-hidden" : ""}`}
                    title={item.full}
                  >
                    {item.leaf}
                  </span>
                ))}
              </span>
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

/** Thumb with placeholder + retry while the thumbnail is still being generated. */
function ThumbImg({ id }: { id: string }) {
  const [retry, setRetry] = useState(0);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    // ponytail: fixed 2s poll, capped at ~1 min (files that can never thumb just stay blank)
    if (!missing || retry >= 30) return;
    const t = setTimeout(() => {
      setMissing(false);
      setRetry((r) => r + 1);
    }, 2000);
    return () => clearTimeout(t);
  }, [missing, retry]);
  if (missing) return <div className="thumb-wait" />;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={thumbUrl(id, retry)}
      alt=""
      decoding="async"
      draggable={false}
      onError={() => setMissing(true)}
    />
  );
}

/** Split a tiles row back into per-group chunks (packed rows keep group gaps). */
function chunkGroups(files: FileSummary[], sizes?: number[]): FileSummary[][] {
  if (!sizes) return [files];
  const out: FileSummary[][] = [];
  let i = 0;
  for (const s of sizes) {
    out.push(files.slice(i, i + s));
    i += s;
  }
  return out;
}

export function formatDuration(d: number | null): string {
  if (!d) return "0:00";
  const m = Math.floor(d / 60);
  const s = Math.floor(d % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** `items` in the order of `ids` (ids without a loaded row are skipped). */
function inIdOrder(items: FileSummary[], ids: string[]): FileSummary[] {
  const byId = new Map(items.map((f) => [f.id, f]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/** Replace the browser's drag ghost with a 50%-opacity copy of the tile's
 *  thumbnail so the drop indicator underneath stays visible. Drawn to a canvas
 *  (synchronous, unlike a cloned <img>) that only lives for the snapshot. */
function setTranslucentDragImage(e: React.DragEvent<HTMLElement>) {
  const img = e.currentTarget.querySelector("img");
  if (!img?.complete || !img.naturalWidth) return; // keep the default ghost
  const r = e.currentTarget.getBoundingClientRect();
  const canvas = document.createElement("canvas");
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(r.width * dpr);
  canvas.height = Math.round(r.height * dpr);
  canvas.style.cssText = `position:fixed;top:-10000px;left:-10000px;width:${r.width}px;height:${r.height}px;pointer-events:none`;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  // object-fit: cover crop, matching the tile
  const scale = Math.max(canvas.width / img.naturalWidth, canvas.height / img.naturalHeight);
  const sw = canvas.width / scale;
  const sh = canvas.height / scale;
  ctx.globalAlpha = 0.5;
  ctx.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
  document.body.appendChild(canvas);
  e.dataTransfer.setDragImage(canvas, e.clientX - r.left, e.clientY - r.top);
  setTimeout(() => canvas.remove(), 0);
}
