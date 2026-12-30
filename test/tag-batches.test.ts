import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "refr/server/db";
import * as tags from "refr/server/services/tags";
import {
  ChunkedTagEditError,
  TAG_EDIT_CHUNK_SIZE,
  TAG_UNDO_CHUNK_MAX_BYTES,
  chunkTagFileIds,
  chunkTagUndoChanges,
  createChunkedTagUndoRunner,
  runChunkedTagCounts,
  runChunkedTagEdit,
  sortTagCounts,
  type ChunkProgress,
  type TagCount,
  type TagUndoChange,
} from "refr/lib/tag-batches";

const mkSha = (n: number) => n.toString(16).padStart(64, "0");

describe("tag batch chunking", () => {
  it("deduplicates fileIds preserving order and bounds 34k SHA-256 IDs well below 1 MB per request", () => {
    expect(chunkTagFileIds([])).toEqual([]);
    expect(chunkTagFileIds(["a", "b", "a", "c", "b"], 2)).toEqual([["a", "b"], ["c"]]);

    const ids = Array.from({ length: 34_000 }, (_, i) => mkSha(i));
    const chunks = chunkTagFileIds(ids);
    expect(chunks.length).toBe(Math.ceil(34_000 / TAG_EDIT_CHUNK_SIZE));
    expect(chunks.reduce((sum, c) => sum + c.length, 0)).toBe(34_000);
    for (const chunk of chunks) {
      const jsonBytes = Buffer.byteLength(
        JSON.stringify({ fileIds: chunk, add: ["some/tag"], remove: [] }),
        "utf8",
      );
      expect(jsonBytes).toBeLessThan(200 * 1024);
    }
  });

  it("bounds undo chunks by both entry count and payload byte budget", () => {
    expect(chunkTagUndoChanges([])).toEqual([]);

    const small: TagUndoChange[] = Array.from({ length: 5 }, (_, i) => ({
      fileId: `f-${i}`,
      before: ["a"],
      after: ["a", "b"],
    }));
    expect(chunkTagUndoChanges(small, 2, 1024 * 1024).map((c) => c.length)).toEqual([2, 2, 1]);

    // Heavy tag lists should split by byte budget long before hitting item count limit
    const heavyTags = Array.from({ length: 30 }, (_, i) => `category/subcategory/descriptive-tag-${i}`);
    const heavy: TagUndoChange[] = Array.from({ length: 500 }, (_, i) => ({
      fileId: mkSha(i),
      before: heavyTags,
      after: [...heavyTags, "added/tag"],
    }));
    const chunks = chunkTagUndoChanges(heavy);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flat().length).toBe(heavy.length);
    for (const chunk of chunks) {
      const jsonBytes = Buffer.byteLength(JSON.stringify({ changes: chunk }), "utf8");
      expect(jsonBytes).toBeLessThan(TAG_UNDO_CHUNK_MAX_BYTES);
    }

    // A single entry exceeding maxBytes still makes progress as a 1-item chunk
    const huge = chunkTagUndoChanges([heavy[0]!], 100, 10);
    expect(huge).toHaveLength(1);
    expect(huge[0]).toHaveLength(1);
  });

  it("runs edit chunks sequentially, reports progress, and surfaces partial state on failure", async () => {
    const order: string[][] = [];
    const progressEvents: ChunkProgress[] = [];
    let started: ChunkProgress | null = null;

    const result = await runChunkedTagEdit({
      fileIds: ["f1", "f2", "f3", "f2", "f4", "f5"],
      chunkSize: 2,
      onStart: (p) => { started = p; },
      onChunkDone: (_changes, p) => { progressEvents.push(p); },
      executeChunk: async (chunk) => {
        order.push(chunk);
        return {
          changes: chunk.map((fileId) => ({ fileId, before: [], after: ["art"] })),
        };
      },
    });

    expect(order).toEqual([["f1", "f2"], ["f3", "f4"], ["f5"]]);
    expect(started).toEqual({ processed: 0, total: 5, chunkIndex: 0, chunkCount: 3 });
    expect(progressEvents).toEqual([
      { processed: 2, total: 5, chunkIndex: 1, chunkCount: 3 },
      { processed: 4, total: 5, chunkIndex: 2, chunkCount: 3 },
      { processed: 5, total: 5, chunkIndex: 3, chunkCount: 3 },
    ]);
    expect(result.changes.map((c) => c.fileId)).toEqual(["f1", "f2", "f3", "f4", "f5"]);

    // Mid-batch failure preserves committed changes and exact progress
    const boom = new Error("network dropped");
    let call = 0;
    try {
      await runChunkedTagEdit({
        fileIds: ["a1", "a2", "a3", "a4", "a5"],
        chunkSize: 2,
        executeChunk: async (chunk) => {
          call++;
          if (call === 2) throw boom;
          return { changes: chunk.map((fileId) => ({ fileId, before: [], after: ["art"] })) };
        },
      });
      expect.unreachable("should have thrown ChunkedTagEditError");
    } catch (err) {
      expect(err).toBeInstanceOf(ChunkedTagEditError);
      const partial = err as ChunkedTagEditError;
      expect(partial.cause).toBe(boom);
      expect(partial.processed).toBe(2);
      expect(partial.total).toBe(5);
      expect(partial.chunkCount).toBe(3);
      expect(partial.changes.map((c) => c.fileId)).toEqual(["a1", "a2"]);
    }
  });

  it("resumes chunked undo from the first un-undone chunk after a transient failure", async () => {
    const initial: TagUndoChange[] = ["u1", "u2", "u3", "u4", "u5"].map((fileId) => ({
      fileId,
      before: [],
      after: ["art"],
    }));
    const calls: string[][] = [];
    let shouldFailSecond = true;

    const runUndo = createChunkedTagUndoRunner(initial, {
      maxItems: 2,
      executeChunk: async (chunk) => {
        const ids = chunk.map((c) => c.fileId);
        calls.push(ids);
        if (shouldFailSecond && ids[0] === "u3") {
          shouldFailSecond = false;
          throw new Error("transient error");
        }
      },
    });

    await expect(runUndo()).rejects.toThrow("transient error");
    expect(calls).toEqual([["u1", "u2"], ["u3", "u4"]]);

    // Retrying skips already-undone u1/u2 and completes u3/u4 + u5
    const secondAttempt = await runUndo();
    expect(secondAttempt).toEqual({ undone: 3, chunkCount: 2 });
    expect(calls).toEqual([["u1", "u2"], ["u3", "u4"], ["u3", "u4"], ["u5"]]);

    // Calling again once fully undone is a no-op
    expect(await runUndo()).toEqual({ undone: 0, chunkCount: 0 });
  });

  it("tallies tag counts across chunks, sorts descending with alphabetical tie-breaks, and honors abort", async () => {
    expect(
      sortTagCounts([
        ["b", 2],
        ["a", 2],
        ["c", 5],
        ["zero", 0],
      ]),
    ).toEqual([
      { name: "c", count: 5 },
      { name: "a", count: 2 },
      { name: "b", count: 2 },
    ]);

    const perFile: Record<string, string[]> = {
      f1: ["art/portrait", "sketch"],
      f2: ["art/portrait", "lighting/warm"],
      f3: ["art/portrait", "sketch", "lighting/warm"],
      f4: ["lighting/warm"],
      f5: ["sketch"],
    };
    const seenChunks: string[][] = [];
    const progressEvents: ChunkProgress[] = [];

    const res = await runChunkedTagCounts({
      fileIds: ["f1", "f2", "f1", "f3", "f4", "f5"],
      chunkSize: 2,
      onChunkDone: (_merged, p) => { progressEvents.push(p); },
      executeChunk: async (chunk) => {
        seenChunks.push(chunk);
        const map = new Map<string, number>();
        for (const id of chunk) {
          for (const t of perFile[id] ?? []) map.set(t, (map.get(t) ?? 0) + 1);
        }
        return sortTagCounts(map);
      },
    });

    expect(seenChunks).toEqual([["f1", "f2"], ["f3", "f4"], ["f5"]]);
    expect(progressEvents).toEqual([
      { processed: 2, total: 5, chunkIndex: 1, chunkCount: 3 },
      { processed: 4, total: 5, chunkIndex: 2, chunkCount: 3 },
      { processed: 5, total: 5, chunkIndex: 3, chunkCount: 3 },
    ]);
    expect(res.aborted).toBe(false);
    expect(res.counts).toEqual([
      { name: "art/portrait", count: 3 },
      { name: "lighting/warm", count: 3 },
      { name: "sketch", count: 3 },
    ]);

    // Abort mid-stream stops further chunks
    const controller = new AbortController();
    const abortedChunks: string[][] = [];
    const abortedRes = await runChunkedTagCounts({
      fileIds: ["f1", "f2", "f3", "f4", "f5"],
      chunkSize: 2,
      signal: controller.signal,
      executeChunk: async (chunk) => {
        abortedChunks.push(chunk);
        controller.abort();
        return [{ name: "sketch", count: 1 }] satisfies TagCount[];
      },
    });
    expect(abortedChunks).toEqual([["f1", "f2"]]);
    expect(abortedRes.aborted).toBe(true);
  });
});

