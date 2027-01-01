import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { db } from "refr/server/db";
import * as boards from "refr/server/services/boards";
import { paths } from "refr/server/services/dataDir";
import {
  aabb,
  alignItems,
  BOARD_GAP,
  BOARD_ITEM_WIDTH,
  boardSchema,
  cropHandleDrag,
  distributeItems,
  imageAspect,
  matchItemSize,
  packItems,
  resetCropBox,
  snapMove,
  snapResize,
  type BoardTreeNode,
  type Box,
  type LayoutEntry,
} from "refr/lib/boards";

describe("boards service", () => {
  it("setup files", async () => {
    for (const hash of ["bd1", "bd2", "bd3"]) {
      await db.file.create({ data: { hash, size: 1, mtime: new Date(), mediaType: "image", width: 800, height: 600 } });
    }
  });

  it("create → empty board on disk; duplicate names rejected", () => {
    expect(boards.create("Figure studies")).toBe("Figure studies");
    expect(fs.existsSync(path.join(paths.boards, "Figure studies.json"))).toBe(true);
    expect(boards.get("Figure studies")).toEqual({ items: [], arrows: [], hidden: [] });
    expect(() => boards.create("Figure studies")).toThrow(/already exists/);
  });

  it("sanitises names into safe filenames", () => {
    expect(boards.create("a/b:c")).toBe("a_b_c");
    expect(boards.list().map((b) => b.name)).toContain("a_b_c");
    boards.remove("a_b_c");
  });

  it("addFiles appends a row, skips duplicates and unknown ids", async () => {
    expect(await boards.addFiles("Figure studies", ["bd1", "bd2"])).toEqual({ added: 2, skipped: 0 });
    const b = boards.get("Figure studies");
    expect(b.items.map((i) => [i.kind === "image" && i.fileId, i.x, i.y, i.w])).toEqual([
      ["bd1", 0, 0, BOARD_ITEM_WIDTH],
      ["bd2", BOARD_ITEM_WIDTH + BOARD_GAP, 0, BOARD_ITEM_WIDTH],
    ]);
    expect(await boards.addFiles("Figure studies", ["bd2", "bd3", "nope"])).toEqual({ added: 1, skipped: 2 });
    const after = boards.get("Figure studies").items;
    expect(after.map((i) => i.kind === "image" && i.fileId)).toEqual(["bd1", "bd2", "bd3"]);
    // new row continues to the right of existing content
    expect(after[2]!.x).toBe(2 * (BOARD_ITEM_WIDTH + BOARD_GAP));
    expect(boards.list().find((x) => x.name === "Figure studies")?.count).toBe(3);
  });

  it("addPalette appends a palette item to the right of existing content", () => {
    const before = boards.get("Figure studies");
    const maxRight = Math.max(...before.items.map((i) => i.x + i.w));
    const item = boards.addPalette("Figure studies", {
      name: "Warm sunset",
      colors: ["#ff6633", "#ffaa44", "#221133"],
    });
    expect(item).toMatchObject({
      kind: "palette",
      name: "Warm sunset",
      colors: ["#ff6633", "#ffaa44", "#221133"],
      x: maxRight + BOARD_GAP,
      y: 0,
      w: 320,
      h: 112,
      layout: "horizontal",
      showHex: true,
    });
    const after = boards.get("Figure studies");
    expect(after.items.at(-1)).toEqual(item);
    // image count excludes palette items
    expect(boards.list().find((x) => x.name === "Figure studies")?.count).toBe(3);
    // remove the palette so the subsequent save test sees the expected item count
    boards.save("Figure studies", before);
  });

  it("save round-trips the whole document", () => {
    const b = boards.get("Figure studies");
    const img = b.items[1]!;
    if (img.kind !== "image") throw new Error("expected image");
    const edited = {
      items: [
        { ...img, x: -50, rot: 30, flipX: true, study: { gray: true, blur: false, value: 3 as const, grid: "thirds" as const } },
        b.items[0]!,
        { kind: "text" as const, id: "t1", x: 0, y: 500, w: 200, h: 80, text: "**hi**", size: "m" as const, color: "accent" as const, bg: "card" as const, align: "left" as const },
      ],
      arrows: [{ id: "a1", from: { item: "t1" }, to: { x: 10, y: 20 }, color: "fg" as const, width: "m" as const, heads: "end" as const, dashed: false }],
      hidden: ["bd3"],
    };
    boards.save("Figure studies", edited);
    expect(boards.get("Figure studies")).toEqual(edited);
    expect(boards.list().find((x) => x.name === "Figure studies")?.hidden).toBe(1);
    boards.resetHidden("Figure studies");
    expect(boards.get("Figure studies")).toEqual({ ...edited, hidden: [] });
    expect(() => boards.save("no such board", edited)).toThrow(/not found/);
  });

  it("rename and delete", () => {
    boards.create("Other");
    expect(() => boards.rename("Figure studies", "Other")).toThrow(/already exists/);
    expect(boards.rename("Figure studies", "Gestures")).toBe("Gestures");
    expect(() => boards.get("Figure studies")).toThrow(/not found/);
    expect(boards.get("Gestures").items).toHaveLength(3);
    expect(boards.list().find((x) => x.name === "Gestures")?.count).toBe(2); // images only
    boards.remove("Gestures");
    boards.remove("Other");
    expect(boards.list().map((b) => b.name)).not.toContain("Gestures");
  });
});

