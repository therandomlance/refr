import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { db } from "refr/server/db";
import {
  createFolder,
  createFolderIn,
  deleteFolder,
  deleteFolderAt,
  extract,
  list,
  move,
  moveFolder,
  remove,
  renameFolder,
  renameFolderAt,
  save,
  tree,
} from "refr/server/services/palettes";
import type { FolderOnlyNode } from "refr/lib/folder-tree";

describe("palette median cut", () => {
  it("returns N well-formed hex colors", async () => {
    const sharp = (await import("sharp")).default;
    const file = "/tmp/refr-vitest-palette.png";
    // synthetic bitmap: red half, blue half with green stripe
    await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 200, g: 40, b: 40 },
      },
    })
      .composite([
        {
          input: Buffer.from(
            `<svg width="64" height="64"><rect width="32" height="64" fill="#3232c8"/></svg>`,
          ),
        },
      ])
      .png()
      .toFile(file);

    const pal = await db.file.create({
      data: { hash: "pal1", size: 1, mtime: new Date(), mediaType: "image" },
    });
    await db.filePath.create({ data: { path: file, fileId: pal.id, size: 1, mtime: new Date() } });

    const colors = await extract("pal1", 4);
    expect(colors).toHaveLength(4);
    for (const c of colors) expect(c).toMatch(/^#[0-9a-f]{6}$/);
    fs.rmSync(file, { force: true });
  });
});

describe("palette storage", () => {
  it("save dedupes taken names with (N); overwrite edits in place", () => {
    const n1 = save({ name: "vitest-dedupe", colors: ["#112233"] }, "");
    const n2 = save({ name: "vitest-dedupe", colors: ["#445566"] }, "");
    expect(n1).toBe("vitest-dedupe");
    expect(n2).toBe("vitest-dedupe (2)");
    expect(save({ name: "vitest-dedupe", colors: ["#112233"] }, "", true)).toBe("vitest-dedupe");
    const entries = list().items.filter((p) => p.name.startsWith("vitest-dedupe"));
    expect(entries.map((e) => e.name).sort()).toEqual(["vitest-dedupe", "vitest-dedupe (2)"]);
    expect(entries.find((e) => e.name === "vitest-dedupe")?.colors).toEqual(["#112233"]);
    remove("vitest-dedupe", "");
    remove("vitest-dedupe (2)", "");
  });

  it("sourceFileId persists", () => {
    save({ name: "vitest-src", colors: ["#112233"], sourceFileId: "abc123" }, "");
    expect(list().items.find((p) => p.name === "vitest-src")?.sourceFileId).toBe("abc123");
    remove("vitest-src", "");
  });

  it("folders: create lists it, delete moves palettes to unfiled", () => {
    createFolder("vitest-folder");
    expect(list().folders).toContain("vitest-folder");
    save({ name: "vitest-inf", colors: ["#112233"] }, "vitest-folder");
    deleteFolder("vitest-folder");
    expect(list().folders).not.toContain("vitest-folder");
    expect(list().items.find((p) => p.name === "vitest-inf")?.folder).toBe("");
    remove("vitest-inf", "");
  });

  it("moving into the palette's own folder is a no-op, not a rename to (2)", () => {
    createFolder("vitest-same");
    save({ name: "vitest-same-pal", colors: ["#112233"] }, "vitest-same");
    move("vitest-same-pal", "vitest-same", "vitest-same/");
    const names = list().items.filter((p) => p.folder === "vitest-same").map((p) => p.name);
    expect(names).toEqual(["vitest-same-pal"]);
    deleteFolder("vitest-same");
    remove("vitest-same-pal", "");
  });

  it("renameFolder rejects moving a folder into itself and missing sources", () => {
    createFolder("vitest-rf");
    expect(() => renameFolder("vitest-rf", "vitest-rf/child")).toThrow(/into itself/);
    expect(() => renameFolder("vitest-rf-missing", "vitest-rf-x")).toThrow(/not found/);
    expect(list().folders).toContain("vitest-rf");
    deleteFolder("vitest-rf");
  });

  it("deleteFolder rejects root paths and rescues palettes when given a trailing slash", () => {
    save({ name: "vitest-root-safe", colors: ["#112233"] }, "");
    createFolder("vitest-slash");
    save({ name: "vitest-slash-pal", colors: ["#445566"] }, "vitest-slash");
    try {
      expect(() => deleteFolder("/")).toThrow(/root/);
      expect(() => deleteFolder("")).toThrow(/root/);
      expect(list().items.find((p) => p.name === "vitest-root-safe")).toBeDefined();

      deleteFolder("vitest-slash/");
      expect(list().folders).not.toContain("vitest-slash");
      expect(list().items.find((p) => p.name === "vitest-slash-pal")?.folder).toBe("");
    } finally {
      remove("vitest-root-safe", "");
      remove("vitest-slash-pal", "");
    }
  });

  it("folder tree supports custom order, in-place rename, and cross-folder reparenting on disk", () => {
    const shape = (ns: FolderOnlyNode[]): string[] =>
      ns
        .filter((n) => n.name.startsWith("vt-"))
        .map((n) => `${n.name}(${shape(n.children as FolderOnlyNode[]).join(",")})`);
    const cleanup = () => {
      for (const f of ["vt-a", "vt-b", "vt-c", "vt-renamed"]) {
        if (list().folders.includes(f)) deleteFolderAt(f);
      }
      remove("vt-pal", "");
    };
    cleanup();
    try {
      expect(createFolderIn("vt-a", null)).toBe("vt-a");
      expect(createFolderIn("vt-b", null)).toBe("vt-b");
      expect(createFolderIn("vt-c", "vt-a")).toBe("vt-a/vt-c");
      save({ name: "vt-pal", colors: ["#112233"] }, "vt-a/vt-c");

      // reorder vt-b before vt-a at root
      expect(moveFolder("f:vt-b", null, "f:vt-a")).toEqual({ from: "vt-b", to: "vt-b" });
      expect(shape(tree())).toEqual(["vt-b()", "vt-a(vt-c())"]);

      // reparent vt-a/vt-c into vt-b (moves on disk too)
      expect(moveFolder("f:vt-a/vt-c", "vt-b", null)).toEqual({ from: "vt-a/vt-c", to: "vt-b/vt-c" });
      expect(shape(tree())).toEqual(["vt-b(vt-c())", "vt-a()"]);
      expect(list().items.find((p) => p.name === "vt-pal")?.folder).toBe("vt-b/vt-c");

      // self/descendant move is a no-op
      expect(moveFolder("f:vt-b", "vt-b/vt-c", null)).toBeNull();

      // rename subfolder in place
      expect(renameFolderAt("vt-b/vt-c", "vt-renamed")).toBe("vt-b/vt-renamed");
      expect(shape(tree())).toEqual(["vt-b(vt-renamed())", "vt-a()"]);
      expect(list().items.find((p) => p.name === "vt-pal")?.folder).toBe("vt-b/vt-renamed");

      deleteFolderAt("vt-b");
      expect(list().items.find((p) => p.name === "vt-pal")?.folder).toBe("");
    } finally {
      cleanup();
    }
  });
});
