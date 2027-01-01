import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ failed: false, extraFiles: false, duplicatePages: false, timeline: false, loadedMonth: false, firstPagePending: false, monthFailed: false, monthCount: 600, monthSeeds: 0, monthRequests: 0, narrow: false, defaultLayout: undefined as "horizontal" | "vertical" | "square" | undefined, animatedVideoThumbnails: undefined as boolean | undefined, mediaType: "image" as "image" | "video", animated: undefined as boolean | undefined, showThumbnailTags: undefined as boolean | undefined, thumbnailTagHoverPanel: undefined as boolean | undefined, thumbnailTagExclude: undefined as string[] | undefined, customTags: undefined as string[] | undefined, customWidth: undefined as number | undefined, searchOptions: {} as { staleTime?: string }, tagQueryEnabled: [] as boolean[], idsQuery: vi.fn(), patchSettings: vi.fn(), notify: vi.fn(), selectAll: undefined as (() => Promise<void>) | undefined, rowSizes: [] as number[] }));
// Capture the rendered control to exercise its async handler without a DOM dependency.
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  return { ...runtime, jsxDEV: (...args: Parameters<typeof runtime.jsxDEV>) => {
    const [type, props] = args;
    const button = props as { children?: unknown; onClick?: () => Promise<void> };
    if (type === "button" && button.children === "Select all") state.selectAll = button.onClick;
    return runtime.jsxDEV(...args);
  } };
});
vi.mock("refr/app/_components/action-feedback", () => ({ useActionFeedback: () => state.notify }));
vi.mock("refr/lib/media-query", async (original) => {
  const mod = await original<typeof import("refr/lib/media-query")>();
  return { ...mod, useMediaQuery: (q: string) => q === mod.NARROW_MEDIA_QUERY && state.narrow };
});
vi.mock("next/navigation", () => ({
  usePathname: () => "/queue", useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(),
}));
vi.mock("refr/app/_components/viewer", () => ({ Viewer: () => null }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize?: (index: number) => number }) => {
    state.rowSizes = Array.from({ length: count }, (_, index) => estimateSize?.(index) ?? 300);
    let start = 0;
    const items = state.rowSizes.map((size, index) => {
      const item = { index, key: index, start, size };
      start += size;
      return item;
    });
    return {
      getVirtualItems: () => items,
      getTotalSize: () => start,
      measureElement: vi.fn(),
    };
  },
}));
vi.mock("refr/trpc/react", () => {
  const makeFile = () => ({ id: "ui1", mediaType: state.mediaType, animated: state.animated, width: state.customWidth ?? 100, height: 100, duration: state.mediaType === "video" ? 10 : null, mtime: 0, tags: state.customTags ?? ["reference/pose"] });
  const query = () => {
    const file = makeFile();
    const extra = [file, { ...file, id: "ui2", width: 200 }, { ...file, id: "ui3", width: 50 }];
    const pages = state.duplicatePages
      ? [{ items: [file, { ...file, id: "ui2", width: 200 }] }, { items: [{ ...file, id: "ui2", width: 200 }, { ...file, id: "ui3", width: 50 }] }]
      : [{ items: state.extraFiles ? extra : [file] }];
    return {
    data: state.failed || state.firstPagePending ? undefined : {
      items: state.extraFiles ? extra : [file],
      pages,
    },
    isError: state.failed, error: new Error("offline"), isLoading: state.firstPagePending, isFetching: state.firstPagePending,
    dataUpdatedAt: 1000,
    fetchNextPage: vi.fn(), fetchPreviousPage: vi.fn(), refetch: vi.fn(),
  }; };
  const mutation = () => ({ isPending: false, mutate: vi.fn(), mutateAsync: async () => ({ changes: [] }) });
  const timeline = () => ({ data: state.timeline ? [{ year: 1970, month: 1, count: state.monthCount, minMtime: 0, maxMtime: 0 }] : undefined });
  const month = (_input: unknown, options: { initialData?: { items: ReturnType<typeof makeFile>[] }; enabled?: boolean }) => options;
  return { api: {
    useUtils: () => ({ client: { files: { ids: { query: state.idsQuery } } } }),
    useQueries: (getQueries: (t: { files: { list: typeof month }; search: { query: typeof month } }) => ReturnType<typeof month>[], options: { combine: (results: { data?: { items: ReturnType<typeof makeFile>[] }; error: Error | null; refetch: () => void }[]) => unknown }) => {
      const file = makeFile();
      const queries = getQueries({ files: { list: month }, search: { query: month } });
      state.monthSeeds = queries.filter((q) => q.initialData).length;
      state.monthRequests = queries.filter((q) => q.enabled && !q.initialData).length;
      return options.combine(queries.map((q) => ({ data: state.loadedMonth ? { items: [file] } : q.initialData, error: state.failed || state.monthFailed ? new Error("offline") : null, refetch: vi.fn() })));
    },
    files: { list: { useQuery: query, useInfiniteQuery: query }, timeline: { useQuery: timeline }, setFavorite: { useMutation: mutation } },
    search: { query: { useInfiniteQuery: (_input: unknown, options: { staleTime?: string }) => { state.searchOptions = options; return query(); } }, timeline: { useQuery: timeline } },
    settings: { get: { useQuery: () => ({ data: (state.defaultLayout !== undefined || state.animatedVideoThumbnails !== undefined || state.showThumbnailTags !== undefined || state.thumbnailTagHoverPanel !== undefined || state.thumbnailTagExclude !== undefined) ? { ...(state.defaultLayout ? { defaultThumbnailLayout: state.defaultLayout } : {}), ...(state.animatedVideoThumbnails !== undefined ? { animatedVideoThumbnails: state.animatedVideoThumbnails } : {}), ...(state.showThumbnailTags !== undefined ? { showThumbnailTags: state.showThumbnailTags } : {}), ...(state.thumbnailTagHoverPanel !== undefined ? { thumbnailTagHoverPanel: state.thumbnailTagHoverPanel } : {}), ...(state.thumbnailTagExclude !== undefined ? { thumbnailTagExclude: state.thumbnailTagExclude } : {}) } : undefined }) }, patch: { useMutation: () => ({ isPending: false, mutate: state.patchSettings }) } },
    tags: {
      forFiles: { useQuery: (_input: unknown, options?: { enabled?: boolean }) => { state.tagQueryEnabled.push(options?.enabled ?? true); return { data: [] }; } },
      setTags: { useMutation: mutation },
      undo: { useMutation: mutation },
    },
  } };
});

