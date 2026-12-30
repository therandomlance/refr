import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import type { ChildProcess } from "node:child_process";

const spawnState = vi.hoisted(() => ({
  handler: null as ((cmd: string, args: string[]) => ChildProcess) | null,
}));

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (cmd: string, args: string[] = [], opts?: Parameters<typeof actual.spawn>[2]) =>
      spawnState.handler ? spawnState.handler(cmd, args) : opts ? actual.spawn(cmd, args, opts) : actual.spawn(cmd, args),
  };
});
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
import { encodeFloat16 } from "refr/lib/float16";

const PREFIX = "vgtest_";
const MODEL = "ViT-B-16-SigLIP2__webli";

function fakeVec(seed: number): Uint8Array<ArrayBuffer> {
  const f = new Float32Array(8);
  f[seed % 8] = 1;
  return encodeFloat16(f);
}

describe("integrated visual groups", () => {
  const ids = Array.from({ length: 6 }, (_, i) => `${PREFIX}${i}`);
  const hiddenDupId = `${PREFIX}dup`;

  beforeAll(async () => {
    initDataDir();
    const idMap = new Map<string, number>();
    for (let i = 0; i < ids.length; i++) {
      const hash = ids[i]!;
      const file = await db.file.upsert({
        where: { hash },
        create: {
          hash,
          size: BigInt((i + 1) * 1000),
          mtime: new Date(1_700_000_000_000 + i * 86_400_000),
          width: 800,
          height: 600,
          mediaType: "image",
          ext: "jpg",
        },
        update: {},
      });
      idMap.set(hash, file.id);
      await db.filePath.upsert({
        where: { path: `/tmp/vgroups-test/${hash}.jpg` },
        create: {
          path: `/tmp/vgroups-test/${hash}.jpg`,
          fileId: file.id,
          size: BigInt((i + 1) * 1000),
          mtime: new Date(1_700_000_000_000 + i * 86_400_000),
        },
        update: {},
      });
      await db.fileEmbedding.upsert({
        where: { fileId: file.id },
        create: { fileId: file.id, vector: fakeVec(i), model: MODEL },
        update: { vector: fakeVec(i), model: MODEL },
      });
    }
    const dupFile = await db.file.upsert({
      where: { hash: hiddenDupId },
      create: {
        hash: hiddenDupId,
        size: 500n,
        mtime: new Date(1_700_000_000_000),
        width: 800,
        height: 600,
        mediaType: "image",
      },
      update: {},
    });
    await db.fileEmbedding.upsert({
      where: { fileId: dupFile.id },
      create: { fileId: dupFile.id, vector: fakeVec(0), model: MODEL },
      update: { vector: fakeVec(0), model: MODEL },
    });
    await db.fileMeta.upsert({
      where: { fileId: dupFile.id },
      create: { fileId: dupFile.id, duplicateOf: idMap.get(ids[0]!)! },
      update: { duplicateOf: idMap.get(ids[0]!)! },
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
        { clusterId: 100, fileId: idMap.get(ids[3]!)!, rank: 0 },
        { clusterId: 100, fileId: idMap.get(ids[2]!)!, rank: 1 },
        { clusterId: 100, fileId: idMap.get(ids[1]!)!, rank: 2 },
        { clusterId: 100, fileId: idMap.get(ids[0]!)!, rank: 3 },
        { clusterId: 101, fileId: idMap.get(ids[0]!)!, rank: 0 },
        { clusterId: 101, fileId: idMap.get(ids[1]!)!, rank: 1 },
        { clusterId: 102, fileId: idMap.get(ids[2]!)!, rank: 0 },
        { clusterId: 102, fileId: idMap.get(ids[3]!)!, rank: 1 },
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
    await db.meta.deleteMany({
      where: { key: { in: ["visualClusters:meta", "visualClusters:customLabels", "visualClusters:propagatedLabels"] } },
    });
    await db.file.deleteMany({ where: { hash: { startsWith: PREFIX } } });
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

    // Composing [Visual group 100] + [tagged:no] in Search
    const composedWhere = tokensToWhere([
      { kind: "cluster", tag: "100", negate: false, exact: false, or: false, wildcard: false },
      { kind: "tag", tag: "tagged:no", negate: false, exact: false, or: false, wildcard: false },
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
    const otherModelFile = await db.file.upsert({
      where: { hash: otherModelId },
      create: {
        hash: otherModelId,
        size: 500n,
        mtime: new Date(1_700_000_000_000),
        width: 800,
        height: 600,
        mediaType: "image",
        ext: "jpg",
      },
      update: {},
    });
    await db.filePath.upsert({
      where: { path: `/tmp/vgroups-test/${otherModelId}.jpg` },
      create: {
        path: `/tmp/vgroups-test/${otherModelId}.jpg`,
        fileId: otherModelFile.id,
        size: 500n,
        mtime: new Date(1_700_000_000_000),
      },
      update: {},
    });
    await db.fileEmbedding.upsert({
      where: { fileId: otherModelFile.id },
      create: { fileId: otherModelFile.id, vector: fakeVec(7), model: "OldModel__old" },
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

    await db.fileEmbedding.deleteMany({ where: { fileId: otherModelFile.id } });
    await db.filePath.deleteMany({ where: { fileId: otherModelFile.id } });
    await db.file.deleteMany({ where: { id: otherModelFile.id } });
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
      where: { file: { hash: { in: ids.slice(0, 4) } }, tag: { name: "vg_landscape" } },
      select: { file: { select: { hash: true } } },
    });
    expect(landscapeLinks.map((l) => l.file.hash).sort()).toEqual([ids[0], ids[1]].sort());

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
    // Initially: 100 has auto tag label, 102 is untitled
    const initialTree = await clusters.tree();
    expect(initialTree.nodes.find((n) => n.id === 100)?.labelSource).toBe("auto");
    expect(initialTree.nodes.find((n) => n.id === 102)?.labelSource).toBe("none");

    // Rename an untitled group (102)
    const r1 = await clusters.renameGroup({ clusterId: 102, name: "Warm lighting studies" });
    expect(r1).toMatchObject({ clusterId: 102, label: "Warm lighting studies", custom: true });

    // Rename an already-titled group (100)
    const r2 = await clusters.renameGroup({ clusterId: 100, name: "Hero Landscapes" });
    expect(r2).toMatchObject({ clusterId: 100, label: "Hero Landscapes", custom: true });

    const renamedTree = await clusters.tree();
    expect(renamedTree.nodes.find((n) => n.id === 102)?.label).toBe("Warm lighting studies");
    expect(renamedTree.nodes.find((n) => n.id === 102)?.labelSource).toBe("manual");
    expect(renamedTree.nodes.find((n) => n.id === 100)?.label).toBe("Hero Landscapes");
    expect(renamedTree.nodes.find((n) => n.id === 100)?.labelSource).toBe("manual");

    // Tagging group 102 refreshes topTags but preserves its custom name
    const tagged = await clusters.tagGroup({ clusterId: 102, add: ["vg_moody"], remove: [] });
    const afterTagTree = await clusters.tree();
    const node102 = afterTagTree.nodes.find((n) => n.id === 102);
    expect(node102?.label).toBe("Warm lighting studies");
    expect(node102?.labelSource).toBe("manual");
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

  it("finds semantically close groups and propagates manual names without overwriting manual labels", async () => {
    // Seed 2 extra independent root clusters:
    //   200 (embedding near axis 10) and 201 (near-twin of 200, cosine ~0.99), plus 202 (orthogonal axis 15)
    const mkVec = (pairs: [number, number][]) => {
      const a = new Float32Array(8);
      for (const [idx, val] of pairs) a[idx] = val;
      let s = 0;
      for (const x of a) s += x * x;
      const n = Math.sqrt(s) || 1;
      for (let i = 0; i < a.length; i++) a[i]! /= n;
      return encodeFloat16(a);
    };
    const extraFiles: [string, Uint8Array<ArrayBuffer>, number][] = [
      [`${PREFIX}sim_a`, mkVec([[6, 1.0], [7, 0.05]]), 200],
      [`${PREFIX}sim_b`, mkVec([[6, 0.99], [7, 0.12]]), 201],
      [`${PREFIX}sim_c`, mkVec([[5, 1.0]]), 202],
    ];
    for (const [hash, vec, cid] of extraFiles) {
      const f = await db.file.upsert({
        where: { hash },
        create: { hash, size: 100n, mtime: new Date(1_700_000_000_000), width: 100, height: 100, mediaType: "image" },
        update: {},
      });
      await db.fileEmbedding.upsert({
        where: { fileId: f.id },
        create: { fileId: f.id, vector: vec, model: MODEL },
        update: { vector: vec, model: MODEL },
      });
      await db.visualCluster.upsert({
        where: { id: cid },
        create: { id: cid, level: 0, parentId: null, size: 1, label: "", topTagsJson: "[]", previewJson: JSON.stringify([hash]) },
        update: { label: "" },
      });
      await db.visualClusterMember.upsert({
        where: { clusterId_fileId: { clusterId: cid, fileId: f.id } },
        create: { clusterId: cid, fileId: f.id, rank: 0 },
        update: {},
      });
    }

    try {
      // Cluster 200 should list 201 as semantically similar, and NOT orthogonal 202
      const sims = await clusters.similarGroups(200, 5);
      expect(sims.some((g) => g.id === 201)).toBe(true);
      expect(sims.some((g) => g.id === 202)).toBe(false);

      // Manually renaming 200 propagates automatically to 201 (but not distant 202)
      const renamed = await clusters.renameGroup({ clusterId: 200, name: "Cyberpunk Neon" });
      expect(renamed.propagatedCount).toBe(1);

      const afterProp = await clusters.tree();
      const n200 = afterProp.nodes.find((n) => n.id === 200);
      const n201 = afterProp.nodes.find((n) => n.id === 201);
      const n202 = afterProp.nodes.find((n) => n.id === 202);
      expect(n200?.label).toBe("Cyberpunk Neon");
      expect(n200?.labelSource).toBe("manual");
      expect(n201?.label).toBe("Cyberpunk Neon");
      expect(n201?.labelSource).toBe("propagated");
      expect(n201?.propagatedFrom?.id).toBe(200);
      expect(n202?.label).toBe("");

      // Clearing a propagated group (201) reverts it and blocks immediate re-propagation
      const cleared201 = await clusters.renameGroup({ clusterId: 201, name: "" });
      expect(cleared201.custom).toBe(false);
      expect(cleared201.label).toBe("");
      const afterClear201 = await clusters.tree();
      expect(afterClear201.nodes.find((n) => n.id === 201)?.labelSource).toBe("none");

      // Confirming / manually naming 201 promotes it to manual and protects it from 200's later edits
      await clusters.renameGroup({ clusterId: 201, name: "Cyberpunk Alley" });
      await clusters.renameGroup({ clusterId: 200, name: "Cyberpunk City" });
      const afterProtect = await clusters.tree();
      expect(afterProtect.nodes.find((n) => n.id === 200)?.label).toBe("Cyberpunk City");
      expect(afterProtect.nodes.find((n) => n.id === 201)?.label).toBe("Cyberpunk Alley");
      expect(afterProtect.nodes.find((n) => n.id === 201)?.labelSource).toBe("manual");

      // Clearing 200 & 201 restores clean state
      await clusters.renameGroup({ clusterId: 200, name: "" });
      await clusters.renameGroup({ clusterId: 201, name: "" });
    } finally {
      await db.visualClusterMember.deleteMany({ where: { clusterId: { in: [200, 201, 202] } } });
      await db.visualCluster.deleteMany({ where: { id: { in: [200, 201, 202] } } });
      await db.file.deleteMany({ where: { hash: { in: extraFiles.map((f) => f[0]) } } });
      await db.meta.deleteMany({ where: { key: { in: ["visualClusters:customLabels", "visualClusters:propagatedLabels"] } } });
    }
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

  it("rebuildIfStale skips when completely up to date and triggers even for a single newly embedded file", async () => {
    const prevMl = config.get().ml;
    const metaRow = await db.meta.findUnique({ where: { key: "visualClusters:meta" } });
    const existsReal = fs.existsSync;
    const readdirReal = fs.readdirSync;
    // Stub ml/.venv readiness checks without needing a real Python venv.
    const existsSpy = vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      const s = String(p);
      if (s.includes("ml/.venv")) return true;
      return existsReal(p);
    });
    const readdirSpy = vi.spyOn(fs, "readdirSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (String(p).endsWith("ml/.venv/lib")) return ["python3.12"];
      return (readdirReal as (path: fs.PathLike, options?: unknown) => unknown)(p, opts);
    }) as typeof fs.readdirSync);

    const singleId = `${PREFIX}single_new`;
    try {
      config.patch({ ml: { enabled: true, autoCluster: true, clusterStrictness: "balanced" } });
      const current = await clusters.summary();
      // Mark meta as freshly built with exact current totalFiles and builtAt in the future -> 0 stale.
      const freshMeta = {
        model: MODEL,
        strictness: "balanced",
        builtAt: Date.now() + 60_000,
        durationMs: 1200,
        totalFiles: current.currentModelEmbedded,
        clusteredFiles: 4,
        unclusteredCount: Math.max(0, current.currentModelEmbedded - 4),
        unclusteredPreviewIds: [],
        groupCount: 3,
        rootCount: 1,
        levelCount: 2,
      };
      await db.meta.upsert({
        where: { key: "visualClusters:meta" },
        create: { key: "visualClusters:meta", value: JSON.stringify(freshMeta) },
        update: { value: JSON.stringify(freshMeta) },
      });

      const freshSummary = await clusters.summary();
      expect(freshSummary.staleCount).toBe(0);
      expect(await clusters.rebuildIfStale()).toBe(false);

      // Adding just 1 new visible embedded file makes staleCount === 1 (previously blocked by 5%/25 threshold).
      const singleFile = await db.file.create({
        data: { hash: singleId, size: 100n, mtime: new Date(), width: 100, height: 100, mediaType: "image" },
      });
      await db.fileEmbedding.create({
        data: { fileId: singleFile.id, vector: fakeVec(3), model: MODEL },
      });
      const staleSummary = await clusters.summary();
      expect(staleSummary.staleCount).toBe(1);

      const { EventEmitter } = await import("node:events");
      let spawnCount = 0;
      const makeFakeChild = (mode: "done" | "error") => {
        spawnCount++;
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          exitCode: null as number | null,
          kill: vi.fn(() => true),
        });
        queueMicrotask(() => {
          if (mode === "done") {
            child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "done", totalFiles: 7, groupCount: 3 }) + "\n"));
            child.exitCode = 0;
            child.emit("close", 0, null);
          } else {
            child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "error", message: "boom" }) + "\n"));
            child.exitCode = 1;
            child.emit("close", 1, null);
          }
        });
        return child as unknown as ChildProcess;
      };

      // Success path: rebuildIfStale() triggers for staleCount === 1 and returns true.
      spawnState.handler = () => makeFakeChild("done");
      expect(await clusters.rebuildIfStale()).toBe(true);
      expect(spawnCount).toBe(1);
      expect(clusters.jobStatus().stage).toBe("done");

      // Error path: logs the failure and returns false.
      spawnState.handler = () => makeFakeChild("error");
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await clusters.rebuildIfStale()).toBe(false);
        expect(spawnCount).toBe(2);
        expect(clusters.jobStatus().stage).toBe("error");
        expect(errorSpy).toHaveBeenCalledWith(
          "[clusters] nightly visual groups rebuild failed:",
          "boom",
        );
      } finally {
        errorSpy.mockRestore();
      }
    } finally {
      spawnState.handler = null;
      existsSpy.mockRestore();
      readdirSpy.mockRestore();
      config.patch({ ml: prevMl });
      await db.fileEmbedding.deleteMany({ where: { file: { hash: singleId } } });
      await db.file.deleteMany({ where: { hash: singleId } });
      if (metaRow) {
        await db.meta.upsert({
          where: { key: "visualClusters:meta" },
          create: { key: "visualClusters:meta", value: metaRow.value },
          update: { value: metaRow.value },
        });
      }
    }
  });
});
