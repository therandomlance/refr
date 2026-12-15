/** Moodboard document shape + pure geometry — shared by the boards service and the canvas. */
import { z } from "zod";
import type { TreeNode } from "./folder-tree";

/** Sidebar entry for a board (folders/order are stored apart from the board files). */
export type BoardLeaf = { t: "board"; name: string };
export type BoardTreeNode = TreeNode<BoardLeaf>;

/** Colour names map to theme tokens in CSS (never raw colours in the document). */
export const BOARD_COLORS = ["fg", "muted", "accent", "danger"] as const;
export type BoardColor = (typeof BOARD_COLORS)[number];

const id = z.string().min(1);

/** Normalized [0..1] crop rect in the unflipped natural image space. */
export const cropSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    w: z.number().gt(0).max(1),
    h: z.number().gt(0).max(1),
  })
  .refine((c) => c.x + c.w <= 1.0001 && c.y + c.h <= 1.0001, "crop exceeds image bounds");
export type ImageCrop = z.infer<typeof cropSchema>;

/** Per-image study view (flip lives on the item as `flipX`). */
export const boardStudySchema = z.object({
  gray: z.boolean().default(false),
  blur: z.boolean().default(false),
  value: z.union([z.literal(0), z.literal(2), z.literal(3), z.literal(5)]).default(0),
  grid: z.enum(["off", "thirds", "4x4"]).default("off"),
});
export type BoardStudy = z.infer<typeof boardStudySchema>;
export const NO_STUDY: BoardStudy = { gray: false, blur: false, value: 0, grid: "off" };

export const imageItemSchema = z.object({
  // pre-text boards have no `kind`; they're all images
  kind: z.literal("image").default("image"),
  id,
  fileId: id,
  /** world coords of the top-left corner (unrotated box); width in world px.
   *  Height follows the file's (cropped) aspect ratio, so it isn't stored. */
  x: z.number(),
  y: z.number(),
  w: z.number().positive(),
  /** rotation, degrees clockwise, about the centre */
  rot: z.number().default(0),
  flipX: z.boolean().default(false),
  study: boardStudySchema.optional(),
  crop: cropSchema.optional(),
});

export const textItemSchema = z.object({
  kind: z.literal("text"),
  id,
  x: z.number(),
  y: z.number(),
  w: z.number().positive(),
  h: z.number().positive(),
  /** basic markdown (see src/lib/markdown.ts) */
  text: z.string().max(20_000).default(""),
  size: z.enum(["s", "m", "l", "xl"]).default("m"),
  color: z.enum(BOARD_COLORS).default("fg"),
  bg: z.enum(["none", "card", "accent"]).default("card"),
  align: z.enum(["left", "center", "right"]).default("left"),
});