it.each(["files", "search"] as const)("starts thumbnails from the first page before its full timeline month loads (%s)", (kind) => {
  state.timeline = true;
  const source = kind === "files" ? { kind } : { kind, tokens: [] };
  const render = () => renderToStaticMarkup(createElement(MediaGrid, { source, selection: new Set<string>(), onSelectionChange: vi.fn() }));
  try {
    state.firstPagePending = true;
    const loading = render();
    expect(loading).toContain('role="scrollbar"');
    expect(loading).toContain('class="tl-placeholder"');
    expect(loading).not.toContain("Nothing here yet");
    expect(loading).not.toContain('data-file-id="ui1"');
    expect(state.monthRequests).toBe(0); // wait for the first page before deciding what needs fetching
    state.firstPagePending = false;
    const preview = render();
    expect(preview).toContain('data-file-id="ui1"');
    expect(preview).toContain('class="tl-placeholder"'); // room remains for the rest of the month
    state.monthFailed = true;
    expect(render()).toContain('data-file-id="ui1"'); // a background failure must not erase the preview
    expect(render()).toContain("Try again");
    state.monthFailed = false;
    state.failed = true;
    expect(render()).toContain("Could not load images. offline");
    expect(render()).toContain("Try again");
    state.failed = false;
    state.loadedMonth = true;
    const loaded = render();
    expect(loaded.match(/data-file-id="ui1"/g)).toHaveLength(1);
    expect(loaded).not.toContain('class="tl-placeholder"');
  } finally { state.timeline = false; state.loadedMonth = false; state.failed = false; state.firstPagePending = false; state.monthFailed = false; }
});

