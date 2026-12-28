import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { buildFolderSearchTree, filterTagTree, filterVisualTree } from "refr/lib/browse-filter";
import type { VisualGroupNode, VisualGroupSummary } from "refr/lib/clusters";
import { Tree } from "refr/app/_components/tree";

describe("filterTagTree", () => {
  const tags = [
    "art",
    "art/portrait",
    "art/portrait/warm",
    "art/landscape",
    "art/pixel-art",
    "character/fanart",
    "photo/portrait",
    "lighting/warm",
  ];
  const counts = new Map<string, number>([
    ["art", 100],
    ["art/portrait", 40],
    ["art/portrait/warm", 12],
    ["art/landscape", 30],
    ["art/pixel-art", 10],
    ["character/fanart", 5],
    ["photo/portrait", 15],
    ["lighting/warm", 22],
  ]);

  it("includes matching nested tags with their ancestor chains expanded, without force-expanding unmatched children", () => {
    const roots = filterTagTree(tags, counts, "portrait");
    expect(roots.map((r) => r.key)).toEqual(["art", "photo"]);
    expect(roots[0]!.children?.map((c) => c.key)).toEqual(["art/portrait"]);
    // art/portrait has child art/portrait/warm, which stays lazy rather than force-expanded
    expect(roots[0]!.children![0]!.hasChildren).toBe(true);
    expect(roots[0]!.children![0]!.children).toBeUndefined();
    expect(roots[1]!.children?.map((c) => c.key)).toEqual(["photo/portrait"]);
  });

  it("includes deeper child matches when a child segment also matches the query", () => {
    const roots = filterTagTree(tags, counts, "art");
    expect(roots.map((r) => r.key)).toEqual(["art", "character"]);
    // art/pixel-art matches on its own segment, while art/landscape and art/portrait are not force-expanded
    expect(roots[0]!.children?.map((c) => c.key)).toEqual(["art/pixel-art"]);
    expect(roots[1]!.children?.map((c) => c.key)).toEqual(["character/fanart"]);
  });

  it("supports multi-word and slash-separated path queries", () => {
    const byWords = filterTagTree(tags, counts, "art warm");
    expect(byWords.map((r) => r.key)).toEqual(["art"]);
    expect(byWords[0]!.children?.[0]?.key).toBe("art/portrait");
    expect(byWords[0]!.children?.[0]?.children?.[0]?.key).toBe("art/portrait/warm");

    const bySlash = filterTagTree(tags, counts, "photo/port");
    expect(bySlash.map((r) => r.key)).toEqual(["photo"]);
    expect(bySlash[0]!.children?.map((c) => c.key)).toEqual(["photo/portrait"]);
  });

  it("returns empty array when nothing matches", () => {
    expect(filterTagTree(tags, counts, "zzzz")).toEqual([]);
  });
});

describe("buildFolderSearchTree", () => {
  it("builds a sorted nested tree and keeps leaf matches lazy-expandable", () => {
    const roots = buildFolderSearchTree([
      { path: "/mnt/refs/anatomy/hands", name: "hands", parentPath: "/mnt/refs/anatomy", count: 12, hasChildren: true },
      { path: "/mnt/refs/anatomy", name: "anatomy", parentPath: "/mnt/refs", count: 30, hasChildren: true },
      { path: "/mnt/refs", name: "Refs", parentPath: null, count: 100, hasChildren: true },
      { path: "/mnt/refs/poses/hands", name: "hands", parentPath: "/mnt/refs/poses", count: 8, hasChildren: false },
      { path: "/mnt/refs/poses", name: "poses", parentPath: "/mnt/refs", count: 20, hasChildren: true },
    ]);

    expect(roots).toHaveLength(1);
    expect(roots[0]!.name).toBe("Refs");
    expect(roots[0]!.children?.map((c) => c.name)).toEqual(["anatomy", "poses"]);
    const anatomyHands = roots[0]!.children![0]!.children![0]!;
    expect(anatomyHands.key).toBe("/mnt/refs/anatomy/hands");
    expect(anatomyHands.hasChildren).toBe(true);
    expect(anatomyHands.children).toBeUndefined();
  });
});

describe("filterVisualTree", () => {
  const nodes: VisualGroupNode[] = [
    {
      id: 1,
      level: 0,
      parentId: null,
      size: 50,
      label: "reference/art/portrait",
      labelSource: "auto",
      topTags: [],
      previewIds: ["p1"],
      childIds: [2, 3],
    },
    {
      id: 2,
      level: 1,
      parentId: 1,
      size: 20,
      label: "Warm light",
      labelSource: "manual",
      topTags: [],
      previewIds: ["p2"],
      childIds: [],
    },
    {
      id: 3,
      level: 1,
      parentId: 1,
      size: 15,
      label: "",
      labelSource: "none",
      topTags: [],
      previewIds: ["p3"],
      childIds: [],
    },
    {
      id: 4,
      level: 0,
      parentId: null,
      size: 30,
      label: "Environments",
      labelSource: "manual",
      topTags: [],
      previewIds: ["p4"],
      childIds: [],
    },
  ];
  const summary: VisualGroupSummary = {
    built: true,
    model: "clip",
    strictness: "balanced",
    builtAt: 1,
    durationMs: 10,
    totalFiles: 100,
    clusteredFiles: 80,
    unclusteredCount: 20,
    unclusteredPreviewIds: ["u1"],
    groupCount: 4,
    rootCount: 2,
    levelCount: 2,
    currentModel: "clip",
    currentModelEmbedded: 100,
    staleCount: 0,
    staleModel: false,
    staleStrictness: false,
  };
  const hint = (n: VisualGroupNode) => n.labelSource;

  it("matches nested visual groups by title, raw auto-label, untitled fallback, and unclustered", () => {
    const warm = filterVisualTree(nodes, summary, "warm", hint);
    expect(warm).toHaveLength(1);
    expect(warm[0]!.key).toBe("1");
    expect(warm[0]!.children?.map((c) => c.key)).toEqual(["1/2"]);
    expect(warm[0]!.children![0]!.thumbId).toBe("p2");

    // Matches raw full tag label "reference/art/portrait" even though displayed title is shortened to "…/art/portrait"
    const byRaw = filterVisualTree(nodes, summary, "reference", hint);
    expect(byRaw.map((r) => r.key)).toEqual(["1"]);
    expect(byRaw[0]!.name).toBe("…/art/portrait");
    expect(byRaw[0]!.autoLabel).toBe(true);

    // Matches fallback title "Untitled group"
    const untitled = filterVisualTree(nodes, summary, "untitled", hint);
    expect(untitled[0]!.children?.map((c) => c.key)).toEqual(["1/3"]);

    // Matches Unclustered bucket
    const unclustered = filterVisualTree(nodes, summary, "unclus", hint);
    expect(unclustered.map((r) => r.key)).toEqual(["unclustered"]);
    expect(unclustered[0]!.count).toBe(20);
  });
});

describe("Tree filtered rendering", () => {
  it("auto-expands controlled filtered children and highlights matched substrings", () => {
    const roots = filterTagTree(
      ["art/portrait", "photo/portrait"],
      new Map([["art", 10], ["art/portrait", 4], ["photo", 8], ["photo/portrait", 3]]),
      "port",
    );
    const html = renderToStaticMarkup(
      <Tree
        roots={roots}
        loadChildren={async () => []}
        selected={null}
        onSelect={vi.fn()}
        highlight="port"
      />,
    );
    expect(html).toContain('aria-label="Collapse art"');
    expect(html).toContain('class="tree-highlight">port</mark>');
    expect(html).toContain("rait");
  });
});
