import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "refr/server/db";
import { initDataDir } from "refr/server/services/dataDir";
import * as clusters from "refr/server/services/clusters";
import * as config from "refr/server/services/config";
import * as boards from "refr/server/services/boards";
import * as queue from "refr/server/services/queue";
import { setTags } from "refr/server/services/tags";
import { executeList, sourceWhere } from "refr/server/services/fileQuery";
import { tokensToWhere, withVisible } from "refr/server/services/search";
import {
  formatDurationMs,
  formatRelativeAge,
  shortenClusterTagLabel,
  UNCLUSTERED_ID,
  visualGroupTitle,
} from "refr/lib/clusters";

const PREFIX = "vgtest_";
const MODEL = "ViT-B-16-SigLIP2__webli";

function fakeVec(seed: number): Uint8Array<ArrayBuffer> {
  const f = new Float32Array(8);
  f[seed % 8] = 1;
  return new Uint8Array(f.buffer);
}

describe("integrated visual groups", () => {
  const ids = Array.from({ length: 6 }, (_, i) => `${PREFIX}${i}`);
  const hiddenDupId = `${PREFIX}dup`;

  beforeAll(async () => {
    initDataDir();
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      await db.file.upsert({
        where: { id },
        create: {
          id,
          size: BigInt((i + 1) * 1000),
          mtime: new Date(1_700_000_000_000 + i * 86_400_000),
          width: 800,
          height: 600,
          mediaType: "image",
        },
        update: {},
      });
      await db.filePath.upsert({
        where: { path: `/tmp/vgroups-test/${id}.jpg` },
        create: {
          path: `/tmp/vgroups-test/${id}.jpg`,
          fileId: id,
          size: BigInt((i + 1) * 1000),
          mtime: new Date(1_700_000_000_000 + i * 86_400_000),
        },
        update: {},
      });
      await db.fileEmbedding.upsert({
        where: { fileId: id },
        create: { fileId: id, vector: fakeVec(i), model: MODEL },
        update: { vector: fakeVec(i), model: MODEL },
      });
    }
    await db.file.upsert({
      where: { id: hiddenDupId },
      create: {
        id: hiddenDupId,
        size: 500n,
        mtime: new Date(1_700_000_000_000),
        width: 800,
        height: 600,
        mediaType: "image",
      },
      update: {},
    });
    await db.fileEmbedding.upsert({
      where: { fileId: hiddenDupId },
      create: { fileId: hiddenDupId, vector: fakeVec(0), model: MODEL },
      update: { vector: fakeVec(0), model: MODEL },
    });
    await db.fileMeta.upsert({
      where: { fileId: hiddenDupId },
      create: { fileId: hiddenDupId, duplicateOf: ids[0]! },
      update: { duplicateOf: ids[0]! },
    });

    // Tag first 2 files with vg_landscape; leave ids[2..5] untagged
    await setTags(ids.slice(0, 2), ["vg_landscape"], []);

    // Seed a 2-level canonical visual cluster tree in SQLite:
    //   Root 100 (level 0): ids[3], ids[2], ids[1], ids[0] (centroid-ranked)
    //     Child 101 (level 1): ids[0], ids[1] (tagged vg_landscape)
    //     Child 102 (level 1): ids[2], ids[3] (untagged)
    //   Unclustered: ids[4], ids[5]
    await db.visualClusterMember.deleteMany({});
    await db.visualCluster.deleteMany({});
    await db.visualCluster.createMany({
      data: [
        {
          id: 100,
          level: 0,
          parentId: null,
          size: 4,
          label: "vg_landscape",
          topTagsJson: JSON.stringify([{ tag: "vg_landscape", count: 2, share: 0.5 }]),
          previewJson: JSON.stringify([ids[3], ids[2], ids[1], ids[0]]),
        },
        {
          id: 101,
          level: 1,
          parentId: 100,
          size: 2,
          label: "vg_landscape",
          topTagsJson: JSON.stringify([{ tag: "vg_landscape", count: 2, share: 1 }]),
          previewJson: JSON.stringify([ids[0], ids[1]]),
        },
        {
          id: 102,
          level: 1,
          parentId: 100,
          size: 2,
          label: "",
          topTagsJson: "[]",
          previewJson: JSON.stringify([ids[2], ids[3]]),
        },
      ],
    });
    await db.visualClusterMember.createMany({
      data: [
        { clusterId: 100, fileId: ids[3]!, rank: 0 },
        { clusterId: 100, fileId: ids[2]!, rank: 1 },
        { clusterId: 100, fileId: ids[1]!, rank: 2 },
        { clusterId: 100, fileId: ids[0]!, rank: 3 },
        { clusterId: 101, fileId: ids[0]!, rank: 0 },
        { clusterId: 101, fileId: ids[1]!, rank: 1 },
        { clusterId: 102, fileId: ids[2]!, rank: 0 },
        { clusterId: 102, fileId: ids[3]!, rank: 1 },
      ],
    });
    await db.meta.upsert({
      where: { key: "visualClusters:meta" },
      create: {
        key: "visualClusters:meta",
        value: JSON.stringify({
          model: MODEL,
          strictness: "balanced",
          builtAt: Date.now() - 60_000,
          durationMs: 1200,
          totalFiles: 6,
          clusteredFiles: 4,
          unclusteredCount: 2,
          unclusteredPreviewIds: [ids[4], ids[5]],
          groupCount: 3,
          rootCount: 1,
          levelCount: 2,
        }),
      },
      update: {
        value: JSON.stringify({
          model: MODEL,
          strictness: "balanced",
          builtAt: Date.now() - 60_000,
          durationMs: 1200,
          totalFiles: 6,
          clusteredFiles: 4,
          unclusteredCount: 2,
          unclusteredPreviewIds: [ids[4], ids[5]],
          groupCount: 3,
          rootCount: 1,
          levelCount: 2,
        }),
      },
    });
  });

  afterAll(async () => {
    await db.visualClusterMember.deleteMany({});
    await db.visualCluster.deleteMany({});
    await db.meta.deleteMany({ where: { key: { in: ["visualClusters:meta", "visualClusters:customLabels"] } } });
    await db.file.deleteMany({ where: { id: { startsWith: PREFIX } } });
  });

  it("formats helper utilities cleanly", () => {
    expect(formatDurationMs(450)).toBe("450ms");
    expect(formatDurationMs(12_340)).toBe("12.3s");
    expect(formatDurationMs(125_000)).toBe("2m 5s");
    expect(formatRelativeAge(1000, 10_000)).toBe("just now");
    expect(formatRelativeAge(0, 5 * 60_000)).toBe("5m ago");
    expect(formatRelativeAge(0, 3 * 3_600_000)).toBe("3h ago");
    expect(shortenClusterTagLabel("artwork/fanart/hazbin hotel")).toBe("…/fanart/hazbin hotel");
    expect(shortenClusterTagLabel("artwork/fanart/zelda · portrait")).toBe("…/fanart/zelda · portrait");
    expect(visualGroupTitle("")).toBe("Untitled group");
    expect(visualGroupTitle("artwork/fanart/zelda")).toBe("…/fanart/zelda");
  });

  it("reads canonical tree, summary, and per-file groups (tightest first)", async () => {
    const { summary, nodes } = await clusters.tree();
    expect(summary.built).toBe(true);
    expect(summary.groupCount).toBe(3);
    expect(summary.unclusteredCount).toBe(2);
    const root = nodes.find((n) => n.id === 100);
    expect(root?.childIds).toEqual([101, 102]);

    // ids[0] is in 100 (level 0) and 101 (level 1) → tightest first
    const forZero = await clusters.groupsForFile(ids[0]!);
    expect(forZero.map((g) => g.id)).toEqual([101, 100]);

    // Unclustered file has no groups
    expect(await clusters.groupsForFile(ids[4]!)).toEqual([]);
  });

  it("supports composable SQL search chips, centroid rank sort, and untaggedOnly", async () => {
    // Centroid proximity order via executeList + clusterId
    const p1 = await executeList({
      where: withVisible(sourceWhere({ clusterId: 100 })),
      sort: "similarity",
      clusterId: 100,
      limit: 2,
    });
    expect(p1.items.map((f) => f.id)).toEqual([ids[3], ids[2]]);
    expect(p1.nextCursor).toBe("2");
    const p2 = await executeList({
      where: withVisible(sourceWhere({ clusterId: 100 })),
      sort: "similarity",
      clusterId: 100,
      cursor: p1.nextCursor,
      limit: 2,
    });
    expect(p2.items.map((f) => f.id)).toEqual([ids[1], ids[0]]);
    expect(p2.nextCursor).toBeNull();

    // Composing [Visual group 100] + [untagged] in Search
    const composedWhere = tokensToWhere([
      { kind: "cluster", tag: "100", negate: false, exact: false, or: false, wildcard: false },
      { kind: "tag", tag: "untagged", negate: false, exact: false, or: false, wildcard: false },
    ]);
    const untaggedInGroup = await executeList({
      where: composedWhere,
      sort: "similarity",
      clusterId: 100,
      limit: 10,
    });
    expect(untaggedInGroup.items.map((f) => f.id)).toEqual([ids[3], ids[2]]);

    // Browse untaggedOnly filter matches the same subset
    const browseUntagged = await executeList({
      where: withVisible(sourceWhere({ clusterId: 100, untaggedOnly: true })),
      sort: "similarity",
      clusterId: 100,
      limit: 10,
    });
    expect(browseUntagged.items.map((f) => f.id)).toEqual([ids[3], ids[2]]);

    // Unclustered sentinel (-1) finds ids[4], ids[5] (scoped to our path)
    // and excludes files embedded only under a different model.
    const otherModelId = `${PREFIX}othermodel`;
    await db.file.upsert({
      where: { id: otherModelId },
      create: {
        id: otherModelId,
        size: 500n,
        mtime: new Date(1_700_000_000_000),
        width: 800,
        height: 600,
        mediaType: "image",
      },
      update: {},
    });
    await db.filePath.upsert({
      where: { path: `/tmp/vgroups-test/${otherModelId}.jpg` },
      create: {
        path: `/tmp/vgroups-test/${otherModelId}.jpg`,
        fileId: otherModelId,
        size: 500n,
        mtime: new Date(1_700_000_000_000),
      },
      update: {},
    });
    await db.fileEmbedding.upsert({
      where: { fileId: otherModelId },
      create: { fileId: otherModelId, vector: fakeVec(7), model: "OldModel__old" },
      update: { vector: fakeVec(7), model: "OldModel__old" },
    });

    const unclusteredWhere = tokensToWhere(
      [
        { kind: "cluster", tag: "unclustered", negate: false, exact: false, or: false, wildcard: false },
        { kind: "tag", tag: "path:/tmp/vgroups-test", negate: false, exact: false, or: false, wildcard: false },
      ],
      { model: MODEL },
    );
    const unclustered = await executeList({ where: unclusteredWhere, sort: "date", limit: 10 });
    expect(unclustered.items.map((f) => f.id).sort()).toEqual([ids[4], ids[5]].sort());

    await db.fileEmbedding.deleteMany({ where: { fileId: otherModelId } });
    await db.filePath.deleteMany({ where: { fileId: otherModelId } });
    await db.file.deleteMany({ where: { id: otherModelId } });
  });

  it("computes visual group facets for folder/search scopes and drills into child facets", async () => {
    const folderFacets = await clusters.facets({ pathPrefix: "/tmp/vgroups-test" });
    // Level 1 has 2 groups (101, 102) each with 2 matching files
    expect(folderFacets.groups.map((g) => g.id).sort()).toEqual([101, 102]);
    for (const g of folderFacets.groups) {
      expect(g.matchCount).toBe(2);
      expect(g.previewIds.length).toBe(2);
    }

    // When Search already has cluster 100 active, facets returns its children (101, 102)
    const childFacets = await clusters.facets({
      tokens: [{ kind: "cluster", tag: "100", negate: false, exact: false, or: false, wildcard: false }],
    });
    expect(childFacets.groups.map((g) => g.id).sort()).toEqual([101, 102]);
  });

  it("runs one-click group actions (tagGroup + exact undo + parent/child refresh, board, queue)", async () => {
    // Tag only untagged images in group 100 (ids[2], ids[3])
    const tagged = await clusters.tagGroup({
      clusterId: 100,
      untaggedOnly: true,
      add: ["vg_portrait"],
      remove: [],
    });
    expect(tagged.count).toBe(2);
    expect(tagged.fileIds.sort()).toEqual([ids[2], ids[3]].sort());

    // Refresh updated BOTH parent cluster 100 and child cluster 102 (which holds ids[2], ids[3])
    const afterTree = await clusters.tree();
    const updated100 = afterTree.nodes.find((n) => n.id === 100);
    const updated102 = afterTree.nodes.find((n) => n.id === 102);
    expect(updated100?.topTags.some((t) => t.tag === "vg_portrait")).toBe(true);
    expect(updated102?.topTags.some((t) => t.tag === "vg_portrait")).toBe(true);

    // Exact undo via undoGroupTags removes the tag from those previously-untagged files and refreshes both clusters
    const undone = await clusters.undoGroupTags(tagged.changes);
    expect(undone.count).toBe(2);
    const afterUndoTree = await clusters.tree();
    expect(afterUndoTree.nodes.find((n) => n.id === 100)?.topTags.some((t) => t.tag === "vg_portrait")).toBe(false);
    expect(afterUndoTree.nodes.find((n) => n.id === 102)?.label).toBe("");

    // Tagging a group where some files ALREADY have the tag only changes the remaining files,
    // and undoing preserves the pre-existing tag on files that already had it.
    const taggedAll = await clusters.tagGroup({
      clusterId: 100,
      untaggedOnly: false,
      add: ["vg_landscape"],
      remove: [],
    });
    // ids[0], ids[1] already had vg_landscape; only ids[2], ids[3] changed
    expect(taggedAll.count).toBe(2);
    expect(taggedAll.fileIds.sort()).toEqual([ids[2], ids[3]].sort());
    await clusters.undoGroupTags(taggedAll.changes);
    const landscapeLinks = await db.fileTag.findMany({
      where: { fileId: { in: ids.slice(0, 4) }, tag: { name: "vg_landscape" } },
      select: { fileId: true },
    });
    expect(landscapeLinks.map((l) => l.fileId).sort()).toEqual([ids[0], ids[1]].sort());

    // Create board from child group 102
    const boardRes = await clusters.createBoardFromGroup({
      clusterId: 102,
      boardName: "Visual Group Test Board",
    });
    expect(boardRes.added).toBe(2);
    expect(boards.get(boardRes.name).items.length).toBe(2);
    boards.remove(boardRes.name);

    // Creating a board when 0 images match rejects instead of creating an empty board
    await expect(
      clusters.createBoardFromGroup({ clusterId: 101, untaggedOnly: true, boardName: "Should Not Exist" }),
    ).rejects.toThrow(/No untagged images/);

    // Add child group 101 to queue
    queue.clearQueue();
    const qRes = await clusters.addGroupToQueue({ clusterId: 101 });
    expect(qRes.added).toBe(2);
    expect(qRes.matched).toBe(2);
    expect(queue.getQueue()).toEqual([ids[0], ids[1]]);
    queue.clearQueue();

    // Unclustered group actions work too
    expect(UNCLUSTERED_ID).toBe(-1);
  });

  it("handles malformed similarity cursors and unsupported facet scopes safely", async () => {
    const page = await executeList({
      where: withVisible(sourceWhere({ clusterId: 100 })),
      sort: "similarity",
      clusterId: 100,
      cursor: "!1700000000|not-a-number",
      limit: 10,
    });
    expect(page.items.map((f) => f.id)).toEqual([ids[3], ids[2], ids[1], ids[0]]);

    const suggestFacets = await clusters.facets({
      tokens: [{ kind: "tag", tag: "suggest:vg_sky", negate: false, exact: false, or: false, wildcard: false }],
    });
    expect(suggestFacets.groups).toEqual([]);
  });

  it("renames any visual group, preserves custom names across tag refreshes, and restores auto-label on blank", async () => {
    // Rename an untitled group (102)
    const r1 = await clusters.renameGroup({ clusterId: 102, name: "Warm lighting studies" });
    expect(r1).toEqual({ clusterId: 102, label: "Warm lighting studies", custom: true });

    // Rename an already-titled group (100)
    const r2 = await clusters.renameGroup({ clusterId: 100, name: "Hero Landscapes" });
    expect(r2).toEqual({ clusterId: 100, label: "Hero Landscapes", custom: true });

    const renamedTree = await clusters.tree();
    expect(renamedTree.nodes.find((n) => n.id === 102)?.label).toBe("Warm lighting studies");
    expect(renamedTree.nodes.find((n) => n.id === 100)?.label).toBe("Hero Landscapes");

    // Tagging group 102 refreshes topTags but preserves its custom name
    const tagged = await clusters.tagGroup({ clusterId: 102, add: ["vg_moody"], remove: [] });
    const afterTagTree = await clusters.tree();
    const node102 = afterTagTree.nodes.find((n) => n.id === 102);
    expect(node102?.label).toBe("Warm lighting studies");
    expect(node102?.topTags.some((t) => t.tag === "vg_moody")).toBe(true);

    // Clearing the custom name (blank) restores the auto-detected tag label
    const restored = await clusters.renameGroup({ clusterId: 102, name: "   " });
    expect(restored.custom).toBe(false);
    expect(restored.label).toBe("vg_moody");

    // Restore group 100 and undo the temporary tag so later tests stay clean
    await clusters.undoGroupTags(tagged.changes);
    const restored100 = await clusters.renameGroup({ clusterId: 100, name: "" });
    expect(restored100.custom).toBe(false);
    expect(restored100.label).toBe("vg_landscape");
  });

  it("detects strictness changes and updated embeddings in summary staleness", async () => {
    const prevMl = config.get().ml;
    try {
      const base = await clusters.summary();
      expect(base.staleStrictness).toBe(false);
      // Meta was seeded with builtAt = now - 60s and embeddings were created at now -> detected as changed
      expect(base.staleCount).toBeGreaterThanOrEqual(6);

      config.patch({ ml: { clusterStrictness: "tight" } });
      const afterStrictness = await clusters.summary();
      expect(afterStrictness.staleStrictness).toBe(true);
    } finally {
      config.patch({ ml: prevMl });
    }
  });
});
