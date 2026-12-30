import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { db } from "refr/server/db";
import { pathComplete, resetFolderIndex, searchFolders } from "refr/server/services/pathComplete";

// a real directory tree (navigation reads the disk) + FilePath rows (fuzzy reads the db)
const root = fs.mkdtempSync(path.join(os.tmpdir(), "refr-pc-"));
const other = fs.mkdtempSync(path.join(os.tmpdir(), "refr-pc-abs-"));
const libs = [{ root, alias: "pcrefs" }, { root: other }];
const dirs = ["characters/liara", "characters/shepard", "environments/sci-fi", "old/archive"];
const files: [string, string][] = [
  ["pc1", "characters/liara/a.png"],
  ["pc2", "characters/liara/b.png"],
  ["pc3", "characters/shepard/c.png"],
  ["pc4", "environments/sci-fi/d.png"],
  ["pc5", "old/archive/e.png"],
];

beforeAll(async () => {
  for (const d of dirs) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.mkdirSync(path.join(other, "scans"), { recursive: true });
  const all: [string, string][] = [...files.map(([id, p]): [string, string] => [id, path.join(root, p)]), ["pc6", path.join(other, "scans/f.png")]];
  for (const [hash, p] of all) {
    const f = await db.file.upsert({ where: { hash }, create: { hash, size: 1, mtime: new Date(), mediaType: "image" }, update: {} });
    await db.filePath.upsert({ where: { path: p }, create: { path: p, fileId: f.id, size: 1, mtime: new Date() }, update: {} });
  }
});
beforeEach(() => resetFolderIndex());
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
});

const names = async (typed: string) => (await pathComplete(typed, libs)).map((r) => r.name);

it("lists aliases / roots for an empty term", async () => {
  expect(await names("")).toEqual(["pcrefs", other]);
});

it("an existing folder lists itself before its subfolders", async () => {
  expect((await names("pcrefs")).slice(0, 4)).toEqual(["pcrefs", "pcrefs/characters", "pcrefs/environments", "pcrefs/old"]);
  expect((await names("pcrefs/characters")).slice(0, 3)).toEqual([
    "pcrefs/characters",
    "pcrefs/characters/liara",
    "pcrefs/characters/shepard",
  ]);
  expect((await names(other)).slice(0, 2)).toEqual([other, path.join(other, "scans")]);
});

it("fuzzy-matches folders anywhere in a library, segment starts first", async () => {
  const rows = await names("lia");
  expect(rows[0]).toBe("pcrefs/characters/liara");
  expect(await names("fi")).toContain("pcrefs/environments/sci-fi");
  // non-aliased library: matched under its folder name, shown as an absolute path
  expect(await names("scan")).toContain(path.join(other, "scans"));
  // mid-word only
  expect(await names("hepa")).toEqual(["pcrefs/characters/shepard"]);
});

it("attaches recursive file counts", async () => {
  const rows = await pathComplete("char", libs);
  expect(rows.find((r) => r.name === "pcrefs/characters")?.count).toBe(3);
  expect(rows.find((r) => r.name === "pcrefs/characters/liara")?.count).toBe(2);
});

it("blocks path traversal outside aliased library roots", async () => {
  expect(await names("pcrefs/..")).toEqual([]);
  expect(await names("pcrefs/../../")).toEqual([]);
  expect(await names("pcrefs/characters/../../..")).toEqual([]);
});

it("searchFolders returns matching nested folders with their ancestor chains and counts", async () => {
  const res = await searchFolders("lia", libs);
  expect(res.truncated).toBe(false);
  const paths = res.nodes.map((n) => n.path);
  expect(paths).toContain(root);
  expect(paths).toContain(path.join(root, "characters"));
  expect(paths).toContain(path.join(root, "characters/liara"));
  expect(paths).not.toContain(path.join(root, "characters/shepard"));
  expect(res.nodes.find((n) => n.path === root)?.name).toBe("pcrefs");
  expect(res.nodes.find((n) => n.path === path.join(root, "characters/liara"))?.count).toBe(2);
});

it("searchFolders supports multi-term queries and includes empty library roots", async () => {
  const emptyLib = fs.mkdtempSync(path.join(os.tmpdir(), "refr-pc-empty-"));
  try {
    const withEmpty = [...libs, { root: emptyLib, alias: "emptylib" }];
    const multi = await searchFolders("char shep", withEmpty);
    expect(multi.nodes.map((n) => n.name)).toContain("shepard");
    expect(multi.nodes.map((n) => n.name)).not.toContain("liara");

    const emptyMatch = await searchFolders("emptylib", withEmpty);
    expect(emptyMatch.nodes).toEqual([
      { path: emptyLib, name: "emptylib", parentPath: null, count: 0, hasChildren: false },
    ]);
  } finally {
    fs.rmSync(emptyLib, { recursive: true, force: true });
  }
});
