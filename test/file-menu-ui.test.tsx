import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { MenuItem } from "refr/app/_components/context-menu";
import { folderBrowseUrl, mostRecentFolder, parentDirOf, tagBrowseUrl } from "refr/lib/browse-links";

const state = vi.hoisted(() => ({
  hook: 0,
  menu: null as { x: number; y: number; fileIds: string[] } | null,
  items: [] as MenuItem[],
  routerPush: vi.fn(),
  notify: vi.fn(),
  mlState: "ready" as string,
  hasGroups: true,
  fileTags: [] as string[] | undefined,
  byIdResult: { paths: [] as { id: number; path: string; mtime: number }[] },
  clustersResult: [{ id: 42 }],
  dominantColorsResult: ["#112233", "#aabbcc"],
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [
    state.hook++ === 0 ? state.menu : initial,
    (value: typeof state.menu) => { state.menu = value; },
  ],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: state.routerPush }) }));
vi.mock("refr/app/_components/action-feedback", () => ({ useActionFeedback: () => state.notify }));
vi.mock("refr/app/_components/tag-actions", () => ({ useTagEdit: () => ({ mutate: vi.fn() }) }));
vi.mock("refr/app/_components/context-menu", () => ({
  ContextMenu: ({ items }: { items: MenuItem[] }) => { state.items = items; return null; },
}));
vi.mock("refr/trpc/react", () => ({
  api: {
    useUtils: () => ({
      client: {
        files: { byId: { query: vi.fn(async () => state.byIdResult) } },
        clusters: { forFile: { query: vi.fn(async () => state.clustersResult) } },
        palettes: { dominantColors: { query: vi.fn(async () => state.dominantColorsResult) } },
      },
    }),
    queue: { get: { useQuery: () => ({ data: [] }) }, set: { useMutation: () => ({}) } },
    boards: { list: { useQuery: () => ({ data: [] }) }, addFiles: { useMutation: () => ({}) } },
    settings: { get: { useQuery: () => ({ data: { sendToPaths: [] } }) } },
    ml: { ready: { useQuery: () => ({ data: { enabled: true, state: state.mlState } }) } },
    clusters: { hasGroups: { useQuery: () => ({ data: state.hasGroups }) } },
    tags: { forFiles: { useQuery: () => ({ data: state.fileTags }) } },
    files: {
      sendTo: { useMutation: () => ({ mutate: vi.fn() }) },
      setFavorite: { useMutation: () => ({ mutate: vi.fn() }) },
    },
  },
}));

import { useFileContextMenu } from "refr/app/_components/file-menu";

describe("browse-links helpers", () => {
  it("builds encoded tag and folder browse URLs", () => {
    expect(tagBrowseUrl("character/john doe")).toBe("/browse/tags/character/john%20doe");
    expect(folderBrowseUrl("/mnt/nas/my refs/2026")).toBe("/browse/folders/mnt/nas/my%20refs/2026");
  });

  it("picks the most recent folder from multiple file paths", () => {
    expect(parentDirOf("/a/b/file.jpg")).toBe("/a/b");
    expect(parentDirOf("/file.jpg")).toBe("/");
    expect(parentDirOf("file.jpg")).toBeNull();
    expect(
      mostRecentFolder([
        { id: 1, path: "/lib/older/img.png", mtime: 1000 },
        { id: 2, path: "/lib/newest/img.png", mtime: 3000 },
        { id: 3, path: "/lib/middle/img.png", mtime: 2000 },
      ]),
    ).toBe("/lib/newest");
    expect(mostRecentFolder([])).toBeNull();
  });
});

describe("thumbnail context menu Open in… submenu", () => {
  function openAndGetSubmenu() {
    let actions!: ReturnType<typeof useFileContextMenu>;
    function Harness() {
      actions = useFileContextMenu(new Set());
      return actions.element;
    }
    state.hook = 0;
    renderToStaticMarkup(<Harness />);
    actions.open({ clientX: 10, clientY: 20 } as React.MouseEvent, "file-1");
    state.hook = 0;
    renderToStaticMarkup(<Harness />);
    const openIn = state.items.find((i) => i !== "sep" && i.label === "Open in…");
    if (!openIn || openIn === "sep" || !("submenu" in openIn)) {
      throw new Error("Open in… submenu missing");
    }
    return openIn.submenu;
  }

  it("contains search and browse actions in order with a separator", () => {
    state.mlState = "ready";
    state.hasGroups = true;
    state.fileTags = ["pose/standing"];
    const sub = openAndGetSubmenu();
    expect(sub.map((i) => (i === "sep" ? "---" : i.label))).toEqual([
      "Similar search",
      "Color search",
      "Duplicate search",
      "---",
      "Tag page",
      "Folder",
      "Visual Group",
    ]);
    // No old top-level boxed items remain
    const topLabels = state.items.map((i) => (i === "sep" ? "---" : i.label));
    expect(topLabels).not.toContain("Find duplicates");
    expect(topLabels).not.toContain("Find similar (Visual)");
    expect(topLabels).not.toContain("Find similar (Color)");
    expect(topLabels).not.toContain("Show visual group");
  });

  it("opens single tag directly, uses submenu for multiple tags, and disables when untagged", () => {
    state.routerPush.mockClear();

    // 0 tags -> disabled
    state.fileTags = [];
    let sub = openAndGetSubmenu();
    let tagItem = sub.find((i) => i !== "sep" && i.label === "Tag page")!;
    expect(tagItem !== "sep" && tagItem.disabled).toBe(true);

    // 1 tag -> direct click navigates to tag page
    state.fileTags = ["lighting/rim light"];
    sub = openAndGetSubmenu();
    tagItem = sub.find((i) => i !== "sep" && i.label === "Tag page")!;
    expect(tagItem !== "sep" && "onClick" in tagItem && !tagItem.disabled).toBe(true);
    if (tagItem !== "sep" && "onClick" in tagItem) tagItem.onClick();
    expect(state.routerPush).toHaveBeenLastCalledWith("/browse/tags/lighting/rim%20light");

    // Multiple tags -> nested submenu
    state.fileTags = ["a/one", "b/two"];
    sub = openAndGetSubmenu();
    tagItem = sub.find((i) => i !== "sep" && i.label === "Tag page")!;
    if (tagItem === "sep" || !("submenu" in tagItem)) throw new Error("expected Tag page submenu");
    expect(tagItem.submenu.map((t) => (t === "sep" ? "---" : t.label))).toEqual(["a/one", "b/two"]);
    const second = tagItem.submenu[1]!;
    if (second !== "sep" && "onClick" in second) second.onClick();
    expect(state.routerPush).toHaveBeenLastCalledWith("/browse/tags/b/two");
  });

  it("opens the most recent folder when a file has multiple paths", async () => {
    state.routerPush.mockClear();
    state.fileTags = [];
    state.byIdResult = {
      paths: [
        { id: 1, path: "/refs/archive/pic.jpg", mtime: 100 },
        { id: 2, path: "/refs/latest shoot/pic.jpg", mtime: 500 },
      ],
    };
    const sub = openAndGetSubmenu();
    const folderItem = sub.find((i) => i !== "sep" && i.label === "Folder")!;
    if (folderItem === "sep" || !("onClick" in folderItem)) throw new Error("Folder item missing");
    folderItem.onClick();
    await Promise.resolve();
    expect(state.routerPush).toHaveBeenLastCalledWith("/browse/folders/refs/latest%20shoot");
  });
});
