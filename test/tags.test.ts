import { describe, expect, it, vi } from "vitest";
import { db } from "refr/server/db";
import {
  clearRedundantParentTags,
  countRedundantParentTags,
  countsForFiles,
  deleteTag,
  getOrCreateTag,
  invalidateTreeCache,
  merge,
  normalize,
  rename,
  setTags,
  tree,
  undoTags,
  TagUndoConflict,
} from "refr/server/services/tags";

async function tagNamesOf(fileHash: string): Promise<string[]> {
  const f = await db.file.findUnique({ where: { hash: fileHash }, select: { id: true } });
  if (!f) return [];
  const rows = await db.fileTag.findMany({ where: { fileId: f.id }, include: { tag: true } });
  return rows.map((r) => r.tag.name).sort();
}

describe("tags", () => {
  it("normalize", () => {
    expect(normalize("  /A//B/  ")).toBe("a/b");
  });

  it("setup", async () => {
    await db.file.create({ data: { hash: "t1", size: 1, mtime: new Date(), mediaType: "image" } });
    await db.file.create({ data: { hash: "t2", size: 1, mtime: new Date(), mediaType: "image" } });
    await setTags(["t1"], ["a/b/c", "a/b/d"], []);
    await setTags(["t2"], ["a/b/c", "x"], []);
  });

  it("rename rewrites descendants and merges collisions", async () => {
    await rename("a/b", "a/c");
    expect(await tagNamesOf("t1")).toEqual(["a/c/c", "a/c/d"]);
    // t2: a/b/c → a/c/c; if target exists it merges rather than duplicating
    expect(await tagNamesOf("t2")).toEqual(["a/c/c", "x"]);
  });

  it("rename moving a tag under itself keeps parent and child distinct", async () => {
    const hashes = ["nest1", "nest2"];
    await db.file.createMany({ data: hashes.map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" as const })) });
    try {
      await setTags(["nest1"], ["nestroot"], []);
      await setTags(["nest2"], ["nestroot/sub"], []);
      await rename("nestroot", "nestroot/sub");
      expect(await tagNamesOf("nest1")).toEqual(["nestroot/sub"]);
      expect(await tagNamesOf("nest2")).toEqual(["nestroot/sub/sub"]);
    } finally {
      await db.file.deleteMany({ where: { hash: { in: hashes } } });
      await db.tag.deleteMany({ where: { name: { startsWith: "nestroot" } } });
      invalidateTreeCache();
    }
  });

  it("merge dedupes links", async () => {
    await merge(["x"], "a/c/c");
    expect(await tagNamesOf("t2")).toEqual(["a/c/c"]);
  });

  it("tree counts roll up prefixes", async () => {
    const counts = new Map((await tree()).map((t) => [t.name, t.count]));
    expect(counts.get("a")).toBe(2);
    expect(counts.get("a/c")).toBe(2);
    expect(counts.get("a/c/c")).toBe(2);
    expect(counts.get("a/c/d")).toBe(1);
  });

  it("counts a file once across siblings and an explicit parent tag", async () => {
    await setTags(["t1"], ["a/c"], []);
    expect(new Map((await tree()).map((t) => [t.name, t.count])).get("a/c")).toBe(2);
  });

  it("uses production's case-insensitive tag constraint in the test database", async () => {
    const tag = await db.tag.create({ data: { name: "case-fold-regression" } });
    expect((await db.tag.findUnique({ where: { name: "CASE-FOLD-REGRESSION" } }))?.id).toBe(tag.id);
    await expect(db.tag.create({ data: { name: "CASE-FOLD-REGRESSION" } })).rejects.toMatchObject({ code: "P2002" });
  });

  it("delete removes descendants", async () => {
    await deleteTag("a/c");
    const names = (await tree()).map((t) => t.name);
    expect(names).not.toContain("a/c");
    expect(names).not.toContain("a/c/c");
    expect(names).not.toContain("a/c/d");
  });

  it("adding a specific tag removes redundant parent tags", async () => {
    await db.file.create({ data: { hash: "red1", size: 1, mtime: new Date(), mediaType: "image" } });
    await setTags(["red1"], ["artwork/fanart"], []);
    expect(await tagNamesOf("red1")).toEqual(["artwork/fanart"]);
    // adding the more specific child makes the parent redundant
    await setTags(["red1"], ["artwork/fanart/warframe/loki"], []);
    expect(await tagNamesOf("red1")).toEqual(["artwork/fanart/warframe/loki"]);
  });

  it("bulk-adding a parent tag skips images that already have a descendant tag", async () => {
    const ids = ["bulk-par-1", "bulk-par-2", "bulk-par-3"];
    await db.file.createMany({ data: ids.map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" as const })) });
    try {
      await setTags(["bulk-par-1"], ["fanart/brand new animal/michiru"], []);
      await setTags(["bulk-par-2"], ["artwork/furry/canine"], []);

      const { changes } = await setTags(ids, ["fanart/brand new animal"], []);
      // bulk-par-1 already carries a child tag, so it stays unchanged without a redundant parent
      expect(await tagNamesOf("bulk-par-1")).toEqual(["fanart/brand new animal/michiru"]);
      expect(await tagNamesOf("bulk-par-2")).toEqual(["artwork/furry/canine", "fanart/brand new animal"]);
      expect(await tagNamesOf("bulk-par-3")).toEqual(["fanart/brand new animal"]);
      expect(changes.map((c) => c.fileId).sort()).toEqual(["bulk-par-2", "bulk-par-3"]);

      // Replacing a child with its parent in the same call still adds the parent
      await setTags(["bulk-par-1"], ["fanart/brand new animal"], ["fanart/brand new animal/michiru"]);
      expect(await tagNamesOf("bulk-par-1")).toEqual(["fanart/brand new animal"]);
    } finally {
      await db.file.deleteMany({ where: { hash: { in: ids } } });
      await db.tag.deleteMany({ where: { name: { startsWith: "fanart/brand new animal" } } });
      await db.tag.deleteMany({ where: { name: "artwork/furry/canine" } });
      invalidateTreeCache();
    }
  });

  it("counts and clears pre-existing redundant parent tags without touching sibling prefixes", async () => {
    const ids = ["maint-red-1", "maint-red-2", "maint-red-3"];
    const r1 = await db.file.create({ data: { hash: "maint-red-1", size: 1, mtime: new Date(), mediaType: "image" } });
    const r2 = await db.file.create({ data: { hash: "maint-red-2", size: 1, mtime: new Date(), mediaType: "image" } });
    const r3 = await db.file.create({ data: { hash: "maint-red-3", size: 1, mtime: new Date(), mediaType: "image" } });
    try {
      const tRoot = await getOrCreateTag("maint/bna");
      const tMid = await getOrCreateTag("maint/bna/season1");
      const tLeaf = await getOrCreateTag("maint/bna/season1/michiru");
      const tArt = await getOrCreateTag("maintart");
      const tArtwork = await getOrCreateTag("maintartwork");

      // maint-red-1 has all 3 levels (2 redundant parents)
      // maint-red-2 has root + mid (1 redundant parent) + non-hierarchical sibling prefix pair (0 redundant)
      // maint-red-3 has only root (0 redundant)
      await db.fileTag.createMany({
        data: [
          { fileId: r1.id, tagId: tRoot },
          { fileId: r1.id, tagId: tMid },
          { fileId: r1.id, tagId: tLeaf },
          { fileId: r2.id, tagId: tRoot },
          { fileId: r2.id, tagId: tMid },
          { fileId: r2.id, tagId: tArt },
          { fileId: r2.id, tagId: tArtwork },
          { fileId: r3.id, tagId: tRoot },
        ],
      });

      const before = await countRedundantParentTags();
      expect(before.links).toBeGreaterThanOrEqual(3);
      expect(before.files).toBeGreaterThanOrEqual(2);

      const cleared = await clearRedundantParentTags();
      expect(cleared.removed).toBe(before.links);
      expect(cleared.files).toBe(before.files);

      expect(await tagNamesOf("maint-red-1")).toEqual(["maint/bna/season1/michiru"]);
      expect(await tagNamesOf("maint-red-2")).toEqual(["maint/bna/season1", "maintart", "maintartwork"]);
      expect(await tagNamesOf("maint-red-3")).toEqual(["maint/bna"]);
      expect(await countRedundantParentTags()).toEqual({ links: 0, files: 0 });
    } finally {
      await db.file.deleteMany({ where: { hash: { in: ids } } });
      await db.tag.deleteMany({ where: { name: { in: ["maint/bna", "maint/bna/season1", "maint/bna/season1/michiru", "maintart", "maintartwork"] } } });
      invalidateTreeCache();
    }
  });

  it("snapshots and restores mixed per-file tag changes, including removed ancestors", async () => {
    await db.file.createMany({ data: ["undo1", "undo2"].map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" as const })) });
    await setTags(["undo1"], ["undo/root", "keep"], []);
    await setTags(["undo2"], ["other"], []);
    const { changes } = await setTags(["undo1", "undo2"], ["undo/root/child", "new"], ["other"]);
    expect(changes).toEqual([
      { fileId: "undo1", before: ["keep", "undo/root"], after: ["keep", "new", "undo/root/child"] },
      { fileId: "undo2", before: ["other"], after: ["new", "undo/root/child"] },
    ]);
    await undoTags(changes);
    expect(await tagNamesOf("undo1")).toEqual(["keep", "undo/root"]);
    expect(await tagNamesOf("undo2")).toEqual(["other"]);
  });

  it("returns no changes for empty and no-op updates", async () => {
    expect(await setTags([], ["ignored"], [])).toEqual({ changes: [] });
    await db.file.create({ data: { hash: "undo-noop", size: 1, mtime: new Date(), mediaType: "image" } });
    await setTags(["undo-noop"], ["same"], []);
    expect((await setTags(["undo-noop"], ["same"], [])).changes).toEqual([]);
  });

  it("rejects stale undo atomically", async () => {
    const { changes } = await setTags(["t1", "t2"], ["undo/conflict"], []);
    await setTags(["t2"], ["later"], []);
    const before = await tagNamesOf("t1");
    await expect(undoTags(changes)).rejects.toBeInstanceOf(TagUndoConflict);
    expect(await tagNamesOf("t1")).toEqual(before);
    expect(await tagNamesOf("t2")).toContain("later");
  });

  it("prunes unused Tag rows on remove and undo, while keeping parent rows with active descendants", async () => {
    const id = "prune-tag-file";
    await db.file.create({ data: { hash: id, size: 1, mtime: new Date(), mediaType: "image" } });
    try {
      // removing the last file link deletes the Tag row
      await setTags([id], ["typo/mistake"], []);
      expect(await db.tag.findUnique({ where: { name: "typo/mistake" } })).not.toBeNull();
      await setTags([id], [], ["typo/mistake"]);
      expect(await db.tag.findUnique({ where: { name: "typo/mistake" } })).toBeNull();

      // undoing a newly added typo tag also prunes it
      const { changes } = await setTags([id], ["typo/undone"], []);
      expect(await db.tag.findUnique({ where: { name: "typo/undone" } })).not.toBeNull();
      await undoTags(changes);
      expect(await db.tag.findUnique({ where: { name: "typo/undone" } })).toBeNull();

      // parent Tag row stays alive as long as a descendant still has files
      await setTags([id], ["keepparent"], []);
      await setTags([id], ["keepparent/child"], []);
      expect(await db.tag.findUnique({ where: { name: "keepparent" } })).not.toBeNull();
      await setTags([id], [], ["keepparent/child"]);
      expect(await db.tag.findUnique({ where: { name: "keepparent/child" } })).toBeNull();
      expect(await db.tag.findUnique({ where: { name: "keepparent" } })).toBeNull();
    } finally {
      await db.file.deleteMany({ where: { hash: id } });
      await db.tag.deleteMany({ where: { name: { in: ["typo/mistake", "typo/undone", "keepparent", "keepparent/child"] } } });
    }
  });
});

describe("tag tree concurrent loads", () => {
  it("shares cold loads across browse and autocomplete callers", async () => {
    invalidateTreeCache();
    const query = vi.spyOn(db, "$queryRaw");
    try {
      const results = await Promise.all([tree(), tree(), tree()]);
      expect(query).toHaveBeenCalledTimes(1);
      expect(results[0]).toEqual(results[1]);
      expect(results[1]).toEqual(results[2]);
    } finally { query.mockRestore(); invalidateTreeCache(); }
  });

  it("does not cache an old load or clear a newer load after invalidation", async () => {
    invalidateTreeCache();
    let resolveOld!: (rows: { name: string; count: bigint }[]) => void;
    let resolveNew!: (rows: { name: string; count: bigint }[]) => void;
    const oldRows = new Promise<{ name: string; count: bigint }[]>((resolve) => { resolveOld = resolve; });
    const newRows = new Promise<{ name: string; count: bigint }[]>((resolve) => { resolveNew = resolve; });
    const query = vi.spyOn(db, "$queryRaw")
      .mockReturnValueOnce(oldRows as ReturnType<typeof db.$queryRaw>)
      .mockReturnValueOnce(newRows as ReturnType<typeof db.$queryRaw>);
    try {
      const old = tree();
      invalidateTreeCache();
      const current = tree();
      resolveOld([{ name: "old", count: 1n }]);
      await old;
      const concurrent = tree();
      expect(query).toHaveBeenCalledTimes(2);
      resolveNew([{ name: "new", count: 2n }]);
      expect(await current).toEqual([{ name: "new", count: 2 }]);
      expect(await concurrent).toEqual(await tree());
      expect(query).toHaveBeenCalledTimes(2);
    } finally { query.mockRestore(); invalidateTreeCache(); }
  });

  it("retries after a failed cold query", async () => {
    invalidateTreeCache();
    const query = vi.spyOn(db, "$queryRaw").mockRejectedValueOnce(new Error("unavailable"));
    try {
      await expect(tree()).rejects.toThrow("unavailable");
      await tree();
      expect(query).toHaveBeenCalledTimes(2);
    } finally { query.mockRestore(); invalidateTreeCache(); }
  });

  it("incrementally updates a fresh tag tree cache on setTags and undoTags without a full SQL reload", async () => {
    const id = "inc-tree-file";
    await db.file.create({ data: { hash: id, size: 1, mtime: new Date(), mediaType: "image" } });
    invalidateTreeCache();
    await tree(); // warm fresh cache
    const query = vi.spyOn(db, "$queryRaw");
    try {
      // Add nested tag → increments both parent and child without querying DB
      await setTags([id], ["incroot/a"], []);
      const afterAddA = await tree();
      expect(query).not.toHaveBeenCalled();

      // Add sibling tag on same file → root count must stay deduped (+0), sibling +1
      const { changes } = await setTags([id], ["incroot/b"], []);
      const afterAddB = await tree();
      expect(query).not.toHaveBeenCalled();

      // Undo sibling → matches DB exactly
      await undoTags(changes);
      const afterUndo = await tree();
      expect(query).not.toHaveBeenCalled();

      // Remove last tag → prunes zero-count prefixes
      await setTags([id], [], ["incroot/a"]);
      const afterRemove = await tree();
      expect(query).not.toHaveBeenCalled();

      // Verify exact parity with a cold SQLite load after each state transition
      const mapOf = (rows: { name: string; count: number }[]) => new Map(rows.map((r) => [r.name, r.count]));
      expect(mapOf(afterAddA).get("incroot")).toBe(1);
      expect(mapOf(afterAddA).get("incroot/a")).toBe(1);
      expect(mapOf(afterAddB).get("incroot")).toBe(1);
      expect(mapOf(afterAddB).get("incroot/b")).toBe(1);
      expect(mapOf(afterUndo).get("incroot")).toBe(1);
      expect(mapOf(afterUndo).has("incroot/b")).toBe(false);
      expect(mapOf(afterRemove).has("incroot")).toBe(false);

      invalidateTreeCache();
      expect(await tree()).toEqual(afterRemove);
    } finally {
      query.mockRestore();
      await db.file.deleteMany({ where: { hash: id } });
      await db.tag.deleteMany({ where: { name: { startsWith: "incroot" } } });
      invalidateTreeCache();
    }
  });
});

describe("batched tag edits", () => {
  it("preserves mixed snapshots and undo across chunk boundaries and duplicate ids", async () => {
    const ids = Array.from({ length: 405 }, (_, i) => `bulk-tag-${i}`);
    await db.file.createMany({ data: ids.map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" })) });
    try {
      await setTags(ids.slice(0, 10), ["bulk/root/child"], []);
      await setTags(ids.slice(10), ["bulk/root"], []);
      const { changes } = await setTags([...ids, ids[0]!], ["bulk/root/child"], []);
      expect(changes).toHaveLength(395);
      expect(await tagNamesOf(ids[400]!)).toEqual(["bulk/root/child"]);
      expect((await setTags(ids, ["bulk/root/child"], [])).changes).toEqual([]);
      await undoTags(changes);
      expect(await tagNamesOf(ids[0]!)).toEqual(["bulk/root/child"]);
      expect(await tagNamesOf(ids[400]!)).toEqual(["bulk/root"]);
    } finally { await db.file.deleteMany({ where: { hash: { in: ids } } }); invalidateTreeCache(); }
  });

  it("rolls back earlier chunks when a file does not exist", async () => {
    const ids = Array.from({ length: 400 }, (_, i) => `bulk-rollback-${i}`);
    await db.file.createMany({ data: ids.map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" })) });
    const intIds = (await db.file.findMany({ where: { hash: { in: ids } }, select: { id: true } })).map((f) => f.id);
    try {
      await expect(setTags([...ids, "bulk-missing-file"], ["bulk/rollback"], [])).rejects.toThrow();
      expect(await db.fileTag.count({ where: { fileId: { in: intIds } } })).toBe(0);
      expect(await db.tag.findUnique({ where: { name: "bulk/rollback" } })).toBeNull();
    } finally { await db.file.deleteMany({ where: { hash: { in: ids } } }); invalidateTreeCache(); }
  });

  it("tallies direct tag counts across files sorted descending, deduping fileIds and crossing SQLite chunk boundaries", async () => {
    const ids = Array.from({ length: 505 }, (_, i) => `tally-tag-${i}`);
    await db.file.createMany({ data: ids.map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" })) });
    try {
      await setTags(ids.slice(0, 505), ["tally/common"], []);
      await setTags(ids.slice(0, 3), ["tally/zeta", "tally/alpha"], []);
      await setTags(ids.slice(0, 1), ["tally/rare"], []);

      // Duplicate IDs and missing IDs must not skew counts; ties sort alphabetically
      expect(await countsForFiles([...ids, ids[0]!, ids[1]!, "tally-missing"])).toEqual([
        { name: "tally/common", count: 505 },
        { name: "tally/alpha", count: 3 },
        { name: "tally/zeta", count: 3 },
        { name: "tally/rare", count: 1 },
      ]);
      expect(await countsForFiles([])).toEqual([]);
      expect(await countsForFiles(["tally-missing"])).toEqual([]);
    } finally {
      await db.file.deleteMany({ where: { hash: { in: ids } } });
      await db.tag.deleteMany({ where: { name: { startsWith: "tally/" } } });
      invalidateTreeCache();
    }
  });
});