describe("chunked tag edit + undo integration with tags service", () => {
  const prefix = "tag-batch-int-";
  const fileIds = Array.from({ length: 5 }, (_, i) => `${prefix}file-${i}`);
  const uniqueTag = "batch-chunk-test-only-tag";

  beforeAll(async () => {
    const now = new Date();
    for (const hash of fileIds) {
      await db.file.create({
        data: { hash, mediaType: "image", size: 100, mtime: now },
      });
    }
  });

  afterAll(async () => {
    await db.file.deleteMany({ where: { hash: { in: fileIds } } });
    await db.tag.deleteMany({ where: { name: uniqueTag } });
  });

  it("applies and undoes tags across chunks cleanly and prunes unused tags after final undo chunk", async () => {
    const editRes = await runChunkedTagEdit({
      fileIds,
      chunkSize: 2,
      executeChunk: (chunk) => tags.setTags(chunk, [uniqueTag], []),
    });
    expect(editRes.chunkCount).toBe(3);
    expect(editRes.changes).toHaveLength(5);

    for (const id of fileIds) {
      expect(await tags.forFiles([id])).toEqual([uniqueTag]);
    }
    expect(await db.tag.findUnique({ where: { name: uniqueTag } })).not.toBeNull();

    const runUndo = createChunkedTagUndoRunner(editRes.changes, {
      maxItems: 2,
      executeChunk: (chunk) => tags.undoTags(chunk),
    });
    const undoRes = await runUndo();
    expect(undoRes).toEqual({ undone: 5, chunkCount: 3 });

    for (const id of fileIds) {
      expect(await tags.forFiles([id])).toEqual([]);
    }
    expect(await db.tag.findUnique({ where: { name: uniqueTag } })).toBeNull();
  });

  it("tallies, chunk-removes, and undoes removals across chunks cleanly", async () => {
    const tagA = "batch-chunk-remove-a";
    const tagB = "batch-chunk-remove-b";
    try {
      await tags.setTags(fileIds, [tagA], []);
      await tags.setTags(fileIds.slice(0, 2), [tagB], []);

      const tallied = await runChunkedTagCounts({
        fileIds,
        chunkSize: 2,
        executeChunk: (chunk) => tags.countsForFiles(chunk),
      });
      expect(tallied.chunkCount).toBe(3);
      expect(tallied.counts).toEqual([
        { name: tagA, count: 5 },
        { name: tagB, count: 2 },
      ]);

      const removeRes = await runChunkedTagEdit({
        fileIds,
        chunkSize: 2,
        executeChunk: (chunk) => tags.setTags(chunk, [], [tagA, tagB]),
      });
      expect(removeRes.chunkCount).toBe(3);
      expect(removeRes.changes).toHaveLength(5);

      const afterRemove = await runChunkedTagCounts({
        fileIds,
        chunkSize: 2,
        executeChunk: (chunk) => tags.countsForFiles(chunk),
      });
      expect(afterRemove.counts).toEqual([]);
      expect(await db.tag.findUnique({ where: { name: tagA } })).toBeNull();
      expect(await db.tag.findUnique({ where: { name: tagB } })).toBeNull();

      const runUndo = createChunkedTagUndoRunner(removeRes.changes, {
        maxItems: 2,
        executeChunk: (chunk) => tags.undoTags(chunk),
      });
      expect(await runUndo()).toEqual({ undone: 5, chunkCount: 3 });

      const afterUndo = await runChunkedTagCounts({
        fileIds,
        chunkSize: 2,
        executeChunk: (chunk) => tags.countsForFiles(chunk),
      });
      expect(afterUndo.counts).toEqual([
        { name: tagA, count: 5 },
        { name: tagB, count: 2 },
      ]);
    } finally {
      await tags.setTags(fileIds, [], [tagA, tagB]);
      await db.tag.deleteMany({ where: { name: { in: [tagA, tagB] } } });
    }
  });
});
