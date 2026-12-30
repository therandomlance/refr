import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { db } from "refr/server/db";
import * as config from "refr/server/services/config";
import { scanNow } from "refr/server/services/scanner";
import * as searches from "refr/server/services/searches";
import { vectorSearch } from "refr/server/services/semantic";
import { deleteTag, merge, rename } from "refr/server/services/tags";
import { registerOnThumbDrain, thumbStatus } from "refr/server/services/thumbs";
import { readJson, writeJson } from "refr/server/services/jsonStore";
import { paths } from "refr/server/services/dataDir";

vi.mock("refr/server/services/requestAuth", () => ({ requestAuthed: async () => true }));
import { GET as getFile } from "refr/app/api/file/[id]/route";

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

describe("scanner keeps paths of unavailable libraries", () => {
  it("does not unlink a missing/empty library root, but does unlink deleted files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "refr-unavail-"));
    const lib = path.join(root, "lib");
    fs.mkdirSync(lib);
    const keep = path.join(lib, "keep.jpg");
    const gone = path.join(lib, "gone.jpg");
    fs.writeFileSync(keep, "unavail-keep");
    fs.writeFileSync(gone, "unavail-gone");
    const previous = config.get().libraries;
    try {
      config.patch({ libraries: [lib] });
      await scanNow();
      expect(await db.filePath.count({ where: { path: { in: [keep, gone] } } })).toBe(2);

      // simulate an unmounted share: root exists but is empty
      fs.renameSync(lib, path.join(root, "parked"));
      fs.mkdirSync(lib);
      await scanNow();
      expect(await db.filePath.count({ where: { path: { in: [keep, gone] } } })).toBe(2);

      // root missing entirely
      fs.rmdirSync(lib);
      await scanNow();
      expect(await db.filePath.count({ where: { path: { in: [keep, gone] } } })).toBe(2);

      // back online with one file really deleted → only that path unlinks
      fs.renameSync(path.join(root, "parked"), lib);
      fs.rmSync(gone);
      await scanNow();
      expect(await db.filePath.findUnique({ where: { path: keep } })).not.toBeNull();
      expect(await db.filePath.findUnique({ where: { path: gone } })).toBeNull();
    } finally {
      config.patch({ libraries: previous });
      await db.file.deleteMany({ where: { hash: { in: [sha("unavail-keep"), sha("unavail-gone")] } } });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("tag operations carry suggestion denials", () => {
  const denials = async (prefix: string) =>
    (await db.suggestionDenial.findMany({
      where: { tagName: { startsWith: prefix } },
      include: { file: { select: { hash: true } } },
      orderBy: [{ tagName: "asc" }, { fileId: "asc" }],
    })).map((d) => `${d.tagName}:${d.file.hash}`).sort();

  it("rename / merge / delete", async () => {
    const ids = ["den-f1", "den-f2"];
    const f1 = await db.file.create({ data: { hash: "den-f1", size: 1, mtime: new Date(), mediaType: "image" } });
    const f2 = await db.file.create({ data: { hash: "den-f2", size: 1, mtime: new Date(), mediaType: "image" } });
    try {
      await db.tag.createMany({ data: [{ name: "dena" }, { name: "dena/b" }, { name: "denm" }, { name: "denz" }] });
      await db.suggestionDenial.createMany({ data: [
        { tagName: "dena", fileId: f1.id },
        { tagName: "dena/b", fileId: f2.id },
        { tagName: "denm", fileId: f1.id },
        { tagName: "denz", fileId: f1.id },
      ] });

      // rename into its own subtree exercises "new names overlap old ones"
      await rename("dena", "dena/x");
      expect(await denials("dena")).toEqual(["dena/x/b:den-f2", "dena/x:den-f1"]);

      // merge: duplicate (denz → denm, same file) collapses
      await merge(["denz"], "denm");
      expect(await denials("denm")).toEqual(["denm:den-f1"]);
      expect(await denials("denz")).toEqual([]);

      await deleteTag("dena");
      expect(await denials("dena")).toEqual([]);
    } finally {
      await db.tag.deleteMany({ where: { name: { startsWith: "den" } } });
      await db.file.deleteMany({ where: { hash: { in: ids } } });
    }
  });
});

describe("jsonStore", () => {
  it("keeps a copy of an invalid file before callers overwrite it", () => {
    const file = path.join(paths.root, "review-fixes-store.json");
    const schema = z.object({ n: z.number() });
    fs.writeFileSync(file, JSON.stringify({ n: "not a number" }));
    try {
      expect(readJson(file, schema)).toBeNull();
      expect(readJson(file, schema)).toBeNull(); // second read: no duplicate backup
      const backups = fs.readdirSync(paths.root).filter((f) => f.startsWith("review-fixes-store.json.invalid-"));
      expect(backups).toHaveLength(1);
      expect(fs.readFileSync(path.join(paths.root, backups[0]!), "utf8")).toContain("not a number");
      writeJson(file, { n: 1 });
      expect(readJson(file, schema)).toEqual({ n: 1 });
    } finally {
      for (const f of fs.readdirSync(paths.root)) {
        if (f.startsWith("review-fixes-store.json")) fs.rmSync(path.join(paths.root, f), { force: true });
      }
    }
  });
});

describe("config watcher", () => {
  it("keeps firing after atomic (rename) writes", async () => {
    config.watch();
    const seen: string[] = [];
    const onChange = (c: config.Config) => seen.push(c.scanTime ?? "null");
    config.configEvents.on("change", onChange);
    const original = fs.readFileSync(paths.config, "utf8");
    const externalWrite = (scanTime: string) => {
      const next = original.replace(/^scanTime:.*$/m, `scanTime: "${scanTime}"`);
      fs.writeFileSync(paths.config + ".ext", next);
      fs.renameSync(paths.config + ".ext", paths.config);
    };
    try {
      for (const t of ["01:11", "02:22", "03:33"]) {
        externalWrite(t);
        await expect.poll(() => seen.at(-1), { timeout: 3000 }).toBe(t);
      }
    } finally {
      config.configEvents.off("change", onChange);
      fs.writeFileSync(paths.config, original);
    }
  });
});

describe("file route security headers", () => {
  it("sandboxes SVG responses and sets nosniff on full and range responses", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-svg-"));
    const svgPath = path.join(dir, "xss.svg");
    const body = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`;
    fs.writeFileSync(svgPath, body);
    const id = sha(body);
    const f = await db.file.upsert({
      where: { hash: id },
      create: { hash: id, size: BigInt(body.length), mtime: new Date(), mediaType: "image" },
      update: {},
    });
    await db.filePath.upsert({
      where: { path: svgPath },
      create: { path: svgPath, fileId: f.id, size: BigInt(body.length), mtime: new Date() },
      update: { fileId: f.id },
    });
    try {
      const res = await getFile(new Request(`http://localhost/api/file/${id}`), { params: Promise.resolve({ id }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/svg+xml");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(res.headers.get("content-security-policy")).toContain("sandbox");

      const partial = await getFile(
        new Request(`http://localhost/api/file/${id}`, { headers: { range: "bytes=0-10" } }),
        { params: Promise.resolve({ id }) },
      );
      expect(partial.status).toBe(206);
      expect(partial.headers.get("x-content-type-options")).toBe("nosniff");
      expect(partial.headers.get("content-security-policy")).toContain("sandbox");
      expect(partial.headers.get("cache-control")).toContain("immutable");
    } finally {
      await db.file.deleteMany({ where: { hash: id } });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("saved searches rename safety", () => {
  it("rejects empty names and ignores missing sources without deleting the target", () => {
    searches.save("rf-keep", []);
    try {
      expect(() => searches.rename("rf-keep", "")).toThrow(/empty/);
      expect(() => searches.rename("rf-keep", "   ")).toThrow(/empty/);
      searches.rename("rf-does-not-exist", "rf-keep");
      expect(searches.list().some((n) => n.t === "search" && n.name === "rf-keep")).toBe(true);
    } finally {
      searches.remove("rf-keep");
    }
  });
});

describe("scanner regression fixes", () => {
  it("recalculates File.mtime when a newer duplicate path is deleted or repointed, and keeps boot thumb-drain hooks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-mtime-"));
    const olderPath = path.join(dir, "older.jpg");
    const newerPath = path.join(dir, "newer.jpg");
    const content = "same-content-for-mtime-test";
    const id = sha(content);
    const oldTime = new Date("2022-01-01T00:00:00.000Z");
    const newTime = new Date("2024-06-01T00:00:00.000Z");
    fs.writeFileSync(olderPath, content);
    fs.writeFileSync(newerPath, content);
    fs.utimesSync(olderPath, oldTime, oldTime);
    fs.utimesSync(newerPath, newTime, newTime);

    const drainSpy = vi.fn();
    registerOnThumbDrain("test-dhash-preservation", drainSpy);
    const previous = config.get().libraries;
    try {
      config.patch({ libraries: [dir] });
      await scanNow();
      await vi.waitFor(() => expect(thumbStatus().running).toBe(false));
      expect(drainSpy).toHaveBeenCalled();
      expect((await db.file.findUnique({ where: { hash: id } }))?.mtime.getTime()).toBe(newTime.getTime());

      // Repoint newerPath to new content → old file's mtime must drop back to olderPath's mtime
      fs.writeFileSync(newerPath, "brand-new-content-repoint");
      fs.utimesSync(newerPath, new Date("2025-01-01T00:00:00.000Z"), new Date("2025-01-01T00:00:00.000Z"));
      await scanNow();
      expect((await db.file.findUnique({ where: { hash: id } }))?.mtime.getTime()).toBe(oldTime.getTime());

      // Add another newer path then delete it → mtime must again drop back to oldTime
      const thirdPath = path.join(dir, "third.jpg");
      fs.writeFileSync(thirdPath, content);
      fs.utimesSync(thirdPath, newTime, newTime);
      await scanNow();
      expect((await db.file.findUnique({ where: { hash: id } }))?.mtime.getTime()).toBe(newTime.getTime());
      fs.rmSync(thirdPath);
      await scanNow();
      expect((await db.file.findUnique({ where: { hash: id } }))?.mtime.getTime()).toBe(oldTime.getTime());
    } finally {
      config.patch({ libraries: previous });
      await db.file.deleteMany({ where: { hash: { in: [id, sha("brand-new-content-repoint")] } } });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not permanently mark exifChecked when an image cannot be read during EXIF backfill", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-exif-fail-"));
    const badPath = path.join(dir, "corrupt.jpg");
    const content = "not-a-real-jpeg-for-exif-backfill";
    const id = sha(content);
    fs.writeFileSync(badPath, content);
    const previous = config.get().libraries;
    try {
      config.patch({ libraries: [dir] });
      await scanNow();
      const row = await db.file.findUnique({ where: { hash: id }, include: { meta: true } });
      expect(row?.meta?.exifChecked ?? false).toBe(false);
    } finally {
      config.patch({ libraries: previous });
      await db.file.deleteMany({ where: { hash: id } });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("semantic vectorSearch cursor safety", () => {
  it("clamps negative or malformed cursors to skip = 0", async () => {
    const seenSkips: number[] = [];
    await vectorSearch(new Float32Array(4), [], "-2000", 10, null, async (_q, _k, skip) => {
      seenSkips.push(skip);
      return [];
    });
    await vectorSearch(new Float32Array(4), [], "not-a-number", 10, null, async (_q, _k, skip) => {
      seenSkips.push(skip);
      return [];
    });
    expect(seenSkips).toEqual([0, 0]);
  });
});