export const paletteItemSchema = z.object({
  kind: z.literal("palette"),
  id,
  x: z.number(),
  y: z.number(),
  w: z.number().positive(),
  h: z.number().positive(),
  name: z.string().max(200).default(""),
  colors: z.array(z.string().regex(/^#[0-9a-f]{6}$/i)).min(1).max(10),
  layout: z.enum(["horizontal", "vertical"]).default("horizontal"),
  showHex: z.boolean().default(true),
});

// text & palette first: an item without `kind` fails their literals and defaults to image
export const boardItemSchema = z.union([textItemSchema, paletteItemSchema, imageItemSchema]);

/** An arrow end is either a free world point or attached to an item (follows it). */
export const arrowEndSchema = z.union([z.object({ item: id }), z.object({ x: z.number(), y: z.number() })]);

export const arrowSchema = z.object({
  id,
  from: arrowEndSchema,
  to: arrowEndSchema,
  color: z.enum(BOARD_COLORS).default("fg"),
  width: z.enum(["s", "m", "l"]).default("m"),
  heads: z.enum(["end", "both", "none"]).default("end"),
  dashed: z.boolean().default(false),
});

export const boardSchema = z.object({
  /** array order is z-order (last = front) */
  items: z.array(boardItemSchema).default([]),
  /** drawn above all items */
  arrows: z.array(arrowSchema).default([]),
  /** file ids hidden from this board's suggestions pane */
  hidden: z.array(z.string()).default([]),
});

export type ImageItem = z.infer<typeof imageItemSchema>;
export type TextItem = z.infer<typeof textItemSchema>;
export type PaletteItem = z.infer<typeof paletteItemSchema>;
export type BoardItem = z.infer<typeof boardItemSchema>;
export type ArrowEnd = z.infer<typeof arrowEndSchema>;
export type Arrow = z.infer<typeof arrowSchema>;
export type Board = z.infer<typeof boardSchema>;

export const BOARD_ITEM_WIDTH = 600;
export const BOARD_GAP = 40;
export const BOARD_ZOOM = { min: 0.05, max: 8, snapAtMin: false } as const;
export const MIN_ITEM_PX = 40;
export const MIN_CROP_FRAC = 0.05;
export const SNAP_SCREEN_PX = 8;

// ---------------------------------------------------------------- geometry

export type Pt = { x: number; y: number };
/** An item's unrotated box plus rotation (degrees) about its centre. */
export type Box = { x: number; y: number; w: number; h: number; rot: number };
export type Aabb = { x0: number; x1: number; y0: number; y1: number };
export type Corner = "nw" | "ne" | "sw" | "se";
export type CropHandle = Corner | "n" | "s" | "e" | "w";

const CORNER_SIGN: Record<Corner, [number, number]> = { nw: [-1, -1], ne: [1, -1], sw: [-1, 1], se: [1, 1] };

const rotate = (v: Pt, deg: number): Pt => {
  const t = (deg * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
};

export const boxCenter = (b: Box): Pt => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** Axis-aligned bounds of a (possibly rotated) box. */
export function aabb(b: Box): Aabb {
  if (!b.rot) return { x0: b.x, x1: b.x + b.w, y0: b.y, y1: b.y + b.h };
  const c = boxCenter(b);
  const t = (b.rot * Math.PI) / 180;
  const hw = (Math.abs(Math.cos(t)) * b.w + Math.abs(Math.sin(t)) * b.h) / 2;
  const hh = (Math.abs(Math.sin(t)) * b.w + Math.abs(Math.cos(t)) * b.h) / 2;
  return { x0: c.x - hw, x1: c.x + hw, y0: c.y - hh, y1: c.y + hh };
}

/** Combined AABB of one or more AABBs. */
export function unionAabb(boxes: Aabb[]): Aabb {
  return {
    x0: Math.min(...boxes.map((b) => b.x0)),
    x1: Math.max(...boxes.map((b) => b.x1)),
    y0: Math.min(...boxes.map((b) => b.y0)),
    y1: Math.max(...boxes.map((b) => b.y1)),
  };
}

/** Effective height/width ratio of an image tile after optional crop. */
export function imageAspect(naturalAspect: number, crop?: ImageCrop): number {
  return crop ? naturalAspect * (crop.h / crop.w) : naturalAspect;
}

export function isFullCrop(crop?: ImageCrop): boolean {
  return !crop || (crop.x <= 1e-4 && crop.y <= 1e-4 && crop.w >= 1 - 1e-4 && crop.h >= 1 - 1e-4);
}

/**
 * Drag `corner` of a (possibly rotated) box to world point `p`, keeping the
 * opposite corner fixed. `aspect` (h/w) locks the ratio (images); otherwise
 * width and height follow the pointer independently (text/palette boxes).
 */
export function cornerResize(b: Box, corner: Corner, p: Pt, aspect?: number, min = MIN_ITEM_PX): Omit<Box, "rot"> {
  const [sx, sy] = CORNER_SIGN[corner];
  const c = boxCenter(b);
  const oppOff = rotate({ x: (-sx * b.w) / 2, y: (-sy * b.h) / 2 }, b.rot);
  const opp = { x: c.x + oppOff.x, y: c.y + oppOff.y };
  const d = rotate({ x: p.x - opp.x, y: p.y - opp.y }, -b.rot); // pointer in the box's frame
  let w: number;
  let h: number;
  if (aspect) {
    // least-squares fit of the pointer onto the locked diagonal
    w = Math.max(min, (sx * d.x + sy * d.y * aspect) / (1 + aspect * aspect));
    h = w * aspect;
  } else {
    w = Math.max(min, sx * d.x);
    h = Math.max(min, sy * d.y);
  }
  const off = rotate({ x: (sx * w) / 2, y: (sy * h) / 2 }, b.rot);
  const nc = { x: opp.x + off.x, y: opp.y + off.y };
  return { x: nc.x - w / 2, y: nc.y - h / 2, w, h };
}

/** Resize a (possibly rotated) box to a specific `(w, h)` keeping the opposite corner of `corner` fixed. */
function resizeFromOpposite(b: Box, corner: Corner, w: number, h: number): Omit<Box, "rot"> {
  const [sx, sy] = CORNER_SIGN[corner];
  const c = boxCenter(b);
  const oppOff = rotate({ x: (-sx * b.w) / 2, y: (-sy * b.h) / 2 }, b.rot);
  const opp = { x: c.x + oppOff.x, y: c.y + oppOff.y };
  const off = rotate({ x: (sx * w) / 2, y: (sy * h) / 2 }, b.rot);
  const nc = { x: opp.x + off.x, y: opp.y + off.y };
  return { x: nc.x - w / 2, y: nc.y - h / 2, w, h };
}

/**
 * Recompute `{ x, y, w, crop }` when changing an image item's crop while keeping
 * the underlying full image stationary in world space (including rotation & flipX).
 */
export function cropBoxChange(
  itemBox: Box,
  naturalAspect: number,
  flipX: boolean,
  oldCrop: ImageCrop | undefined,
  newCrop: ImageCrop,
): { x: number; y: number; w: number; crop?: ImageCrop } {
  const c0: ImageCrop = oldCrop ?? { x: 0, y: 0, w: 1, h: 1 };
  const fullW = itemBox.w / c0.w;
  const fullH = fullW * naturalAspect;
  const flipSign = flipX ? -1 : 1;
  const dlx = flipSign * (newCrop.x + newCrop.w / 2 - (c0.x + c0.w / 2)) * fullW;
  const dly = (newCrop.y + newCrop.h / 2 - (c0.y + c0.h / 2)) * fullH;
  const oldCenter = boxCenter(itemBox);
  const shift = rotate({ x: dlx, y: dly }, itemBox.rot);
  const newCenter = { x: oldCenter.x + shift.x, y: oldCenter.y + shift.y };
  const newW = newCrop.w * fullW;
  const newH = newCrop.h * fullH;
  const cleanCrop = isFullCrop(newCrop) ? undefined : newCrop;
  return { x: newCenter.x - newW / 2, y: newCenter.y - newH / 2, w: newW, crop: cleanCrop };
}

/**
 * Drag one edge or corner handle of an image crop frame to world point `p`,
 * keeping the underlying full image stationary. Clamps to [0, 1] and `MIN_CROP_FRAC`.
 */
export function cropHandleDrag(
  startBox: Box,
  naturalAspect: number,
  flipX: boolean,
  startCrop: ImageCrop | undefined,
  handle: CropHandle,
  worldPt: Pt,
): { x: number; y: number; w: number; crop?: ImageCrop } {
  const c0: ImageCrop = startCrop ?? { x: 0, y: 0, w: 1, h: 1 };
  const fullW = startBox.w / c0.w;
  const fullH = fullW * naturalAspect;
  const center = boxCenter(startBox);
  const local = rotate({ x: worldPt.x - center.x, y: worldPt.y - center.y }, -startBox.rot);

  // Visual crop bounds in [0..1] (x flipped when flipX is true)
  const vx0 = flipX ? 1 - (c0.x + c0.w) : c0.x;
  const vx1 = vx0 + c0.w;
  const vy0 = c0.y;
  const vy1 = c0.y + c0.h;

  const px = vx0 + (local.x + startBox.w / 2) / fullW;
  const py = vy0 + (local.y + startBox.h / 2) / fullH;

  let nx0 = vx0;
  let nx1 = vx1;
  let ny0 = vy0;
  let ny1 = vy1;

  if (handle.includes("w")) nx0 = Math.max(0, Math.min(vx1 - MIN_CROP_FRAC, px));
  if (handle.includes("e")) nx1 = Math.min(1, Math.max(vx0 + MIN_CROP_FRAC, px));
  if (handle.includes("n")) ny0 = Math.max(0, Math.min(vy1 - MIN_CROP_FRAC, py));
  if (handle.includes("s")) ny1 = Math.min(1, Math.max(vy0 + MIN_CROP_FRAC, py));

  const newCrop: ImageCrop = {
    x: flipX ? 1 - nx1 : nx0,
    y: ny0,
    w: nx1 - nx0,
    h: ny1 - ny0,
  };
  return cropBoxChange(startBox, naturalAspect, flipX, startCrop, newCrop);
}

/** Expand a cropped image back to its full uncropped bounds, stationary in world space. */
export function resetCropBox(
  itemBox: Box,
  naturalAspect: number,
  flipX: boolean,
  crop: ImageCrop | undefined,
): { x: number; y: number; w: number; crop?: ImageCrop } {
  if (!crop) return { x: itemBox.x, y: itemBox.y, w: itemBox.w, crop: undefined };
  return cropBoxChange(itemBox, naturalAspect, flipX, crop, { x: 0, y: 0, w: 1, h: 1 });
}

// ---------------------------------------------------------------- snapping

export type SnapGuide =
  | { kind: "line"; axis: "x" | "y"; pos: number; from: number; to: number }
  | { kind: "size"; axis: "w" | "h"; value: number; boxes: Aabb[] };

const xAnchors = (b: Aabb) => [b.x0, (b.x0 + b.x1) / 2, b.x1] as const;
const yAnchors = (b: Aabb) => [b.y0, (b.y0 + b.y1) / 2, b.y1] as const;
const EPS = 0.25;

/**
 * Snap a dragged selection (represented by its tentative AABB `moving`) against
 * other items' edges and centers. Returns the additional `(dx, dy)` delta and
 * visual alignment guide lines.
 */
export function snapMove(moving: Aabb, others: Aabb[], threshold: number): { dx: number; dy: number; guides: SnapGuide[] } {
  if (others.length === 0 || threshold <= 0) return { dx: 0, dy: 0, guides: [] };

  let bestDx: number | null = null;
  let bestAbsX = threshold + 1e-6;
  for (const m of xAnchors(moving)) {
    for (const o of others) {
      for (const t of xAnchors(o)) {
        const d = t - m;
        if (Math.abs(d) < bestAbsX) {
          bestAbsX = Math.abs(d);
          bestDx = d;
        }
      }
    }
  }

  let bestDy: number | null = null;
  let bestAbsY = threshold + 1e-6;
  for (const m of yAnchors(moving)) {
    for (const o of others) {
      for (const t of yAnchors(o)) {
        const d = t - m;
        if (Math.abs(d) < bestAbsY) {
          bestAbsY = Math.abs(d);
          bestDy = d;
        }
      }
    }
  }

  const dx = bestDx ?? 0;
  const dy = bestDy ?? 0;
  const snapped: Aabb = { x0: moving.x0 + dx, x1: moving.x1 + dx, y0: moving.y0 + dy, y1: moving.y1 + dy };
  const guides: SnapGuide[] = [];

  if (bestDx !== null) {
    const seen = new Set<number>();
    for (const m of xAnchors(snapped)) {
      let from = snapped.y0;
      let to = snapped.y1;
      let hit = false;
      for (const o of others) {
        if (xAnchors(o).some((t) => Math.abs(t - m) <= EPS)) {
          hit = true;
          from = Math.min(from, o.y0);
          to = Math.max(to, o.y1);
        }
      }
      const key = Math.round(m * 10);
      if (hit && !seen.has(key)) {
        seen.add(key);
        guides.push({ kind: "line", axis: "x", pos: m, from, to });
      }
    }
  }

  if (bestDy !== null) {
    const seen = new Set<number>();
    for (const m of yAnchors(snapped)) {
      let from = snapped.x0;
      let to = snapped.x1;
      let hit = false;
      for (const o of others) {
        if (yAnchors(o).some((t) => Math.abs(t - m) <= EPS)) {
          hit = true;
          from = Math.min(from, o.x0);
          to = Math.max(to, o.x1);
        }
      }
      const key = Math.round(m * 10);
      if (hit && !seen.has(key)) {
        seen.add(key);
        guides.push({ kind: "line", axis: "y", pos: m, from, to });
      }
    }
  }

  return { dx, dy, guides };
}

/**
 * Snap a corner resize to other items' edges/centers (alignment) AND other items'
 * widths/heights (size matching). Preserves aspect ratio when `aspect` is set.
 */
export function snapResize(
  startBox: Box,
  corner: Corner,
  raw: Omit<Box, "rot">,
  aspect: number | undefined,
  others: Aabb[],
  threshold: number,
  min = MIN_ITEM_PX,
): { box: Omit<Box, "rot">; guides: SnapGuide[] } {
  if (others.length === 0 || threshold <= 0) return { box: raw, guides: [] };
  const [sx, sy] = CORNER_SIGN[corner];
  const unrotated = Math.abs(startBox.rot) < 1e-3;
  const oppX = sx > 0 ? startBox.x : startBox.x + startBox.w;
  const oppY = sy > 0 ? startBox.y : startBox.y + startBox.h;

  let finalW = raw.w;
  let finalH = raw.h;
  let snapped = false;

  if (aspect) {
    // Aspect-locked: evaluate all 4 candidate families in world-px distance and pick closest
    let bestErr = threshold + 1e-6;
    let bestW = raw.w;
    const consider = (w: number, err: number) => {
      if (w >= min && err < bestErr) {
        bestErr = err;
        bestW = w;
        snapped = true;
      }
    };

    const rawEdgeX = sx > 0 ? raw.x + raw.w : raw.x;
    const rawEdgeY = sy > 0 ? raw.y + raw.h : raw.y;

    for (const o of others) {
      const ow = o.x1 - o.x0;
      const oh = o.y1 - o.y0;
      // Width match
      consider(ow, Math.abs(raw.w - ow));
      // Height match
      consider(oh / aspect, Math.abs(raw.h - oh));
      if (unrotated) {
        for (const tx of xAnchors(o)) {
          const w = sx * (tx - oppX);
          if (w >= min) consider(w, Math.abs(rawEdgeX - tx));
        }
        for (const ty of yAnchors(o)) {
          const h = sy * (ty - oppY);
          if (h >= min * aspect) consider(h / aspect, Math.abs(rawEdgeY - ty));
        }
      }
    }
    if (snapped) {
      finalW = bestW;
      finalH = bestW * aspect;
    }
  } else {
    // Free-aspect: snap X (edge or width) and Y (edge or height) independently
    let bestErrX = threshold + 1e-6;
    let bestW = raw.w;
    const rawEdgeX = sx > 0 ? raw.x + raw.w : raw.x;
    for (const o of others) {
      const ow = o.x1 - o.x0;
      if (ow >= min && Math.abs(raw.w - ow) < bestErrX) {
        bestErrX = Math.abs(raw.w - ow);
        bestW = ow;
        snapped = true;
      }
      if (unrotated) {
        for (const tx of xAnchors(o)) {
          const w = sx * (tx - oppX);
          if (w >= min && Math.abs(rawEdgeX - tx) < bestErrX) {
            bestErrX = Math.abs(rawEdgeX - tx);
            bestW = w;
            snapped = true;
          }
        }
      }
    }

    let bestErrY = threshold + 1e-6;
    let bestH = raw.h;
    const rawEdgeY = sy > 0 ? raw.y + raw.h : raw.y;
    for (const o of others) {
      const oh = o.y1 - o.y0;
      if (oh >= min && Math.abs(raw.h - oh) < bestErrY) {
        bestErrY = Math.abs(raw.h - oh);
        bestH = oh;
        snapped = true;
      }
      if (unrotated) {
        for (const ty of yAnchors(o)) {
          const h = sy * (ty - oppY);
          if (h >= min && Math.abs(rawEdgeY - ty) < bestErrY) {
            bestErrY = Math.abs(rawEdgeY - ty);
            bestH = h;
            snapped = true;
          }
        }
      }
    }

    if (snapped) {
      finalW = bestW;
      finalH = bestH;
    }
  }

  if (!snapped) return { box: raw, guides: [] };
  const box = resizeFromOpposite(startBox, corner, finalW, finalH);
  const curAabb: Aabb = { x0: box.x, x1: box.x + box.w, y0: box.y, y1: box.y + box.h };
  const guides: SnapGuide[] = [];

  // Collect matching edge alignment guides (for unrotated boxes)
  if (unrotated) {
    const edgeX = sx > 0 ? curAabb.x1 : curAabb.x0;
    let fromY = curAabb.y0;
    let toY = curAabb.y1;
    let hitX = false;
    for (const o of others) {
      if (xAnchors(o).some((t) => Math.abs(t - edgeX) <= EPS)) {
        hitX = true;
        fromY = Math.min(fromY, o.y0);
        toY = Math.max(toY, o.y1);
      }
    }
    if (hitX) guides.push({ kind: "line", axis: "x", pos: edgeX, from: fromY, to: toY });

    const edgeY = sy > 0 ? curAabb.y1 : curAabb.y0;
    let fromX = curAabb.x0;
    let toX = curAabb.x1;
    let hitY = false;
    for (const o of others) {
      if (yAnchors(o).some((t) => Math.abs(t - edgeY) <= EPS)) {
        hitY = true;
        fromX = Math.min(fromX, o.x0);
        toX = Math.max(toX, o.x1);
      }
    }
    if (hitY) guides.push({ kind: "line", axis: "y", pos: edgeY, from: fromX, to: toX });
  }

  // Collect size-match guides
  const wMatches = others.filter((o) => Math.abs(o.x1 - o.x0 - finalW) <= EPS);
  if (wMatches.length) guides.push({ kind: "size", axis: "w", value: finalW, boxes: [curAabb, ...wMatches] });
  const hMatches = others.filter((o) => Math.abs(o.y1 - o.y0 - finalH) <= EPS);
  if (hMatches.length) guides.push({ kind: "size", axis: "h", value: finalH, boxes: [curAabb, ...hMatches] });

  return { box, guides };
}

// ---------------------------------------------------------------- layout operations

export type LayoutEntry = { id: string; box: Box; aspect?: number };
export type AlignMode = "left" | "centerX" | "right" | "top" | "centerY" | "bottom";

/** Align ≥2 items to their collective bounding box edge or center. */
export function alignItems(entries: LayoutEntry[], mode: AlignMode): Map<string, Pt> {
  const out = new Map<string, Pt>();
  if (entries.length < 2) return out;
  const bbs = entries.map((e) => ({ e, bb: aabb(e.box) }));
  const total = unionAabb(bbs.map((x) => x.bb));
  const cx = (total.x0 + total.x1) / 2;
  const cy = (total.y0 + total.y1) / 2;

  for (const { e, bb } of bbs) {
    let dx = 0;
    let dy = 0;
    if (mode === "left") dx = total.x0 - bb.x0;
    else if (mode === "right") dx = total.x1 - bb.x1;
    else if (mode === "centerX") dx = cx - (bb.x0 + bb.x1) / 2;
    else if (mode === "top") dy = total.y0 - bb.y0;
    else if (mode === "bottom") dy = total.y1 - bb.y1;
    else if (mode === "centerY") dy = cy - (bb.y0 + bb.y1) / 2;
    out.set(e.id, { x: e.box.x + dx, y: e.box.y + dy });
  }
  return out;
}

/** Evenly distribute gaps between ≥3 items along X or Y, keeping outermost two fixed. */
export function distributeItems(entries: LayoutEntry[], axis: "x" | "y"): Map<string, Pt> {
  const out = new Map<string, Pt>();
  if (entries.length < 3) return out;
  const bbs = entries.map((e) => ({ e, bb: aabb(e.box) }));
  bbs.sort((a, b) =>
    axis === "x"
      ? (a.bb.x0 + a.bb.x1) / 2 - (b.bb.x0 + b.bb.x1) / 2
      : (a.bb.y0 + a.bb.y1) / 2 - (b.bb.y0 + b.bb.y1) / 2,
  );

  const first = bbs[0]!;
  const last = bbs[bbs.length - 1]!;
  const span = axis === "x" ? last.bb.x1 - first.bb.x0 : last.bb.y1 - first.bb.y0;
  const totalItemSize = bbs.reduce((s, x) => s + (axis === "x" ? x.bb.x1 - x.bb.x0 : x.bb.y1 - x.bb.y0), 0);
  const gap = (span - totalItemSize) / (bbs.length - 1);

  let cursor = axis === "x" ? first.bb.x0 : first.bb.y0;
  for (const { e, bb } of bbs) {
    const size = axis === "x" ? bb.x1 - bb.x0 : bb.y1 - bb.y0;
    if (axis === "x") out.set(e.id, { x: e.box.x + (cursor - bb.x0), y: e.box.y });
    else out.set(e.id, { x: e.box.x, y: e.box.y + (cursor - bb.y0) });
    cursor += size + gap;
  }
  return out;
}

/** Normalize width or height of ≥2 items to their average, keeping each item's center anchored. */
export function matchItemSize(entries: LayoutEntry[], dim: "width" | "height"): Map<string, { x: number; y: number; w: number; h: number }> {
  const out = new Map<string, { x: number; y: number; w: number; h: number }>();
  if (entries.length < 2) return out;
  const target = entries.reduce((s, e) => s + (dim === "width" ? e.box.w : e.box.h), 0) / entries.length;

  for (const e of entries) {
    const c = boxCenter(e.box);
    let w = e.box.w;
    let h = e.box.h;
    if (dim === "width") {
      w = Math.max(MIN_ITEM_PX, target);
      h = e.aspect ? w * e.aspect : e.box.h;
    } else {
      h = Math.max(MIN_ITEM_PX, target);
      w = e.aspect ? Math.max(MIN_ITEM_PX, h / e.aspect) : e.box.w;
      if (e.aspect) h = w * e.aspect;
    }
    out.set(e.id, { x: c.x - w / 2, y: c.y - h / 2, w, h });
  }
  return out;
}

/**
 * PureRef-style justified-row auto-pack. Packs items neatly in place starting at
 * the selection's current top-left corner, normalizing image heights per row
 * while targeting a balanced ~16:11 overall footprint.
 */
export function packItems(entries: LayoutEntry[], gap = BOARD_GAP): Map<string, { x: number; y: number; w: number; h: number }> {
  const out = new Map<string, { x: number; y: number; w: number; h: number }>();
  if (entries.length === 0) return out;
  if (entries.length === 1) {
    const e = entries[0]!;
    out.set(e.id, { x: e.box.x, y: e.box.y, w: e.box.w, h: e.box.h });
    return out;
  }

  const origin = unionAabb(entries.map((e) => aabb(e.box)));
  const heights = entries.map((e) => e.box.h).sort((a, b) => a - b);
  const baseH = Math.max(120, heights[Math.floor(heights.length / 2)]!);

  // Preserve approximate visual reading order (band by half-row, then left-to-right)
  const ordered = [...entries].sort((a, b) => {
    const ra = Math.round(a.box.y / (baseH * 0.6));
    const rb = Math.round(b.box.y / (baseH * 0.6));
    return ra !== rb ? ra - rb : a.box.x - b.box.x;
  });

  // Normalize aspect-locked items (images) to baseH; keep text/palettes at their natural size
  const sized = ordered.map((e) => {
    if (e.aspect) {
      const w = Math.max(MIN_ITEM_PX, baseH / e.aspect);
      return { e, w, h: w * e.aspect, scalable: true };
    }
    return { e, w: e.box.w, h: e.box.h, scalable: false };
  });

  const totalArea = sized.reduce((s, it) => s + (it.w + gap) * (it.h + gap), 0);
  const maxW = Math.max(...sized.map((it) => it.w));
  const targetRowW = Math.max(maxW, Math.sqrt(totalArea * 1.45));

  // Partition into rows
  const rows: (typeof sized)[] = [];
  let cur: typeof sized = [];
  let curW = 0;
  for (const it of sized) {
    const nextW = cur.length ? curW + gap + it.w : it.w;
    if (cur.length > 0 && nextW > targetRowW && targetRowW - curW < nextW - targetRowW) {
      rows.push(cur);
      cur = [it];
      curW = it.w;
    } else {
      cur.push(it);
      curW = nextW;
    }
  }
  if (cur.length) rows.push(cur);

  let y = origin.y0;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    const isLast = r === rows.length - 1;
    const gaps = gap * (row.length - 1);
    const scalableW = row.reduce((s, it) => s + (it.scalable ? it.w : 0), 0);
    const fixedW = row.reduce((s, it) => s + (it.scalable ? 0 : it.w), 0);

    // Justify scalable rows to targetRowW (within [0.75, 1.35] so sparse rows stay proportional)
    let scale = 1;
    if (!isLast && scalableW > 0) {
      const avail = targetRowW - fixedW - gaps;
      if (avail > 0) scale = Math.max(0.75, Math.min(1.35, avail / scalableW));
    }

    let x = origin.x0;
    let rowH = 0;
    for (const it of row) {
      const w = it.scalable ? it.w * scale : it.w;
      const h = it.scalable ? w * it.e.aspect! : it.h;
      out.set(it.e.id, { x, y, w, h });
      x += w + gap;
      rowH = Math.max(rowH, h);
    }
    y += rowH + gap;
  }

  return out;
}

/** Where the ray from the box centre toward `toward` leaves the (rotated) box, pushed out by `gap`. */
export function clipToBox(b: Box, toward: Pt, gap = 0): Pt {
  const c = boxCenter(b);
  const local = rotate({ x: toward.x - c.x, y: toward.y - c.y }, -b.rot);
  const len = Math.hypot(local.x, local.y);
  if (len < 1e-6) return c;
  const ux = local.x / len;
  const uy = local.y / len;
  const t = Math.min(Math.abs(ux) > 1e-9 ? b.w / 2 / Math.abs(ux) : Infinity, Math.abs(uy) > 1e-9 ? b.h / 2 / Math.abs(uy) : Infinity);
  const out = rotate({ x: ux * (t + gap), y: uy * (t + gap) }, b.rot);
  return { x: c.x + out.x, y: c.y + out.y };
}

/**
 * Resolve an arrow to its two drawn endpoints. Attached ends sit on their item's
 * edge, aimed at the other end; a missing item makes the arrow unresolvable.
 */
export function resolveArrow(a: Arrow, boxOf: (itemId: string) => Box | null, gap = 6): { from: Pt; to: Pt } | null {
  const anchor = (e: ArrowEnd): Pt | null => {
    if ("item" in e) {
      const b = boxOf(e.item);
      return b ? boxCenter(b) : null;
    }
    return e;
  };
  const fa = anchor(a.from);
  const ta = anchor(a.to);
  if (!fa || !ta) return null;
  const end = (e: ArrowEnd, self: Pt, other: Pt) => ("item" in e ? clipToBox(boxOf(e.item)!, other, gap) : self);
  return { from: end(a.from, fa, ta), to: end(a.to, ta, fa) };
}
