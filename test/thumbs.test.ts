import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { initDataDir, paths } from "refr/server/services/dataDir";
import {
  catchUpMissingThumbs,
  enqueueThumbs,
  migrateThumbLayout,
  ORIENTATION_FIX_CURSOR_KEY,
  ORIENTATION_FIX_META_KEY,
  ORIENTATION_FIX_PENDING_KEY,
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

  it("deduplicates jobs while queued and active and resets counters between idle runs", async () => {
    vi.resetModules();
    const other = await import("refr/server/services/thumbs");
    const drained = new Promise<void>((resolve) => setOnThumbDrain(resolve));
    const job = { fileId: idA, mediaType: "image", path: "/missing" };
    enqueueThumbs([job]);
    other.enqueueThumbs([job]);
    await drained;
    setOnThumbDrain(null);
    expect(thumbStatus()).toMatchObject({ running: false, processed: 1, total: 1 });
    expect(other.thumbStatus()).toEqual(thumbStatus());

    // Starting a new batch after going idle resets processed/total instead of accumulating forever.
    const drained2 = new Promise<void>((resolve) => setOnThumbDrain(resolve));
    enqueueThumbs([{ fileId: idB, mediaType: "image", path: "/missing" }]);
    await drained2;
    setOnThumbDrain(null);
    expect(thumbStatus()).toMatchObject({ running: false, processed: 1, total: 1 });
  });

  it("pages catch-up, skips unavailable/previously-failed files, and coalesces producers until the bounded queue drains", async () => {
    vi.resetModules();
    const other = await import("refr/server/services/thumbs");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-catchup-"));
    const unreadableImg = path.join(dir, "broken.jpg");
    fs.writeFileSync(unreadableImg, "not-a-valid-image");
    const files = Array.from({ length: 310 }, (_, i) => ({
      id: i + 1, hash: i.toString(16).padStart(64, "0"), size: 1n, mtime: new Date(0), addedAt: new Date(0),
      mediaType: "image", ext: "jpg", width: null, height: null, duration: null, paths: [{ path: unreadableImg }],
    }));
    const read = vi.spyOn(db.file, "findMany");
    for (let i = 0; i < files.length; i += 100) read.mockResolvedValueOnce(files.slice(i, i + 100));
    const drained = new Promise<void>((resolve) => setOnThumbDrain(resolve));
    try {
      const run = catchUpMissingThumbs();
      expect(other.catchUpMissingThumbs()).toBe(run);
      expect(thumbStatus().running).toBe(true);
      await run;
      expect(thumbStatus().pending).toBeLessThanOrEqual(256);
      await drained;
      expect(thumbStatus().running).toBe(false);
      expect(thumbStatus().processed).toBe(310);
      expect(thumbStatus().total).toBe(310);
      expect(read).toHaveBeenCalledTimes(4);
      expect(read.mock.calls.every(([args]) => args?.take === 100)).toBe(true);
      expect(read.mock.calls[1]?.[0]?.where?.id).toEqual({ gt: files[99]!.id });

      // A second catch-up pass skips files that already failed decoding on readable paths
      // as well as files whose source paths are unavailable on disk.
      read.mockResolvedValueOnce([
        files[0]!,
        { ...files[1]!, id: 999, hash: "ff" + "9".repeat(62), paths: [{ path: path.join(dir, "does-not-exist.jpg") }] },
      ]);
      await catchUpMissingThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect(thumbStatus().total).toBe(0);
      expect(thumbStatus().processed).toBe(0);
    } finally {
      read.mockRestore();
      setOnThumbDrain(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
      const rotRow = await db.file.create({
        data: {
          hash: rotId, size: 100n, mtime: now, mediaType: "image", width: 160, height: 80,
          paths: { create: { path: rotFile, size: 100n, mtime: now } },
          meta: { create: { dhash: 12345n } },
          embedding: { create: { vector: Buffer.alloc(16), model: "test-model" } },
        },
      });
      const plainRow = await db.file.create({
        data: {
          hash: plainId, size: 100n, mtime: now, mediaType: "image", width: 160, height: 80,
          paths: { create: { path: plainFile, size: 100n, mtime: now } },
          meta: { create: { dhash: 67890n } },
        },
      });
      await db.meta.deleteMany({ where: { key: ORIENTATION_FIX_META_KEY } });

      await repairRotatedThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));

      // Rotated file: DB dims swapped to upright (80x160), thumbnail rotated upright, derived caches cleared.
      expect(await db.file.findUnique({ where: { id: rotRow.id } })).toMatchObject({ width: 80, height: 160 });
      const { data, info } = await sharp(fs.readFileSync(thumbPath(rotId))).raw().toBuffer({ resolveWithObject: true });
      expect(info).toMatchObject({ width: 80, height: 160 });
      // Orientation 6 = 90° CW: red moves top-right, blue top-left, white bottom-left, green bottom-right.
      const corners = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].map(([x, y]) => {
        const o = (Math.floor(y! * info.height) * info.width + Math.floor(x! * info.width)) * info.channels;
        return [...data.subarray(o, o + 3)].map((v) => Math.round(v / 255)).join("");
      });
      expect(corners).toEqual(["001", "100", "111", "010"]);
      expect((await db.fileMeta.findUnique({ where: { fileId: rotRow.id } }))?.dhash).toBeNull();
      expect(await db.fileEmbedding.findUnique({ where: { fileId: rotRow.id } })).toBeNull();

      // Plain upright file was NOT unnecessarily re-encoded or invalidated.
      expect(fs.statSync(thumbPath(plainId)).ino).toBe(plainBefore);
      expect((await db.fileMeta.findUnique({ where: { fileId: plainRow.id } }))?.dhash).toBe(67890n);

      // Manual rebuild DOES regenerate even unrotated thumbnails.
      await rebuildAllThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect(fs.statSync(thumbPath(plainId)).ino).not.toBe(plainBefore);
    } finally {
      await db.file.deleteMany({ where: { hash: { in: [rotId, plainId] } } });
      fs.rmSync(thumbPath(rotId), { force: true });
      fs.rmSync(thumbPath(plainId), { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defers only unavailable files without re-repairing already-repaired thumbnails", async () => {
    const sharp = (await import("sharp")).default;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-orient-unavail-"));
    const availId = "1c" + "3".repeat(62);
    const unavailId = "1c" + "4".repeat(62);
    const availFile = path.join(dir, "avail.jpg");
    const unavailFile = path.join(dir, "later.jpg");
    try {
      const svg = Buffer.from('<svg width="120" height="60"><rect width="120" height="60" fill="red"/></svg>');
      await sharp(svg).jpeg().withMetadata({ orientation: 6 }).toFile(availFile);
      fs.mkdirSync(path.dirname(thumbPath(availId)), { recursive: true });
      await sharp(availFile).resize(512, 512, { fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toFile(thumbPath(availId));

      const now = new Date();
      await db.file.create({
        data: {
          hash: availId, size: 100n, mtime: now, mediaType: "image", width: 120, height: 60,
          paths: { create: { path: availFile, size: 100n, mtime: now } },
        },
      });
      await db.file.create({
        data: {
          hash: unavailId, size: 100n, mtime: now, mediaType: "image", width: 120, height: 60,
          paths: { create: { path: unavailFile, size: 100n, mtime: now } },
        },
      });
      await db.meta.deleteMany({
        where: { key: { in: [ORIENTATION_FIX_META_KEY, ORIENTATION_FIX_CURSOR_KEY, ORIENTATION_FIX_PENDING_KEY] } },
      });

      // Unavail file does not exist yet (simulates unmounted share): sweep repairs availId and defers only unavailId.
      await repairRotatedThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect(await db.meta.findUnique({ where: { key: ORIENTATION_FIX_META_KEY } })).toBeNull();
      const pending1 = JSON.parse((await db.meta.findUnique({ where: { key: ORIENTATION_FIX_PENDING_KEY } }))?.value ?? "[]") as string[];
      expect(pending1).toContain(unavailId);
      expect(pending1).not.toContain(availId);
      expect(await db.file.findUnique({ where: { hash: availId } })).toMatchObject({ width: 60, height: 120 });
      expect(await sharp(thumbPath(availId)).metadata()).toMatchObject({ width: 60, height: 120 });
      const availInoAfterFirst = fs.statSync(thumbPath(availId)).ino;

      // Repeating while unavailId is still missing does NOT re-repair availId or enqueue any work.
      await repairRotatedThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect(fs.statSync(thumbPath(availId)).ino).toBe(availInoAfterFirst);
      expect(thumbStatus().total).toBe(0);

      // Once unavailFile appears, a subsequent repair fixes ONLY unavailId and removes it from pending.
      await sharp(svg).jpeg().withMetadata({ orientation: 8 }).toFile(unavailFile);
      await repairRotatedThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect(fs.statSync(thumbPath(availId)).ino).toBe(availInoAfterFirst);
      expect(thumbStatus().total).toBe(1);
      expect(await db.file.findUnique({ where: { hash: unavailId } })).toMatchObject({ width: 60, height: 120 });
      expect(await sharp(thumbPath(unavailId)).metadata()).toMatchObject({ width: 60, height: 120 });
      const pendingAfter = JSON.parse((await db.meta.findUnique({ where: { key: ORIENTATION_FIX_PENDING_KEY } }))?.value ?? "[]") as string[];
      expect(pendingAfter).not.toContain(unavailId);
    } finally {
      await db.file.deleteMany({ where: { hash: { in: [availId, unavailId] } } });
      fs.rmSync(thumbPath(availId), { force: true });
      fs.rmSync(thumbPath(unavailId), { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks orientation repair complete even when a rotated image has a corrupt body", async () => {
    const sharp = (await import("sharp")).default;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-orient-corrupt-"));
    const goodId = "1d" + "5".repeat(62);
    const corruptId = "1d" + "6".repeat(62);
    const goodFile = path.join(dir, "good.jpg");
    const corruptFile = path.join(dir, "truncated.jpg");
    const findMany = vi.spyOn(db.file, "findMany");
    try {
      const svg = Buffer.from('<svg width="120" height="60"><rect width="120" height="60" fill="blue"/></svg>');
      const fullJpeg = await sharp(svg).jpeg().withMetadata({ orientation: 6 }).toBuffer();
      fs.writeFileSync(goodFile, fullJpeg);
      // Keep the EXIF/SOF header intact so sharp().metadata() reports orientation 6,
      // but truncate the compressed scan data so full pixel decoding fails in makeThumb().
      const sos = fullJpeg.indexOf(Buffer.from([0xff, 0xda]));
      expect(sos).toBeGreaterThan(0);
      fs.writeFileSync(corruptFile, fullJpeg.subarray(0, sos + 20));
      expect((await sharp(corruptFile).metadata()).orientation).toBe(6);

      const now = new Date();
      const goodRow = await db.file.create({
        data: {
          hash: goodId, size: BigInt(fullJpeg.length), mtime: now, mediaType: "image", width: 120, height: 60,
          paths: { create: { path: goodFile, size: BigInt(fullJpeg.length), mtime: now } },
        },
      });
      const corruptRow = await db.file.create({
        data: {
          hash: corruptId, size: 100n, mtime: now, mediaType: "image", width: 120, height: 60,
          paths: { create: { path: corruptFile, size: 100n, mtime: now } },
        },
      });
      await db.meta.deleteMany({
        where: { key: { in: [ORIENTATION_FIX_META_KEY, ORIENTATION_FIX_CURSOR_KEY, ORIENTATION_FIX_PENDING_KEY] } },
      });

      // Scope the sweep to only our two fixtures so unrelated test rows in the shared DB don't interfere.
      findMany.mockResolvedValueOnce([
        { id: goodRow.id, hash: goodId, width: 120, height: 60, paths: [{ path: goodFile }] },
        { id: corruptRow.id, hash: corruptId, width: 120, height: 60, paths: [{ path: corruptFile }] },
      ] as unknown as Awaited<ReturnType<typeof db.file.findMany>>);

      await repairRotatedThumbs();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect((await db.meta.findUnique({ where: { key: ORIENTATION_FIX_META_KEY } }))?.value).toBe("1");
      expect(await db.meta.findUnique({ where: { key: ORIENTATION_FIX_CURSOR_KEY } })).toBeNull();
      expect(await db.meta.findUnique({ where: { key: ORIENTATION_FIX_PENDING_KEY } })).toBeNull();
      expect(await sharp(thumbPath(goodId)).metadata()).toMatchObject({ width: 60, height: 120 });

      // Subsequent call is an immediate no-op and does not re-encode goodId.
      const goodIno = fs.statSync(thumbPath(goodId)).ino;
      await repairRotatedThumbs();
      expect(fs.statSync(thumbPath(goodId)).ino).toBe(goodIno);
    } finally {
      findMany.mockRestore();
      await db.file.deleteMany({ where: { hash: { in: [goodId, corruptId] } } });
      fs.rmSync(thumbPath(goodId), { force: true });
      fs.rmSync(thumbPath(corruptId), { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs a forced follow-up and invokes onDone when arriving while a non-forced job is in flight", async () => {
    const sharp = (await import("sharp")).default;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-inflight-force-"));
    const id = "1e" + "7".repeat(62);
    const file = path.join(dir, "rot.jpg");
    try {
      const svg = Buffer.from('<svg width="120" height="60"><rect width="120" height="60" fill="green"/></svg>');
      await sharp(svg).jpeg().withMetadata({ orientation: 6 }).toFile(file);
      // Pre-populate a legacy sideways thumbnail so a non-forced job would skip overwriting it.
      fs.mkdirSync(path.dirname(thumbPath(id)), { recursive: true });
      await sharp(file).resize(512, 512, { fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toFile(thumbPath(id));
      expect(await sharp(thumbPath(id)).metadata()).toMatchObject({ width: 120, height: 60 });

      const done = new Promise<boolean>((resolve) => {
        // First enqueue starts immediately (in-flight, non-forced).
        enqueueThumbs([{ fileId: id, mediaType: "image", path: file }]);
        // Forced job arrives synchronously while the non-forced job is already in-flight.
        enqueueThumbs([{ fileId: id, mediaType: "image", path: file, force: true, onDone: resolve }]);
      });
      expect(await done).toBe(true);
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect(await sharp(fs.readFileSync(thumbPath(id))).metadata()).toMatchObject({ width: 60, height: 120 });
    } finally {
      fs.rmSync(thumbPath(id), { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
