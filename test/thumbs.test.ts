import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { initDataDir, paths } from "refr/server/services/dataDir";
import {
  catchUpMissingThumbs,
  enqueueThumbs,
  migrateThumbLayout,
  ORIENTATION_FIX_META_KEY,
  rebuildAllThumbs,
  repairRotatedThumbs,
  setOnThumbDrain,
  thumbPath,
  thumbStatus,
} from "refr/server/services/thumbs";
import { db } from "refr/server/db";

const idA = "ab" + "0".repeat(62);
const idB = "cd" + "1".repeat(62);

describe("thumbnail storage layout", () => {
  beforeEach(() => {
    initDataDir();
    fs.rmSync(paths.thumbnails, { recursive: true, force: true });
    fs.mkdirSync(paths.thumbnails, { recursive: true });
  });

  it("shards by the first two hex chars", () => {
    expect(thumbPath(idA)).toBe(path.join(paths.thumbnails, "ab", `${idA}.webp`));
  });

  it("migrates flat files into shard dirs", async () => {
    fs.writeFileSync(path.join(paths.thumbnails, `${idA}.webp`), "a");
    fs.writeFileSync(path.join(paths.thumbnails, `${idB}.webp`), "b");

    expect(await migrateThumbLayout()).toBe(2);

    expect(fs.existsSync(thumbPath(idA))).toBe(true);
    expect(fs.existsSync(thumbPath(idB))).toBe(true);
    expect(fs.existsSync(path.join(paths.thumbnails, `${idA}.webp`))).toBe(false);
  });

  it("is idempotent on an already-sharded dir", async () => {
    fs.mkdirSync(path.dirname(thumbPath(idA)), { recursive: true });
    fs.writeFileSync(thumbPath(idA), "a");
    expect(await migrateThumbLayout()).toBe(0);
    expect(fs.existsSync(thumbPath(idA))).toBe(true);
  });

  it("deduplicates jobs while queued and active", async () => {
    vi.resetModules();
    const other = await import("refr/server/services/thumbs");
    const before = thumbStatus().processed;
    const drained = new Promise<void>((resolve) => setOnThumbDrain(resolve));
    const job = { fileId: idA, mediaType: "image", path: "/missing" };
    enqueueThumbs([job]);
    other.enqueueThumbs([job]);
    await drained;
    setOnThumbDrain(null);
    expect(thumbStatus().processed - before).toBe(1);
    expect(other.thumbStatus()).toEqual(thumbStatus());
  });

  it("pages catch-up and coalesces producers until the bounded queue drains", async () => {
    vi.resetModules();
    const other = await import("refr/server/services/thumbs");
    const files = Array.from({ length: 310 }, (_, i) => ({
      id: i.toString(16).padStart(64, "0"), size: 1n, mtime: new Date(0), addedAt: new Date(0),
      mediaType: "image", width: null, height: null, duration: null, paths: [{ path: "/missing" }],
    }));
    const read = vi.spyOn(db.file, "findMany");
    for (let i = 0; i < files.length; i += 100) read.mockResolvedValueOnce(files.slice(i, i + 100));
    const before = thumbStatus().processed;
    const drained = new Promise<void>((resolve) => setOnThumbDrain(resolve));
    try {
      const run = catchUpMissingThumbs();
      expect(other.catchUpMissingThumbs()).toBe(run);
      expect(thumbStatus().running).toBe(true);
      await run;
      expect(thumbStatus().pending).toBeLessThanOrEqual(256);
      await drained;
      expect(thumbStatus().running).toBe(false);
      expect(thumbStatus().processed - before).toBe(310);
      expect(read).toHaveBeenCalledTimes(4);
      expect(read.mock.calls.every(([args]) => args?.take === 100)).toBe(true);
      expect(read.mock.calls[1]?.[0]?.where?.id).toEqual({ gt: files[99]!.id });
    } finally { read.mockRestore(); setOnThumbDrain(null); }
  });
});