it.each(["files", "search"] as const)("seeds a fully covered month without another metadata request (%s)", (kind) => {
  state.timeline = true;
  state.monthCount = 1;
  const source = kind === "files" ? { kind } : { kind, tokens: [] };
  try {
    const html = renderToStaticMarkup(createElement(MediaGrid, { source, selection: new Set<string>(), onSelectionChange: vi.fn() }));
    expect(html).toContain('data-file-id="ui1"');
    expect(html).not.toContain('class="tl-placeholder"');
    expect(state.monthSeeds).toBe(1);
    expect(state.monthRequests).toBe(0);
  } finally { state.timeline = false; state.monthCount = 600; }
});

import { MediaGrid } from "refr/app/_components/media-grid";
import { Tree } from "refr/app/_components/tree";
import { dedupeFiles } from "refr/lib/grid-rows";

it.each(["folder", "tag"] as const)("selects every matching browse ID across pages, not just loaded thumbnails (%s)", async (kind) => {
  state.idsQuery.mockReset()
    .mockResolvedValueOnce({ ids: ["ui1", "unloaded-1"], nextCursor: "unloaded-1" })
    .mockResolvedValueOnce({ ids: ["unloaded-2", "unloaded-3"], nextCursor: null });
  const onSelectionChange = vi.fn();
  const filter = kind === "folder" ? { pathPrefix: "/select-all/folder" } : { tag: "select-all/tag" };
  renderToStaticMarkup(createElement(MediaGrid, { source: { kind: "files", ...filter }, selection: new Set(["ui1"]), onSelectionChange }));
  await state.selectAll!();
  expect(onSelectionChange).toHaveBeenCalledExactlyOnceWith(new Set(["ui1", "unloaded-1", "unloaded-2", "unloaded-3"]));
  expect(state.idsQuery).toHaveBeenCalledTimes(2);
  expect(state.idsQuery.mock.calls[0]?.[0]).toMatchObject({ ...filter, recursive: true, cursor: null });
  expect(state.idsQuery.mock.calls[1]?.[0]).toMatchObject({ ...filter, recursive: true, cursor: "unloaded-1" });
  expect(state.idsQuery.mock.calls[0]?.[1]).toMatchObject({ signal: expect.any(AbortSignal) });
});

it("leaves the existing selection intact if an ID page fails", async () => {
  state.idsQuery.mockReset()
    .mockResolvedValueOnce({ ids: ["ui1", "unloaded"], nextCursor: "unloaded" })
    .mockRejectedValueOnce(new Error("offline"));
  state.notify.mockClear();
  const onSelectionChange = vi.fn();
  renderToStaticMarkup(createElement(MediaGrid, { source: { kind: "files", tag: "select-all" }, selection: new Set(["ui1"]), onSelectionChange }));
  await state.selectAll!();
  expect(onSelectionChange).not.toHaveBeenCalled();
  expect(state.notify).toHaveBeenCalledWith({ message: "offline", error: true });
});

it.each(["search", "ids"] as const)("keeps the existing select-all behavior outside browse (%s)", async (kind) => {
  state.idsQuery.mockClear();
  const onSelectionChange = vi.fn();
  const source = kind === "search" ? { kind, tokens: [] } : { kind, ids: ["ui1"] };
  renderToStaticMarkup(createElement(MediaGrid, { source, selection: new Set(["ui1"]), onSelectionChange }));
  await state.selectAll!();
  expect(onSelectionChange).toHaveBeenCalledExactlyOnceWith(new Set(["ui1"]));
  expect(state.idsQuery).not.toHaveBeenCalled();
});