describe("board schema migration", () => {
  it("reads pre-text boards: items default to images, view is dropped", async () => {
    const { boardSchema } = await import("refr/lib/boards");
    const old = { items: [{ id: "i", fileId: "f", x: 1, y: 2, w: 300, rot: 0, flipX: false }], view: { x: 0, y: 0, zoom: 1 } };
    expect(boardSchema.parse(old)).toEqual({
      items: [{ kind: "image", id: "i", fileId: "f", x: 1, y: 2, w: 300, rot: 0, flipX: false }],
      arrows: [],
      hidden: [],
    });
  });
});

describe("boards sidebar tree", () => {
  const mine = ["TreeA", "TreeB", "TreeC"];
  // other suites' boards share the dir — look only at ours
  const shape = (nodes: BoardTreeNode[]): string[] =>
    nodes.flatMap((n) =>
      n.t === "folder"
        ? [`[${n.name}:${shape(n.children).join(",")}]`]
        : mine.includes(n.name) || n.name === "TreeZ" ? [n.name] : [],
    );

  it("lists new boards, then keeps folders/order across rename and delete", () => {
    for (const n of mine) boards.create(n);
    expect(shape(boards.tree())).toEqual(expect.arrayContaining(mine));

    boards.createFolder("Refs", null);
    boards.move("s:TreeB", "Refs", null);
    boards.move("s:TreeC", "Refs", "s:TreeB");
    expect(shape(boards.tree())).toContain("[Refs:TreeC,TreeB]");

    boards.rename("TreeC", "TreeZ");
    expect(shape(boards.tree())).toContain("[Refs:TreeZ,TreeB]");

    boards.remove("TreeZ");
    expect(shape(boards.tree())).toContain("[Refs:TreeB]");

    boards.deleteFolder("Refs");
    const flat = shape(boards.tree());
    expect(flat).toContain("TreeB");
    expect(flat.some((s) => s.startsWith("[Refs"))).toBe(false);
    boards.remove("TreeA");
    boards.remove("TreeB");
  });
});