describe("thumbnail orientation repair and rebuild", () => {
  it("repairs pre-existing sideways thumbnails, swapped dimensions, and stale hashes/embeddings", async () => {
    const sharp = (await import("sharp")).default;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-orient-repair-"));
    const rotId = "1a" + "2".repeat(62);
    const plainId = "1b" + "3".repeat(62);
    const rotFile = path.join(dir, "rotated.jpg");
    const plainFile = path.join(dir, "plain.jpg");
    try {
      const svg = Buffer.from(
        '<svg width="160" height="80"><rect width="160" height="80" fill="white"/><rect width="80" height="40" fill="red"/><rect x="80" width="80" height="40" fill="#00ff00"/><rect y="40" width="80" height="40" fill="blue"/></svg>',
      );
      await sharp(svg).jpeg().withMetadata({ orientation: 6 }).toFile(rotFile);
      await sharp(svg).jpeg().toFile(plainFile);

      // Simulate legacy pre-autoOrient state: sideways thumb + swapped DB dims + stale dhash/embedding.
      fs.mkdirSync(path.dirname(thumbPath(rotId)), { recursive: true });
      fs.mkdirSync(path.dirname(thumbPath(plainId)), { recursive: true });
      await sharp(rotFile).resize(512, 512, { fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toFile(thumbPath(rotId));
      await sharp(plainFile).resize(512, 512, { fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toFile(thumbPath(plainId));
      const plainBefore = fs.statSync(thumbPath(plainId)).ino;
      expect((await sharp(thumbPath(rotId)).metadata())).toMatchObject({ width: 160, height: 80 });

      const now = new Date();
      await db.file.create({
        data: {
          id: rotId, size: 100n, mtime: now, mediaType: "image", width: 160, height: 80,
          paths: { create: { path: rotFile, size: 100n, mtime: now } },
          meta: { create: { dhash: 12345n } },
          embedding: { create: { vector: Buffer.alloc(16), model: "test-model" } },
        },
      });
      await db.file.create({
        data: {
          id: plainId, size: 100n, mtime: now, mediaType: "image", width: 160, height: 80,
          paths: { create: { path: plainFile, size: 100n, mtime: now } },
          meta: { create: { dhash: 67890n } },
        },
      });
      await db.meta.deleteMany({ where: { key: ORIENTATION_FIX_META_KEY } });

      await repairRotatedThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));

      // Rotated file: DB dims swapped to upright (80x160), thumbnail rotated upright, derived caches cleared.
      expect(await db.file.findUnique({ where: { id: rotId } })).toMatchObject({ width: 80, height: 160 });
      const { data, info } = await sharp(fs.readFileSync(thumbPath(rotId))).raw().toBuffer({ resolveWithObject: true });
      expect(info).toMatchObject({ width: 80, height: 160 });
      // Orientation 6 = 90° CW: red moves top-right, blue top-left, white bottom-left, green bottom-right.
      const corners = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].map(([x, y]) => {
        const o = (Math.floor(y! * info.height) * info.width + Math.floor(x! * info.width)) * info.channels;
        return [...data.subarray(o, o + 3)].map((v) => Math.round(v / 255)).join("");
      });
      expect(corners).toEqual(["001", "100", "111", "010"]);
      expect((await db.fileMeta.findUnique({ where: { fileId: rotId } }))?.dhash).toBeNull();
      expect(await db.fileEmbedding.findUnique({ where: { fileId: rotId } })).toBeNull();

      // Plain upright file was NOT unnecessarily re-encoded or invalidated.
      expect(fs.statSync(thumbPath(plainId)).ino).toBe(plainBefore);
      expect((await db.fileMeta.findUnique({ where: { fileId: plainId } }))?.dhash).toBe(67890n);

      // Manual rebuild DOES regenerate even unrotated thumbnails.
      await rebuildAllThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect(fs.statSync(thumbPath(plainId)).ino).not.toBe(plainBefore);
    } finally {
      await db.file.deleteMany({ where: { id: { in: [rotId, plainId] } } });
      fs.rmSync(thumbPath(rotId), { force: true });
      fs.rmSync(thumbPath(plainId), { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defers marking orientation repair done while a library file is unavailable", async () => {
    const sharp = (await import("sharp")).default;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-orient-unavail-"));
    const id = "1c" + "4".repeat(62);
    const file = path.join(dir, "later.jpg");
    try {
      const now = new Date();
      await db.file.create({
        data: {
          id, size: 100n, mtime: now, mediaType: "image", width: 120, height: 60,
          paths: { create: { path: file, size: 100n, mtime: now } },
        },
      });
      await db.meta.deleteMany({ where: { key: ORIENTATION_FIX_META_KEY } });

      // File does not exist yet (simulates unmounted share): sweep finishes without marking complete.
      await repairRotatedThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect(await db.meta.findUnique({ where: { key: ORIENTATION_FIX_META_KEY } })).toBeNull();

      // Once the file appears, a subsequent repair fixes its dims and generates an upright thumbnail.
      const svg = Buffer.from('<svg width="120" height="60"><rect width="120" height="60" fill="red"/></svg>');
      await sharp(svg).jpeg().withMetadata({ orientation: 8 }).toFile(file);
      await repairRotatedThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect(await db.file.findUnique({ where: { id } })).toMatchObject({ width: 60, height: 120 });
      expect(await sharp(thumbPath(id)).metadata()).toMatchObject({ width: 60, height: 120 });
    } finally {
      await db.file.deleteMany({ where: { id } });
      fs.rmSync(thumbPath(id), { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