it("renders separate keyboard controls and distinguishes failed queries from empty lists", () => {
  const props = { source: { kind: "ids" as const, ids: ["ui1"] }, selection: new Set<string>(), onSelectionChange: vi.fn(), onContextMenu: vi.fn() };
  const grid = renderToStaticMarkup(createElement(MediaGrid, props));
  expect(state.rowSizes).toEqual([310]); // 300px row + 10px between images, matching horizontal padding + gap
  expect(grid).toContain("padding:0 3px;transform:translate3d(0px, 3px, 0)");
  for (const name of ["Open image 1", "Select image 1", "Actions for image 1"]) expect(grid).toContain(`aria-label="${name}"`);
  expect(grid).not.toMatch(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<button/);
  const tree = renderToStaticMarkup(createElement(Tree, {
    roots: [{ key: "root", name: "Root", hasChildren: true }], loadChildren: async () => [], selected: "root", onSelect: vi.fn(), onContext: vi.fn(),
  }));
  expect(tree).toContain('aria-label="Expand Root"');
  expect(tree).toContain('aria-label="Actions for Root"');
  state.failed = true;
  const failed = renderToStaticMarkup(createElement(MediaGrid, props));
  expect(failed).toContain("Could not load images");
  expect(failed).toContain("Try again");
  expect(failed).not.toContain("Nothing here yet");
  state.failed = false;
});

it("uses static candidates only for suggest searches and exposes manual refresh", () => {
  const token = { kind: "tag" as const, tag: "suggest:figure", negate: false, exact: false, or: false, wildcard: false };
  const props = { source: { kind: "search" as const, tokens: [token] }, selection: new Set<string>(), onSelectionChange: vi.fn() };
  const suggestions = renderToStaticMarkup(createElement(MediaGrid, props));
  expect(state.searchOptions.staleTime).toBe("static");
  expect(suggestions).toContain("Refresh suggestions");
  renderToStaticMarkup(createElement(MediaGrid, { ...props, source: { kind: "search", tokens: [{ ...token, tag: "figure" }] } }));
  expect(state.searchOptions.staleTime).toBeUndefined();
});

it("hides reviewed thumbnails and restores their original layout on undo", () => {
  const props = { source: { kind: "ids" as const, ids: ["ui1"] }, selection: new Set<string>(), onSelectionChange: vi.fn() };
  const shown = renderToStaticMarkup(createElement(MediaGrid, props));
  const hidden = renderToStaticMarkup(createElement(MediaGrid, { ...props, hiddenIds: new Set(["ui1"]) }));
  expect(hidden).not.toContain('aria-label="Open image 1"');
  const restored = renderToStaticMarkup(createElement(MediaGrid, { ...props, hiddenIds: new Set<string>() }));
  expect(restored).toBe(shown);

  // Hiding the first tile shifts surviving flat tiles left via transform without nesting row wrappers
  state.extraFiles = true;
  try {
    const multiProps = { source: { kind: "ids" as const, ids: ["ui1", "ui2", "ui3"] }, selection: new Set<string>(), onSelectionChange: vi.fn() };
    const beforeHide = renderToStaticMarkup(createElement(MediaGrid, multiProps));
    const afterHide = renderToStaticMarkup(createElement(MediaGrid, { ...multiProps, hiddenIds: new Set(["ui1"]) }));
    expect(beforeHide).toContain('transform:translate3d(310px, 3px, 0)');
    expect(afterHide).toContain('transform:translate3d(0px, 3px, 0)');
    expect(afterHide).not.toContain('data-file-id="ui1"');
    expect(afterHide).toContain('data-file-id="ui2"');
    expect(afterHide).toContain('data-file-id="ui3"');
  } finally {
    state.extraFiles = false;
  }
});

