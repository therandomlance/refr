import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  applyExactTagChangesToCaches,
  applyTagTreeDeltas,
  computeOptimisticTags,
  fileMatchesFilesListInput,
  fileMatchesSearchTokens,
  patchOptimisticTagCaches,
} from "refr/lib/optimistic-tags";
import type { TagRules } from "refr/lib/tag-rules";
import { makeToken, type FileSummary } from "refr/server/services/search";

const rules: TagRules = {
  aliases: { fig: "reference/figure", arch: "archive" },
  implications: {
    "reference/figure": ["anatomy"],
    "portrait/female": ["portrait/person"],
  },
  folderImplications: {},
  exclusivities: [
    { id: "ex-time", mode: "hard", tags: ["time/day", "time/night"] },
    { id: "ex-mood", mode: "soft", tags: ["mood/calm", "mood/tense"] },
  ],
};

const mkFile = (id: string, tags: string[], mtime = 1700000000000): FileSummary => ({
  id,
  mediaType: "image",
  width: 800,
  height: 600,
  duration: null,
  mtime,
  favorite: false,
  tags,
});

describe("optimistic tag computation", () => {
  it("resolves aliases, expands implications, prunes redundant ancestors, and applies removals", () => {
    // Alias fig/arms → reference/figure/arms, implies anatomy, prunes redundant ancestor reference
    expect(computeOptimisticTags(["reference", "sketch"], ["fig/arms"], ["sketch"], rules)).toEqual([
      "anatomy",
      "reference/figure/arms",
    ]);

    // Implied tag is skipped if file already carries a descendant of it
    expect(computeOptimisticTags(["anatomy/hands"], ["fig/arms"], [], rules)).toEqual([
      "anatomy/hands",
      "reference/figure/arms",
    ]);

    // Explicit parent + child in the same batch prunes the parent regardless of order
    expect(computeOptimisticTags([], ["art/portrait", "art"], [], rules)).toEqual(["art/portrait"]);

    // Adding a parent tag when the file already has a descendant skips the redundant parent
    expect(computeOptimisticTags(["fanart/bna/michiru"], ["fanart/bna"], [], rules)).toEqual([
      "fanart/bna/michiru",
    ]);

    // Replacing a descendant with its parent in the same operation adds the parent
    expect(computeOptimisticTags(["fanart/bna/michiru"], ["fanart/bna"], ["fanart/bna/michiru"], rules)).toEqual([
      "fanart/bna",
    ]);

    // Hard exclusivity overwrites conflicting tags (and descendants); soft allows co-tagging
    expect(computeOptimisticTags(["time/day/noon", "sketch"], ["time/night"], [], rules)).toEqual([
      "sketch",
      "time/night",
    ]);
    expect(computeOptimisticTags(["mood/calm"], ["mood/tense"], [], rules)).toEqual([
      "mood/calm",
      "mood/tense",
    ]);
  });

  it("evaluates browse files.list membership accurately", () => {
    // Browse → Tag (recursive)
    expect(fileMatchesFilesListInput(["art/portrait"], { tag: "art", recursive: true })).toBe(true);
    expect(fileMatchesFilesListInput(["photo"], { tag: "art", recursive: true })).toBe(false);

    // Browse → Tag (non-recursive: adding child replaces parent → leaves exact parent view)
    expect(fileMatchesFilesListInput(["art/portrait"], { tag: "art", recursive: false })).toBe(false);
    expect(fileMatchesFilesListInput(["art"], { tag: "art", recursive: false })).toBe(true);

    // Visual group untaggedOnly
    expect(fileMatchesFilesListInput([], { clusterId: 3, untaggedOnly: true })).toBe(true);
    expect(fileMatchesFilesListInput(["pose"], { clusterId: 3, untaggedOnly: true })).toBe(false);

    // Main timeline excludes timeline-excluded tags and their descendants
    expect(fileMatchesFilesListInput(["archive/old"], {}, ["archive"])).toBe(false);
    expect(fileMatchesFilesListInput(["art"], {}, ["archive"])).toBe(true);

    // Explicit ids (queue) never drop on tag change
    expect(fileMatchesFilesListInput(["archive"], { ids: ["f1"] }, ["archive"])).toBe(true);
  });

  it("evaluates search tokens accurately for tag filters, keywords, wildcards, OR groups, and main timeline", () => {
    // Empty tokens = main timeline
    expect(fileMatchesSearchTokens(["archive/2024"], [], rules, ["archive"])).toBe(false);
    expect(fileMatchesSearchTokens(["art"], [], rules, ["archive"])).toBe(true);

    // tagged:no / tagged:yes / tags=N
    expect(fileMatchesSearchTokens(["a"], [makeToken({ tag: "tagged:no" })], rules)).toBe(false);
    expect(fileMatchesSearchTokens([], [makeToken({ tag: "tagged:no" })], rules)).toBe(true);
    expect(fileMatchesSearchTokens([], [makeToken({ tag: "tagged:yes" })], rules)).toBe(false);
    expect(fileMatchesSearchTokens(["a", "b"], [makeToken({ tag: "tags>=2" })], rules)).toBe(true);
    expect(fileMatchesSearchTokens(["a"], [makeToken({ tag: "tags>=2" })], rules)).toBe(false);

    // Negated tag with alias
    expect(fileMatchesSearchTokens(["archive/old"], [makeToken({ tag: "arch", negate: true })], rules)).toBe(false);
    expect(fileMatchesSearchTokens(["art"], [makeToken({ tag: "arch", negate: true })], rules)).toBe(true);

    // Exact vs descendant
    expect(fileMatchesSearchTokens(["art/portrait"], [makeToken({ tag: "art", exact: true })], rules)).toBe(false);
    expect(fileMatchesSearchTokens(["art/portrait"], [makeToken({ tag: "art" })], rules)).toBe(true);

    // Wildcard
    expect(fileMatchesSearchTokens(["art/portrait"], [makeToken({ tag: "*port*" })], rules)).toBe(true);
    expect(fileMatchesSearchTokens(["art/landscape"], [makeToken({ tag: "*port*" })], rules)).toBe(false);

    // Pure-tag OR vs mixed OR (with non-tag branch like fav)
    expect(
      fileMatchesSearchTokens(["other"], [makeToken({ tag: "art", or: true }), makeToken({ tag: "photo", or: true })], rules),
    ).toBe(false);
    expect(
      fileMatchesSearchTokens(["other"], [makeToken({ tag: "art", or: true }), makeToken({ tag: "fav", or: true })], rules),
    ).toBe(true);

    // suggest:<tag> searches keep tiles visible for useSuggestionActions
    expect(fileMatchesSearchTokens(["art"], [makeToken({ tag: "suggest:art" })], rules)).toBe(true);

    // timelineFilter option excludes timeline-excluded tags (and descendants) from non-empty searches
    expect(
      fileMatchesSearchTokens(["art", "archive/2024"], [makeToken({ tag: "art" })], rules, ["archive"], true),
    ).toBe(false);
    expect(
      fileMatchesSearchTokens(["art", "archive/2024"], [makeToken({ tag: "art" })], rules, ["archive"], false),
    ).toBe(true);
    expect(
      fileMatchesSearchTokens(["art"], [makeToken({ tag: "art" })], rules, ["archive"], true),
    ).toBe(true);
  });

  it("updates tag tree counts incrementally", () => {
    const next = applyTagTreeDeltas(
      [
        { name: "art", count: 2 },
        { name: "art/a", count: 1 },
        { name: "old", count: 1 },
      ],
      [{ fileId: "f1", before: ["old"], after: ["art/b"] }],
    );
    expect(next).toEqual([
      { name: "art", count: 3 },
      { name: "art/a", count: 1 },
      { name: "art/b", count: 1 },
    ]);
  });
});