describe("board crop, snapping, palette items, and layout math", () => {
  it("parses image crop and palette items cleanly", () => {
    const doc = boardSchema.parse({
      items: [
        { kind: "image", id: "i1", fileId: "f1", x: 10, y: 20, w: 400, rot: 0, flipX: false, crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.6 } },
        { kind: "palette", id: "p1", x: 0, y: 0, w: 360, h: 110, name: "Warm", colors: ["#112233", "#aabbcc"] },
      ],
    });
    expect(doc.items[0]).toMatchObject({ kind: "image", crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.6 } });
    expect(doc.items[1]).toMatchObject({ kind: "palette", name: "Warm", layout: "horizontal", showHex: true });
    expect(() =>
      boardSchema.parse({
        items: [{ kind: "image", id: "bad", fileId: "f1", x: 0, y: 0, w: 100, crop: { x: 0.8, y: 0, w: 0.5, h: 1 } }],
      }),
    ).toThrow();
  });

  it("cropHandleDrag keeps the underlying image stationary and resetCropBox restores it", () => {
    const natAspect = 0.5; // 200x100 natural image
    const startBox: Box = { x: 100, y: 50, w: 200, h: 100, rot: 0 };
    // Drag left edge ("w") right by 50px (25% of 200px width)
    const cropped = cropHandleDrag(startBox, natAspect, false, undefined, "w", { x: 150, y: 100 });
    expect(cropped.x).toBeCloseTo(150);
    expect(cropped.y).toBeCloseTo(50);
    expect(cropped.w).toBeCloseTo(150);
    expect(cropped.crop).toEqual({ x: 0.25, y: 0, w: 0.75, h: 1 });
    expect(imageAspect(natAspect, cropped.crop)).toBeCloseTo(100 / 150);

    // Resetting crop expands back to the exact original box
    const croppedBox: Box = { x: cropped.x, y: cropped.y, w: cropped.w, h: cropped.w * imageAspect(natAspect, cropped.crop), rot: 0 };
    const restored = resetCropBox(croppedBox, natAspect, false, cropped.crop);
    expect(restored.x).toBeCloseTo(100);
    expect(restored.y).toBeCloseTo(50);
    expect(restored.w).toBeCloseTo(200);
    expect(restored.crop).toBeUndefined();

    // FlipX: dragging the visual left edge ("w") crops the image's right side (x stays 0, w shrinks)
    const flipped = cropHandleDrag(startBox, natAspect, true, undefined, "w", { x: 150, y: 100 });
    expect(flipped.x).toBeCloseTo(150);
    expect(flipped.w).toBeCloseTo(150);
    expect(flipped.crop?.x).toBeCloseTo(0);
    expect(flipped.crop?.w).toBeCloseTo(0.75);
  });

  it("snapMove aligns edges and centers within threshold and emits guides", () => {
    const other = aabb({ x: 100, y: 200, w: 300, h: 150, rot: 0 });
    // Moving box left edge at 105 (5px away from other.x0=100) and top at 196 (4px away from other.y0=200)
    const moving = aabb({ x: 105, y: 196, w: 200, h: 100, rot: 0 });
    const res = snapMove(moving, [other], 8);
    expect(res.dx).toBeCloseTo(-5);
    expect(res.dy).toBeCloseTo(4);
    expect(res.guides.filter((g) => g.kind === "line")).toHaveLength(2);
    // Beyond threshold -> no snap
    expect(snapMove(aabb({ x: 520, y: 500, w: 200, h: 100, rot: 0 }), [other], 8)).toEqual({ dx: 0, dy: 0, guides: [] });
  });

  it("snapResize snaps aspect-locked images to matching height and edge alignment", () => {
    const other = aabb({ x: 0, y: 0, w: 400, h: 300, rot: 0 });
    const startBox: Box = { x: 440, y: 0, w: 200, h: 200, rot: 0 };
    // Dragging SE corner to height ~296 (4px away from other's height 300)
    const res = snapResize(startBox, "se", { x: 440, y: 0, w: 296, h: 296 }, 1, [other], 8);
    expect(res.box.w).toBeCloseTo(300);
    expect(res.box.h).toBeCloseTo(300);
    expect(res.guides.some((g) => g.kind === "size" && g.axis === "h")).toBe(true);
    expect(res.guides.some((g) => g.kind === "line" && g.axis === "y" && Math.abs(g.pos - 300) < 0.5)).toBe(true);
  });

  it("alignItems, distributeItems, matchItemSize, and packItems compute expected transforms", () => {
    const entries: LayoutEntry[] = [
      { id: "a", box: { x: 0, y: 10, w: 200, h: 100, rot: 0 }, aspect: 0.5 },
      { id: "b", box: { x: 350, y: 80, w: 400, h: 400, rot: 0 }, aspect: 1 },
      { id: "c", box: { x: 1000, y: 40, w: 200, h: 200, rot: 0 }, aspect: 1 },
    ];

    const left = alignItems(entries, "left");
    expect(left.get("b")?.x).toBe(0);
    expect(left.get("c")?.x).toBe(0);

    const dist = distributeItems(entries, "x");
    // Total span 0..1200 = 1200; widths sum 800; gap = 200 -> b starts at 200 + 200 = 400
    expect(dist.get("a")?.x).toBeCloseTo(0);
    expect(dist.get("b")?.x).toBeCloseTo(400);
    expect(dist.get("c")?.x).toBeCloseTo(1000);

    const matchedW = matchItemSize(entries, "width");
    // Average width = (200 + 400 + 200) / 3 = 266.67; image "a" preserves 0.5 aspect
    expect(matchedW.get("a")?.w).toBeCloseTo(800 / 3);
    expect(matchedW.get("a")?.h).toBeCloseTo(400 / 3);

    const packed = packItems(entries, 20);
    expect(packed.size).toBe(3);
    const rects = [...packed.values()];
    expect(Math.min(...rects.map((r) => r.x))).toBeCloseTo(0);
    expect(Math.min(...rects.map((r) => r.y))).toBeCloseTo(10);
    // No two packed items overlap
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const p = rects[i]!;
        const q = rects[j]!;
        const overlap = p.x < q.x + q.w - 0.1 && p.x + p.w > q.x + 0.1 && p.y < q.y + q.h - 0.1 && p.y + p.h > q.y + 0.1;
        expect(overlap).toBe(false);
      }
    }
  });
});