it.each(["ids", "search"] as const)("shifts fixed-height thumbnails and restores them on undo (%s)", (kind) => {
  state.extraFiles = true;
  try {
    const source = kind === "ids" ? { kind, ids: ["ui1", "ui2", "ui3"] } : { kind, tokens: [{ kind: "tag" as const, tag: "suggest:figure", negate: false, exact: false, or: false, wildcard: false }] };
    const props = { source, selection: new Set<string>(), onSelectionChange: vi.fn() };
    const shown = renderToStaticMarkup(createElement(MediaGrid, props));
    const hidden = renderToStaticMarkup(createElement(MediaGrid, { ...props, hiddenIds: new Set(["ui2"]) }));
    const ids = (markup: string) => [...markup.matchAll(/data-file-id="([^"]+)"/g)].map((match) => match[1]);
    expect(ids(shown)).toEqual(["ui1", "ui2", "ui3"]);
    expect(ids(hidden)).toEqual(["ui1", "ui3"]);
    const sizes = (markup: string) => [...markup.matchAll(/width:([\d.]+)px;height:([\d.]+)px;padding/g)].map((match) => [match[1], match[2]]);
    const originalSizes = sizes(shown);
    expect(originalSizes).toHaveLength(3);
    expect(originalSizes.every((size) => size[1] === "300")).toBe(true);
    expect(sizes(hidden)).toEqual([originalSizes[0], originalSizes[2]]);
    expect(originalSizes[1]).not.toEqual(originalSizes[2]); // different aspect ratios
    expect(renderToStaticMarkup(createElement(MediaGrid, { ...props, hiddenIds: new Set<string>() }))).toBe(shown);
    const allHidden = renderToStaticMarkup(createElement(MediaGrid, { ...props, hiddenIds: new Set(["ui1", "ui2", "ui3"]) }));
    expect(allHidden).not.toContain('class="ghead"');
    expect(ids(allHidden)).toEqual([]);
  } finally { state.extraFiles = false; }
});

it("renders embedded tile tags without enabling per-tile tags.forFiles queries and uses leaf-only tags on narrow viewports", () => {
  state.tagQueryEnabled.length = 0;
  try {
    state.narrow = false;
    const html = renderToStaticMarkup(createElement(MediaGrid, {
      source: { kind: "ids", ids: ["ui1"] },
      tagBadges: {},
      selection: new Set<string>(),
      onSelectionChange: vi.fn(),
    }));
    expect(html).toContain('class="tile-tag"');
    expect(html).toContain("reference/pose");
    expect(state.tagQueryEnabled).toEqual([false]);

    state.narrow = true;
    const mobileHtml = renderToStaticMarkup(createElement(MediaGrid, {
      source: { kind: "ids", ids: ["ui1"] },
      tagBadges: {},
      selection: new Set<string>(),
      onSelectionChange: vi.fn(),
    }));
    expect(mobileHtml).toContain('title="reference/pose">pose<');
    expect(mobileHtml).not.toContain(">reference/pose<");
  } finally {
    state.narrow = false;
  }
});