describe("patchOptimisticTagCaches & rollback", () => {
  it("optimistically updates thumbnails, sidebar tags, tag tree, suggestions, and filtered grids, and rolls back cleanly on failure", () => {
    const qc = new QueryClient();
    const f1 = mkFile("f1", ["art"], 1700000000000);
    const f2 = mkFile("f2", ["art"], 1700000000500);

    const forFilesKey = [["tags", "forFiles"], { input: { fileIds: ["f1"] }, type: "query" }] as const;
    const browseKey = [["files", "list"], { input: { tag: "art", recursive: true, sort: "date" }, type: "infinite" }] as const;
    const timelineKey = [["files", "timeline"], { input: { tag: "art", recursive: true }, type: "query" }] as const;
    const searchKey = [["search", "query"], { input: { tokens: [], sort: "date" }, type: "infinite" }] as const;
    const searchTimelineKey = [["search", "timeline"], { input: { tokens: [] }, type: "query" }] as const;
    const tagTreeKey = [["browse", "tagTree"], { type: "query" }] as const;
    const suggestKey = [["ml", "suggestTagGroupsForFile"], { input: { fileId: "f1" }, type: "query" }] as const;

    qc.setQueryData(forFilesKey, ["art"]);
    qc.setQueryData(browseKey, { pages: [{ items: [f1, f2], nextCursor: null }], pageParams: [undefined] });
    qc.setQueryData(timelineKey, [{ year: 2023, month: 11, count: 2, minMtime: 1700000000000, maxMtime: 1700000000500 }]);
    qc.setQueryData(searchKey, { pages: [{ items: [f1, f2], nextCursor: null }], pageParams: [undefined] });
    qc.setQueryData(searchTimelineKey, [{ year: 2023, month: 11, count: 2, minMtime: 1700000000000, maxMtime: 1700000000500 }]);
    qc.setQueryData(tagTreeKey, [{ name: "art", count: 2 }]);
    qc.setQueryData(suggestKey, [
      { root: "archive", tags: [{ tag: "archive/2024", score: 0.9 }, { tag: "archive", score: 0.8 }] },
      { root: "lighting", tags: [{ tag: "lighting/warm", score: 0.7 }] },
    ]);

    // Add timeline-excluded tag `archive/2024` (via alias `arch/2024`) to f1
    const patch = patchOptimisticTagCaches(qc, {
      fileIds: ["f1"],
      add: ["arch/2024"],
      remove: [],
      rules,
      excludedTimelineTags: ["archive"],
    });

    expect(patch.removedFromAnyGrid).toBe(true);
    // Sidebar current tags updated immediately
    expect(qc.getQueryData(forFilesKey)).toEqual(["archive/2024", "art"]);
    // Browse tag page keeps f1 and updates its thumbnail tag badges
    const browseAfter = qc.getQueryData<{ pages: { items: FileSummary[] }[] }>(browseKey)!;
    expect(browseAfter.pages[0]!.items.map((f) => [f.id, f.tags])).toEqual([
      ["f1", ["archive/2024", "art"]],
      ["f2", ["art"]],
    ]);
    // Main timeline removes f1 immediately and decrements bucket count
    const searchAfter = qc.getQueryData<{ pages: { items: FileSummary[] }[] }>(searchKey)!;
    expect(searchAfter.pages[0]!.items.map((f) => f.id)).toEqual(["f2"]);
    expect(qc.getQueryData(searchTimelineKey)).toEqual([
      { year: 2023, month: 11, count: 1, minMtime: 1700000000000, maxMtime: 1700000000500 },
    ]);
    // Tag tree updated immediately
    expect(qc.getQueryData(tagTreeKey)).toEqual([
      { name: "archive", count: 1 },
      { name: "archive/2024", count: 1 },
      { name: "art", count: 2 },
    ]);
    // Suggested tags hide archive/2024 and its ancestor archive
    expect(qc.getQueryData(suggestKey)).toEqual([
      { root: "lighting", tags: [{ tag: "lighting/warm", score: 0.7 }] },
    ]);

    // Simulated failure → rollback restores every single cache entry identically
    patch.rollback();
    expect(qc.getQueryData(forFilesKey)).toEqual(["art"]);
    expect((qc.getQueryData<{ pages: { items: FileSummary[] }[] }>(searchKey)!).pages[0]!.items.map((f) => f.id)).toEqual(["f1", "f2"]);
    expect(qc.getQueryData(searchTimelineKey)).toEqual([
      { year: 2023, month: 11, count: 2, minMtime: 1700000000000, maxMtime: 1700000000500 },
    ]);
    expect(qc.getQueryData(tagTreeKey)).toEqual([{ name: "art", count: 2 }]);
    expect(qc.getQueryData(suggestKey)).toHaveLength(2);

    // Server exact reconciliation updates tags and removes f1 when tag `art` is removed from browse/art
    applyExactTagChangesToCaches(
      qc,
      [{ fileId: "f1", before: ["art"], after: [] }],
      { rules, updateTagTree: true },
    );
    expect(qc.getQueryData(forFilesKey)).toEqual([]);
    expect((qc.getQueryData<{ pages: { items: FileSummary[] }[] }>(browseKey)!).pages[0]!.items.map((f) => f.id)).toEqual(["f2"]);
    expect(qc.getQueryData(tagTreeKey)).toEqual([{ name: "art", count: 1 }]);
  });

  it("removes timeline-excluded files from timelineFilter searches without affecting unfiltered searches of the same tokens", () => {
    const qc = new QueryClient();
    const f1 = mkFile("f1", ["art"], 1700000000000);
    const f2 = mkFile("f2", ["art"], 1700000000500);
    const tokens = [makeToken({ tag: "art" })];
    const filteredKey = [["search", "query"], { input: { tokens, timelineFilter: true, sort: "date" }, type: "infinite" }] as const;
    const filteredBucketsKey = [["search", "timeline"], { input: { tokens, timelineFilter: true }, type: "query" }] as const;
    const unfilteredKey = [["search", "query"], { input: { tokens, sort: "date" }, type: "infinite" }] as const;
    const unfilteredBucketsKey = [["search", "timeline"], { input: { tokens }, type: "query" }] as const;

    qc.setQueryData(filteredKey, { pages: [{ items: [f1, f2], nextCursor: null }], pageParams: [undefined] });
    qc.setQueryData(filteredBucketsKey, [{ year: 2023, month: 11, count: 2, minMtime: 1700000000000, maxMtime: 1700000000500 }]);
    qc.setQueryData(unfilteredKey, { pages: [{ items: [f1, f2], nextCursor: null }], pageParams: [undefined] });
    qc.setQueryData(unfilteredBucketsKey, [{ year: 2023, month: 11, count: 2, minMtime: 1700000000000, maxMtime: 1700000000500 }]);

    patchOptimisticTagCaches(qc, {
      fileIds: ["f1"],
      add: ["archive"],
      remove: [],
      rules,
      excludedTimelineTags: ["archive"],
    });

    expect((qc.getQueryData<{ pages: { items: FileSummary[] }[] }>(filteredKey)!).pages[0]!.items.map((f) => f.id)).toEqual(["f2"]);
    expect(qc.getQueryData(filteredBucketsKey)).toEqual([
      { year: 2023, month: 11, count: 1, minMtime: 1700000000000, maxMtime: 1700000000500 },
    ]);
    expect((qc.getQueryData<{ pages: { items: FileSummary[] }[] }>(unfilteredKey)!).pages[0]!.items.map((f) => f.id)).toEqual(["f1", "f2"]);
    expect(qc.getQueryData(unfilteredBucketsKey)).toEqual([
      { year: 2023, month: 11, count: 2, minMtime: 1700000000000, maxMtime: 1700000000500 },
    ]);
  });
});