it("condenses tall multi-tag tiles and respects the thumbnailTagHoverPanel setting", () => {
  try {
    state.customWidth = 55; // tall portrait tile (~165px wide at 300px row height)
    state.customTags = [
      "fanart/marathon/assasin",
      "fanart/marathon/destroyer",
      "fanart/marathon/rook",
      "fanart/marathon/thief",
      "fanart/marathon/triage",
      "fanart/marathon/vandal",
    ];
    state.thumbnailTagHoverPanel = true;
    const enabledHtml = renderToStaticMarkup(createElement(MediaGrid, {
      source: { kind: "ids", ids: ["ui1"] },
      tagBadges: {},
      selection: new Set<string>(),
      onSelectionChange: vi.fn(),
    }));
    expect(enabledHtml).toContain('data-tier="3"');
    expect(enabledHtml).toContain('data-hover-panel="true"');
    expect(enabledHtml).toContain('class="tile-tags-panel scroll-thin"');
    expect(enabledHtml).toContain("tile-tag-more");

    state.thumbnailTagHoverPanel = false;
    const disabledHtml = renderToStaticMarkup(createElement(MediaGrid, {
      source: { kind: "ids", ids: ["ui1"] },
      tagBadges: {},
      selection: new Set<string>(),
      onSelectionChange: vi.fn(),
    }));
    expect(disabledHtml).toContain('data-tier="3"');
    expect(disabledHtml).not.toContain('data-hover-panel="true"');
    expect(disabledHtml).not.toContain("tile-tags-panel");

    state.showThumbnailTags = false;
    const hiddenTagsHtml = renderToStaticMarkup(createElement(MediaGrid, {
      source: { kind: "ids", ids: ["ui1"] },
      tagBadges: {},
      selection: new Set<string>(),
      onSelectionChange: vi.fn(),
    }));
    expect(hiddenTagsHtml).not.toContain("tile-tags");
    expect(hiddenTagsHtml).not.toContain("tile-tag");

    state.showThumbnailTags = true;
    state.thumbnailTagHoverPanel = true;
    state.customWidth = 100;
    state.customTags = ["reference/pose", "rating/safe"];
    state.thumbnailTagExclude = ["rating"];
    const blacklistedHtml = renderToStaticMarkup(createElement(MediaGrid, {
      source: { kind: "ids", ids: ["ui1"] },
      tagBadges: {},
      selection: new Set<string>(),
      onSelectionChange: vi.fn(),
    }));
    expect(blacklistedHtml).toContain('data-tier="1"');
    expect(blacklistedHtml).toContain('data-hover-panel="true"');
    expect(blacklistedHtml).toContain('class="tile-tag" title="reference/pose"><span class="tile-tag-pfx">reference/</span>pose<');
    expect(blacklistedHtml).not.toContain('class="tile-tag" title="rating/safe"');
    expect(blacklistedHtml).toContain('tile-tags-panel-chip-hidden" title="rating/safe">safe<');
  } finally {
    state.customWidth = undefined;
    state.customTags = undefined;
    state.showThumbnailTags = undefined;
    state.thumbnailTagHoverPanel = undefined;
    state.thumbnailTagExclude = undefined;
  }
});

it("renders cropped square thumbnails when selected and transitions automatically on narrow viewports", () => {
  state.extraFiles = true;
  state.patchSettings.mockClear();
  const props = { source: { kind: "ids" as const, ids: ["ui1", "ui2", "ui3"] }, selection: new Set<string>(), onSelectionChange: vi.fn() };
  const sizes = (markup: string) => [...markup.matchAll(/width:([\d.]+)px;height:([\d.]+)px;padding/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
  try {
    // Wide + default horizontal: mixed aspect ratios have distinct widths
    state.narrow = false;
    state.defaultLayout = "horizontal";
    const wideFull = sizes(renderToStaticMarkup(createElement(MediaGrid, props)));
    expect(wideFull).toHaveLength(3);
    expect(new Set(wideFull.map(([w]) => w)).size).toBe(3);

    // Wide + explicit square option: all tiles share identical square dimensions (width === height + 2*PAD)
    state.defaultLayout = "square";
    const wideSquare = sizes(renderToStaticMarkup(createElement(MediaGrid, props)));
    expect(wideSquare).toHaveLength(3);
    expect(new Set(wideSquare.map(([w, h]) => `${w}x${h}`)).size).toBe(1);
    expect(wideSquare[0]![0]).toBe(wideSquare[0]![1] + 6);

    // Narrow viewport with full horizontal or vertical preference: transitions automatically to square grid with tight zero-pad tiles without persisting
    for (const saved of ["horizontal", "vertical"] as const) {
      state.defaultLayout = saved;
      state.narrow = true;
      const narrowSquare = sizes(renderToStaticMarkup(createElement(MediaGrid, props)));
      expect(narrowSquare).toHaveLength(3);
      expect(new Set(narrowSquare.map(([w, h]) => `${w}x${h}`)).size).toBe(1);
      expect(narrowSquare[0]![0]).toBe(narrowSquare[0]![1]);
    }
    expect(state.patchSettings).not.toHaveBeenCalled();
  } finally {
    state.extraFiles = false;
    state.narrow = false;
    state.defaultLayout = undefined;
  }
});

it("mounts animated thumbnail previews on video and GIF tiles only when enabled", () => {
  const render = () =>
    renderToStaticMarkup(createElement(MediaGrid, {
      source: { kind: "ids", ids: ["ui1"] },
      selection: new Set<string>(),
      onSelectionChange: vi.fn(),
    }));
  try {
    state.mediaType = "image";
    state.animated = false;
    state.animatedVideoThumbnails = true;
    expect(render()).not.toContain("video-thumb-sentinel");

    // GIF image (mediaType === "image", animated === true)
    state.animated = true;
    expect(render()).toContain("video-thumb-sentinel");
    state.animatedVideoThumbnails = false;
    expect(render()).not.toContain("video-thumb-sentinel");

    state.mediaType = "video";
    state.animated = true;
    state.animatedVideoThumbnails = undefined; // default on
    expect(render()).toContain("video-thumb-sentinel");

    state.animatedVideoThumbnails = false;
    expect(render()).not.toContain("video-thumb-sentinel");
  } finally {
    state.mediaType = "image";
    state.animated = undefined;
    state.animatedVideoThumbnails = undefined;
  }
});

it("deduplicates overlapping file IDs across paginated results and ID lists", () => {
  const unique = [
    { id: "a", mediaType: "image" as const, width: 100, height: 100, duration: null, mtime: 0 },
    { id: "b", mediaType: "image" as const, width: 100, height: 100, duration: null, mtime: 0 },
  ];
  expect(dedupeFiles(unique)).toBe(unique);
  expect(dedupeFiles([unique[0]!, unique[1]!, { ...unique[0]! }]).map((f) => f.id)).toEqual(["a", "b"]);

  const ids = (markup: string) => [...markup.matchAll(/data-file-id="([^"]+)"/g)].map((m) => m[1]);
  try {
    state.duplicatePages = true;
    const suggestToken = { kind: "tag" as const, tag: "suggest:figure", negate: false, exact: false, or: false, wildcard: false };
    const html = renderToStaticMarkup(createElement(MediaGrid, {
      source: { kind: "search", tokens: [suggestToken] },
      selection: new Set<string>(),
      onSelectionChange: vi.fn(),
    }));
    expect(ids(html)).toEqual(["ui1", "ui2", "ui3"]);

    // Also applies in vertical (masonry) layout
    state.defaultLayout = "vertical";
    const verticalHtml = renderToStaticMarkup(createElement(MediaGrid, {
      source: { kind: "search", tokens: [suggestToken] },
      selection: new Set<string>(),
      onSelectionChange: vi.fn(),
    }));
    expect(ids(verticalHtml)).toEqual(["ui1", "ui2", "ui3"]);

    // And for explicit ID lists with duplicate entries
    state.duplicatePages = false;
    state.extraFiles = true;
    state.defaultLayout = "horizontal";
    const idsHtml = renderToStaticMarkup(createElement(MediaGrid, {
      source: { kind: "ids", ids: ["ui1", "ui2", "ui1", "ui3"] },
      selection: new Set<string>(),
      onSelectionChange: vi.fn(),
    }));
    expect(ids(idsHtml)).toEqual(["ui1", "ui2", "ui3"]);
  } finally {
    state.duplicatePages = false;
    state.extraFiles = false;
    state.defaultLayout = undefined;
  }
});
