import "server-only";
import fsp from "node:fs/promises";
import os from "node:os";
import type sharp from "sharp";
import { db } from "refr/server/db";
import { mapConcurrent } from "refr/lib/concurrency";
import { hexToOklab, hexToRgb, rgbToHex, rgbToOklab, type Rgb } from "refr/lib/color";
import { thumbPath } from "./thumbs";

/**
 * Dominant-color indexing for color:#hex and palette-based search.
 * Each file with a thumbnail gets up to 5 weighted OKLab swatches extracted via
 * median-cut on a 64x64 thumbnail sample. Runs as a single-flight background
 * catch-up pass hooked into thumbnail drain (mirrors duplicates.ts).
 */

export const SWATCHES_PER_FILE = 5;

export type DominantSwatch = {
  rank: number;
  hex: string;
  l: number;
  a: number;
  b: number;
  weight: number;
};

/**
 * Dominant-color quantization over raw RGB pixels → up to `k` swatches ordered by
 * pixel share DESC. Splits along widest channel at value midpoint (preserving
 * unequal cluster weights like 80/20) then refines with 3 fast k-means passes.
 */
export function quantizeColors(pixels: Rgb[], k = SWATCHES_PER_FILE): DominantSwatch[] {
  if (pixels.length === 0) return [];
  const boxes: Rgb[][] = [pixels];
  while (boxes.length < k) {
    let bestIdx = -1;
    let bestScore = 0;
    let bestChannel = 0;
    let bestPivot = 0;
    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi]!;
      if (box.length < 2) continue;
      for (let c = 0; c < 3; c++) {
        let min = 255, max = 0;
        for (const p of box) {
          if (p[c]! < min) min = p[c]!;
          if (p[c]! > max) max = p[c]!;
        }
        const range = max - min;
        const score = range * Math.sqrt(box.length);
        if (range > 0 && score > bestScore) {
          bestScore = score;
          bestIdx = bi;
          bestChannel = c;
          bestPivot = (min + max) / 2;
        }
      }
    }
    if (bestIdx < 0) break;
    const box = boxes[bestIdx]!;
    const lo: Rgb[] = [];
    const hi: Rgb[] = [];
    for (const p of box) {
      if (p[bestChannel]! <= bestPivot) lo.push(p);
      else hi.push(p);
    }
    if (lo.length === 0 || hi.length === 0) break;
    boxes.splice(bestIdx, 1, lo, hi);
  }

  // Initial centroids from boxes
  const centroids: Rgb[] = boxes.map((box) => {
    let sr = 0, sg = 0, sb = 0;
    for (const p of box) { sr += p[0]; sg += p[1]; sb += p[2]; }
    return [sr / box.length, sg / box.length, sb / box.length];
  });

  // 3 fast k-means passes to sharpen centroids and compute exact pixel shares
  const m = centroids.length;
  const counts = new Int32Array(m);
  const sumR = new Float64Array(m);
  const sumG = new Float64Array(m);
  const sumB = new Float64Array(m);
  for (let iter = 0; iter < 3; iter++) {
    counts.fill(0);
    sumR.fill(0);
    sumG.fill(0);
    sumB.fill(0);
    for (const p of pixels) {
      let best = 0;
      let bestD = Infinity;
      for (let j = 0; j < m; j++) {
        const c = centroids[j]!;
        const dr = p[0] - c[0];
        const dg = p[1] - c[1];
        const db = p[2] - c[2];
        const d = dr * dr + dg * dg + db * db;
        if (d < bestD) { bestD = d; best = j; }
      }
      counts[best]!++;
      sumR[best]! += p[0];
      sumG[best]! += p[1];
      sumB[best]! += p[2];
    }
    for (let j = 0; j < m; j++) {
      if (counts[j]! > 0) {
        centroids[j] = [sumR[j]! / counts[j]!, sumG[j]! / counts[j]!, sumB[j]! / counts[j]!];
      }
    }
  }

  const total = pixels.length;
  return centroids
    .map((c, j) => ({ c, count: counts[j]! }))
    .filter((x) => x.count > 0)
    .sort((a, b) => b.count - a.count)
    .map(({ c: [r, g, b], count }, rank) => {
      const lab = rgbToOklab(r, g, b);
      return {
        rank,
        hex: rgbToHex(r, g, b),
        l: lab.l,
        a: lab.a,
        b: lab.b,
        weight: count / total,
      };
    });
}

let sharpPromise: Promise<typeof sharp> | null = null;
function getSharp() {
  return (sharpPromise ??= import("sharp").then((m) => m.default));
}

const COLOR_CONCURRENCY = Math.max(2, Math.min(os.cpus().length, 8));

/** Quantize a raw RGB buffer (e.g. from sharp `.raw().toBuffer()`) into dominant swatches. */
export function quantizeFromRawRgb(
  data: Uint8Array,
  channels: number,
  k = SWATCHES_PER_FILE,
): DominantSwatch[] {
  const pixels: Rgb[] = [];
  for (let i = 0; i < data.length; i += channels) {
    pixels.push([data[i]!, data[i + 1]!, data[i + 2]!]);
  }
  return quantizeColors(pixels, k);
}

/** Extract dominant OKLab swatches from an image/thumbnail file. */
export async function colorsOfFile(file: string, k = SWATCHES_PER_FILE): Promise<DominantSwatch[]> {
  const sharp = await getSharp();
  const buf = await fsp.readFile(file);
  const { data, info } = await sharp(buf)
    .resize(64, 64, { fit: "inside" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return quantizeFromRawRgb(data, info.channels, k);
}

/** Replace stored dominant colors for many files in batched transactions. */
export async function storeColorsBatch(
  entries: readonly { fileId: string; swatches: DominantSwatch[] }[],
) {
  const nonEmpty = entries.filter((e) => e.swatches.length > 0);
  if (nonEmpty.length === 0) return;
  const CHUNK = 100;
  for (let i = 0; i < nonEmpty.length; i += CHUNK) {
    const batch = nonEmpty.slice(i, i + CHUNK);
    const ids = batch.map((e) => e.fileId);
    const rows = batch.flatMap((e) =>
      e.swatches.map((s) => ({
        fileId: e.fileId,
        rank: s.rank,
        hex: s.hex,
        l: s.l,
        a: s.a,
        b: s.b,
        weight: s.weight,
      })),
    );
    await db.$transaction([
      db.fileColor.deleteMany({ where: { fileId: { in: ids } } }),
      db.fileColor.createMany({ data: rows }),
    ]);
  }
}

/** Replace stored dominant colors for one file atomically. */
export async function storeColors(fileId: string, swatches: DominantSwatch[]) {
  if (swatches.length === 0) return;
  await storeColorsBatch([{ fileId, swatches }]);
}

type ColorWorker = { running: Promise<void> | null; done: number; total: number };
const globalForColors = globalThis as typeof globalThis & { refrColors?: ColorWorker };
const colorWorker = (globalForColors.refrColors ??= { running: null, done: 0, total: 0 });

export function colorStatus() {
  return { running: colorWorker.running !== null, done: colorWorker.done, total: colorWorker.total };
}

/**
 * Single-flight background catch-up: extract dominant colors for every file whose
 * thumbnail exists and has no FileColor rows yet. Keyset-paged for 1M scale.
 */
export function catchUpColors(): Promise<void> {
  if (colorWorker.running) return colorWorker.running;
  colorWorker.running = (async () => {
    const [{ n }] = (await db.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT COUNT(*) AS n FROM File f
       WHERE NOT EXISTS (SELECT 1 FROM FileColor fc WHERE fc.fileId = f.id)`,
    )) as [{ n: bigint }];
    colorWorker.total = Number(n);
    colorWorker.done = 0;
    let after = "";
    for (;;) {
      const rows = await db.$queryRawUnsafe<{ id: string }[]>(
        `SELECT f.id FROM File f
         WHERE NOT EXISTS (SELECT 1 FROM FileColor fc WHERE fc.fileId = f.id) AND f.id > ?
         ORDER BY f.id LIMIT 200`,
        after,
      );
      if (rows.length === 0) break;
      after = rows[rows.length - 1]!.id;
      const computed = await mapConcurrent(rows, COLOR_CONCURRENCY, async ({ id }) => {
        const thumb = thumbPath(id);
        let res: { fileId: string; swatches: DominantSwatch[] } | null = null;
        if (await fsp.access(thumb).then(() => true, () => false)) {
          try {
            const swatches = await colorsOfFile(thumb);
            if (swatches.length > 0) res = { fileId: id, swatches };
          } catch {
            // unreadable thumbnail — skip
          }
        }
        colorWorker.done++;
        return res;
      });
      const valid = computed.filter((x): x is { fileId: string; swatches: DominantSwatch[] } => x !== null);
      if (valid.length > 0) await storeColorsBatch(valid);
    }
  })().finally(() => {
    colorWorker.running = null;
  });
  return colorWorker.running;
}

// ---------------------------------------------------------------- in-memory color index

// 4x4x4 = 64-cell coarse OKLab occupancy grid stored as two uint32s per file.
// Outer bin bounds extend to ±Infinity so every Float32 swatch falls in a cell
// and any query sphere's cell mask is guaranteed to have zero false negatives.
const L_BOUNDS = [-Infinity, 0.25, 0.5, 0.75, Infinity] as const;
const AB_BOUNDS = [-Infinity, -0.12, 0, 0.12, Infinity] as const;

function swatchCellBit(l: number, a: number, b: number): number {
  const li = l < 0.25 ? 0 : l < 0.5 ? 1 : l < 0.75 ? 2 : 3;
  const ai = a < -0.12 ? 0 : a < 0 ? 1 : a < 0.12 ? 2 : 3;
  const bi = b < -0.12 ? 0 : b < 0 ? 1 : b < 0.12 ? 2 : 3;
  return (li << 4) | (ai << 2) | bi;
}

function queryColorMask(tl: number, ta: number, tb: number, radius: number): [number, number] {
  // Generous epsilon absorbs Float32 quantization at bin boundaries so no valid match is ever skipped.
  const r2 = radius * radius + 1e-5;
  let lo = 0;
  let hi = 0;
  for (let li = 0; li < 4; li++) {
    const lMin = L_BOUNDS[li]!;
    const lMax = L_BOUNDS[li + 1]!;
    const dl = tl < lMin ? lMin - tl : tl > lMax ? tl - lMax : 0;
    const dl2 = dl * dl;
    if (dl2 > r2) continue;
    for (let ai = 0; ai < 4; ai++) {
      const aMin = AB_BOUNDS[ai]!;
      const aMax = AB_BOUNDS[ai + 1]!;
      const da = ta < aMin ? aMin - ta : ta > aMax ? ta - aMax : 0;
      const d2la = dl2 + da * da;
      if (d2la > r2) continue;
      for (let bi = 0; bi < 4; bi++) {
        const bMin = AB_BOUNDS[bi]!;
        const bMax = AB_BOUNDS[bi + 1]!;
        const db = tb < bMin ? bMin - tb : tb > bMax ? tb - bMax : 0;
        if (d2la + db * db <= r2) {
          const bit = (li << 4) | (ai << 2) | bi;
          if (bit < 32) lo |= 1 << bit;
          else hi |= 1 << (bit - 32);
        }
      }
    }
  }
  return [lo >>> 0, hi >>> 0];
}

type ColorIndexData = {
  maxRowid: number;
  fileIds: string[];
  idToIndex: Map<string, number>;
  /** Live swatch range [starts[i], ends[i]) in l/a/b/weight; starts[i] === ends[i] = empty/removed. */
  starts: Int32Array;
  ends: Int32Array;
  maskLo: Uint32Array;
  maskHi: Uint32Array;
  fileCount: number;
  fileCap: number;
  l: Float32Array;
  a: Float32Array;
  b: Float32Array;
  weight: Float32Array;
  swatchCount: number;
  swatchCap: number;
  deadSwatches: number;
};

type ColorIndexCache = {
  data: ColorIndexData | null;
  loading: Promise<ColorIndexData> | null;
};

const globalForColorIndex = globalThis as typeof globalThis & { refrColorIndex?: ColorIndexCache };
const colorIndexCache = (globalForColorIndex.refrColorIndex ??= { data: null, loading: null });

function createEmptyIndex(maxRowid: number, fileCap = 64, swatchCap = 256): ColorIndexData {
  const fCap = Math.max(fileCap, 64);
  const sCap = Math.max(swatchCap, 256);
  return {
    maxRowid,
    fileIds: [],
    idToIndex: new Map(),
    starts: new Int32Array(fCap),
    ends: new Int32Array(fCap),
    maskLo: new Uint32Array(fCap),
    maskHi: new Uint32Array(fCap),
    fileCount: 0,
    fileCap: fCap,
    l: new Float32Array(sCap),
    a: new Float32Array(sCap),
    b: new Float32Array(sCap),
    weight: new Float32Array(sCap),
    swatchCount: 0,
    swatchCap: sCap,
    deadSwatches: 0,
  };
}

function ensureFileCap(data: ColorIndexData, need: number) {
  if (need <= data.fileCap) return;
  let cap = data.fileCap;
  while (cap < need) cap *= 2;
  const nStarts = new Int32Array(cap);
  const nEnds = new Int32Array(cap);
  const nLo = new Uint32Array(cap);
  const nHi = new Uint32Array(cap);
  nStarts.set(data.starts.subarray(0, data.fileCount));
  nEnds.set(data.ends.subarray(0, data.fileCount));
  nLo.set(data.maskLo.subarray(0, data.fileCount));
  nHi.set(data.maskHi.subarray(0, data.fileCount));
  data.starts = nStarts;
  data.ends = nEnds;
  data.maskLo = nLo;
  data.maskHi = nHi;
  data.fileCap = cap;
}

function ensureSwatchCap(data: ColorIndexData, need: number) {
  if (need <= data.swatchCap) return;
  let cap = data.swatchCap;
  while (cap < need) cap *= 2;
  const nl = new Float32Array(cap);
  const na = new Float32Array(cap);
  const nb = new Float32Array(cap);
  const nw = new Float32Array(cap);
  nl.set(data.l.subarray(0, data.swatchCount));
  na.set(data.a.subarray(0, data.swatchCount));
  nb.set(data.b.subarray(0, data.swatchCount));
  nw.set(data.weight.subarray(0, data.swatchCount));
  data.l = nl;
  data.a = na;
  data.b = nb;
  data.weight = nw;
  data.swatchCap = cap;
}

function upsertFileSwatches(
  data: ColorIndexData,
  fileId: string,
  swatches: { l: number; a: number; b: number; weight: number }[],
) {
  const existing = data.idToIndex.get(fileId);
  const n = swatches.length;
  if (n === 0) {
    if (existing !== undefined) {
      const oldLen = data.ends[existing]! - data.starts[existing]!;
      data.deadSwatches += oldLen;
      data.starts[existing] = 0;
      data.ends[existing] = 0;
      data.maskLo[existing] = 0;
      data.maskHi[existing] = 0;
    }
    return;
  }

  let fileIdx: number;
  let writeAt: number;
  if (existing !== undefined) {
    fileIdx = existing;
    const oldStart = data.starts[existing]!;
    const oldLen = data.ends[existing]! - oldStart;
    if (oldLen >= n) {
      // Reuse existing swatch slice in-place.
      writeAt = oldStart;
      data.deadSwatches += oldLen - n;
    } else {
      data.deadSwatches += oldLen;
      writeAt = data.swatchCount;
      ensureSwatchCap(data, writeAt + n);
      data.swatchCount = writeAt + n;
    }
  } else {
    fileIdx = data.fileCount;
    ensureFileCap(data, fileIdx + 1);
    data.fileIds.push(fileId);
    data.idToIndex.set(fileId, fileIdx);
    data.fileCount = fileIdx + 1;
    writeAt = data.swatchCount;
    ensureSwatchCap(data, writeAt + n);
    data.swatchCount = writeAt + n;
  }

  let lo = 0;
  let hi = 0;
  for (let k = 0; k < n; k++) {
    const sw = swatches[k]!;
    const pos = writeAt + k;
    data.l[pos] = sw.l;
    data.a[pos] = sw.a;
    data.b[pos] = sw.b;
    data.weight[pos] = sw.weight;
    const bit = swatchCellBit(data.l[pos], data.a[pos], data.b[pos]);
    if (bit < 32) lo |= 1 << bit;
    else hi |= 1 << (bit - 32);
  }
  data.starts[fileIdx] = writeAt;
  data.ends[fileIdx] = writeAt + n;
  data.maskLo[fileIdx] = lo >>> 0;
  data.maskHi[fileIdx] = hi >>> 0;
}

/** Synchronously evict deleted/invalidated files from the in-memory color index (O(1) per file). */
export function removeColorsFromIndex(fileIds: readonly string[]) {
  const data = colorIndexCache.data;
  if (!data || fileIds.length === 0) return;
  for (const id of fileIds) {
    const idx = data.idToIndex.get(id);
    if (idx === undefined) continue;
    const oldLen = data.ends[idx]! - data.starts[idx]!;
    if (oldLen > 0) {
      data.deadSwatches += oldLen;
      data.starts[idx] = 0;
      data.ends[idx] = 0;
      data.maskLo[idx] = 0;
      data.maskHi[idx] = 0;
    }
  }
}

/** O(log N) freshness check on SQLite's integer primary key B-tree (~0.3ms at 1.25M rows). */
async function readMaxRowid(): Promise<number> {
  const rows = await db.$queryRawUnsafe<{ mx: bigint | number }[]>(
    `SELECT COALESCE(MAX(rowid), 0) AS mx FROM FileColor`,
  );
  return Number(rows[0]?.mx ?? 0);
}

async function loadColorIndex(): Promise<ColorIndexData> {
  const maxBefore = await readMaxRowid();
  if (maxBefore === 0) {
    return createEmptyIndex(0);
  }
  // Rough capacity estimate from maxRowid (capped to avoid over-allocating on sparse rowids).
  const estSwatches = Math.min(maxBefore, 2_000_000);
  const estFiles = Math.max(64, Math.ceil(estSwatches / SWATCHES_PER_FILE));
  const data = createEmptyIndex(maxBefore, estFiles, estSwatches);

  let after = "";
  const CHUNK_FILES = 20_000;
  for (;;) {
    // Covering index FileColor(fileId, l, a, b, weight) streams in fileId order with
    // zero temp B-tree; GROUP_CONCAT cuts Prisma IPC rows & fileId allocations by ~5x.
    const rows = await db.$queryRawUnsafe<{ fileId: string; s: string }[]>(
      `SELECT fc.fileId,
              group_concat(fc.l || ',' || fc.a || ',' || fc.b || ',' || fc.weight, ';') AS s
       FROM FileColor fc
       WHERE fc.fileId > ?
       GROUP BY fc.fileId
       ORDER BY fc.fileId ASC
       LIMIT ?`,
      after,
      CHUNK_FILES,
    );
    if (rows.length === 0) break;

    ensureFileCap(data, data.fileCount + rows.length);
    for (const r of rows) {
      const s = r.s;
      const fileIdx = data.fileCount;
      const start = data.swatchCount;
      let lo = 0;
      let hi = 0;
      let pos = 0;
      while (pos < s.length) {
        const c1 = s.indexOf(",", pos);
        const c2 = s.indexOf(",", c1 + 1);
        const c3 = s.indexOf(",", c2 + 1);
        let semi = s.indexOf(";", c3 + 1);
        if (semi < 0) semi = s.length;
        const dst = data.swatchCount;
        if (dst >= data.swatchCap) ensureSwatchCap(data, dst + 8);
        data.l[dst] = Number(s.slice(pos, c1));
        data.a[dst] = Number(s.slice(c1 + 1, c2));
        data.b[dst] = Number(s.slice(c2 + 1, c3));
        data.weight[dst] = Number(s.slice(c3 + 1, semi));
        const bit = swatchCellBit(data.l[dst], data.a[dst], data.b[dst]);
        if (bit < 32) lo |= 1 << bit;
        else hi |= 1 << (bit - 32);
        data.swatchCount = dst + 1;
        pos = semi + 1;
      }
      data.fileIds.push(r.fileId);
      data.idToIndex.set(r.fileId, fileIdx);
      data.starts[fileIdx] = start;
      data.ends[fileIdx] = data.swatchCount;
      data.maskLo[fileIdx] = lo >>> 0;
      data.maskHi[fileIdx] = hi >>> 0;
      data.fileCount = fileIdx + 1;
    }
    after = rows[rows.length - 1]!.fileId;
    if (rows.length < CHUNK_FILES) break;
  }

  return data;
}

/** Incrementally load only rows with `rowid > data.maxRowid` (O(log N + delta)),
 *  avoiding full-table reloads during background color catch-up or scans. */
async function syncColorIndexDelta(data: ColorIndexData): Promise<ColorIndexData> {
  const deltaByFile = new Map<string, { l: number; a: number; b: number; weight: number }[]>();
  const touchedExisting = new Set<string>();
  let afterRowid = data.maxRowid;
  const CHUNK_ROWS = 40_000;

  for (;;) {
    const rows = await db.$queryRawUnsafe<
      { rid: bigint | number; fileId: string; l: number; a: number; b: number; weight: number }[]
    >(
      `SELECT fc.rowid AS rid, fc.fileId, fc.l, fc.a, fc.b, fc.weight
       FROM FileColor fc
       WHERE fc.rowid > ?
       ORDER BY fc.rowid ASC
       LIMIT ?`,
      afterRowid,
      CHUNK_ROWS,
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      const existing = data.idToIndex.get(r.fileId);
      if (existing !== undefined && data.ends[existing]! > data.starts[existing]!) {
        touchedExisting.add(r.fileId);
      } else {
        let list = deltaByFile.get(r.fileId);
        if (!list) {
          list = [];
          deltaByFile.set(r.fileId, list);
        }
        list.push({ l: r.l, a: r.a, b: r.b, weight: r.weight });
      }
    }
    afterRowid = Number(rows[rows.length - 1]!.rid);
    if (rows.length < CHUNK_ROWS) break;
  }

  // Brand-new (or previously evicted) files: all their rows arrived in the delta.
  for (const [fileId, swatches] of deltaByFile) {
    if (touchedExisting.has(fileId)) continue;
    upsertFileSwatches(data, fileId, swatches);
  }

  // Already-indexed files that got new rows (e.g. re-extracted via storeColors):
  // fetch their complete current swatch set so partial updates stay 100% consistent.
  if (touchedExisting.size > 0) {
    const ids = [...touchedExisting];
    const CHUNK = 500;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      const rows = await db.$queryRawUnsafe<{ fileId: string; l: number; a: number; b: number; weight: number }[]>(
        `SELECT fc.fileId, fc.l, fc.a, fc.b, fc.weight
         FROM FileColor fc
         WHERE fc.fileId IN (${slice.map(() => "?").join(",")})`,
        ...slice,
      );
      const byFile = new Map<string, { l: number; a: number; b: number; weight: number }[]>();
      for (const id of slice) byFile.set(id, []);
      for (const r of rows) {
        byFile.get(r.fileId)?.push({ l: r.l, a: r.a, b: r.b, weight: r.weight });
      }
      for (const [fileId, swatches] of byFile) {
        upsertFileSwatches(data, fileId, swatches);
      }
    }
  }

  data.maxRowid = Math.max(data.maxRowid, afterRowid);

  // Compact if heavy churn (e.g. full thumb rebuild) left >50% dead swatch slots.
  if (data.swatchCount > 100_000 && data.deadSwatches * 2 > data.swatchCount) {
    return loadColorIndex();
  }
  return data;
}

/** Return the up-to-date in-memory OKLab swatch index.
 *  Checks MAX(rowid) in O(log N) (~0.3ms) and delta-syncs only newly added rows. */
export async function ensureColorIndex(): Promise<ColorIndexData> {
  if (colorIndexCache.loading) {
    await colorIndexCache.loading;
  }
  const dbMax = await readMaxRowid();
  const cur = colorIndexCache.data;
  const hasCurrentShape = Boolean(cur && typeof cur.maxRowid === "number" && cur.idToIndex instanceof Map);
  if (hasCurrentShape && cur!.maxRowid === dbMax) {
    return cur!;
  }
  if (colorIndexCache.loading) {
    await colorIndexCache.loading;
    const updated = colorIndexCache.data;
    if (updated && typeof updated.maxRowid === "number" && updated.maxRowid >= dbMax) {
      return updated;
    }
  }
  const needsFullLoad = !hasCurrentShape || dbMax < cur!.maxRowid;
  const p = (needsFullLoad ? loadColorIndex() : syncColorIndexDelta(cur!)).then((data) => {
    colorIndexCache.data = data;
    return data;
  });
  colorIndexCache.loading = p.finally(() => {
    if (colorIndexCache.loading === p) colorIndexCache.loading = null;
  });
  return p;
}

/** Pre-warm the color index at server boot so the first color/palette search is instant. */
export async function warmColorIndex(): Promise<void> {
  await ensureColorIndex();
}

/** Return up to `k` representative hex colors for one image or a selection of images.
 *  Uses pre-indexed FileColor rows when available (fast, matches color-search swatches),
 *  falling back to on-the-fly extraction from thumbnails / source files. */
export async function dominantColorsForFiles(fileIds: string[], k = SWATCHES_PER_FILE): Promise<string[]> {
  const unique = [...new Set(fileIds)].slice(0, 200);
  if (unique.length === 0) return [];
  const limit = Math.max(1, Math.min(10, k));

  if (unique.length === 1) {
    const id = unique[0]!;
    const existing = await db.fileColor.findMany({
      where: { fileId: id },
      orderBy: { rank: "asc" },
      take: limit,
      select: { hex: true },
    });
    if (existing.length > 0) return [...new Set(existing.map((r) => r.hex))];
    const thumb = thumbPath(id);
    if (await fsp.access(thumb).then(() => true, () => false)) {
      const swatches = await colorsOfFile(thumb, limit);
      if (swatches.length > 0) {
        await storeColors(id, swatches);
        return [...new Set(swatches.map((s) => s.hex))];
      }
    }
    const { extract } = await import("./palettes");
    return extract(id, limit);
  }

  const rows = await db.fileColor.findMany({
    where: { fileId: { in: unique } },
    select: { hex: true, weight: true },
  });
  if (rows.length > 0) {
    // Re-quantize stored weighted swatches across the selection into `limit` combined colors.
    const samples: Rgb[] = [];
    for (const r of rows) {
      const rgb = hexToRgb(r.hex);
      if (!rgb) continue;
      const reps = Math.max(1, Math.round(r.weight * 40));
      for (let i = 0; i < reps; i++) samples.push(rgb);
    }
    if (samples.length > 0) {
      return [...new Set(quantizeColors(samples, limit).map((s) => s.hex))];
    }
  }
  const { extractMany } = await import("./palettes");
  return extractMany(unique, limit);
}

export type ColorGroupSpec = {
  colors: string[];
  radius: number;
  minMatches: number;
};

export type ColorFilterSpec = {
  andGroups: ColorGroupSpec[];
  orGroups: ColorGroupSpec[];
  notGroups: ColorGroupSpec[];
};

type CompiledGroup = {
  l: Float32Array;
  a: Float32Array;
  b: Float32Array;
  qLo: Uint32Array;
  qHi: Uint32Array;
  unionLo: number;
  unionHi: number;
  radius: number;
  r2: number;
  minMatches: number;
  count: number;
};

type CompiledFilter = {
  andGroups: CompiledGroup[];
  orGroups: CompiledGroup[];
  notGroups: CompiledGroup[];
};

function compileGroup(colors: string[], radius: number, minMatches: number): CompiledGroup | null {
  const labs: { l: number; a: number; b: number }[] = [];
  for (const hex of colors) {
    const lab = hexToOklab(hex);
    if (!lab) return null;
    labs.push(lab);
  }
  if (labs.length === 0) return null;
  const n = labs.length;
  const l = new Float32Array(n);
  const a = new Float32Array(n);
  const b = new Float32Array(n);
  const qLo = new Uint32Array(n);
  const qHi = new Uint32Array(n);
  let unionLo = 0;
  let unionHi = 0;
  for (let i = 0; i < n; i++) {
    const lab = labs[i]!;
    l[i] = lab.l;
    a[i] = lab.a;
    b[i] = lab.b;
    const [lo, hi] = queryColorMask(lab.l, lab.a, lab.b, radius);
    qLo[i] = lo;
    qHi[i] = hi;
    unionLo |= lo;
    unionHi |= hi;
  }
  return {
    l,
    a,
    b,
    qLo,
    qHi,
    unionLo: unionLo >>> 0,
    unionHi: unionHi >>> 0,
    radius,
    r2: radius * radius,
    minMatches,
    count: n,
  };
}

function compileFilter(spec: ColorFilterSpec): CompiledFilter | null {
  const andGroups: CompiledGroup[] = [];
  for (const gs of spec.andGroups) {
    const c = compileGroup(gs.colors, gs.radius, gs.minMatches);
    if (!c) return null;
    andGroups.push(c);
  }
  const orGroups: CompiledGroup[] = [];
  for (const gs of spec.orGroups) {
    const c = compileGroup(gs.colors, gs.radius, gs.minMatches);
    if (c) orGroups.push(c);
  }
  if (spec.orGroups.length > 0 && orGroups.length === 0) return null;
  const notGroups: CompiledGroup[] = [];
  for (const gs of spec.notGroups) {
    const c = compileGroup(gs.colors, gs.radius, gs.minMatches);
    if (c) notGroups.push(c);
  }
  return { andGroups, orGroups, notGroups };
}

/** Fast boolean check: does file `fileIdx` match `g.minMatches` colors in `g`?
 *  Uses the 64-bit OKLab cell mask to skip non-matching files/colors without reading floats,
 *  and exits early as soon as `minMatches` is reached or becomes unreachable. */
function matchesGroup(
  idx: ColorIndexData,
  start: number,
  end: number,
  mLo: number,
  mHi: number,
  g: CompiledGroup,
): boolean {
  if (((mLo & g.unionLo) | (mHi & g.unionHi)) === 0) return false;
  const { l, a, b } = idx;
  const { l: gl, a: ga, b: gb, qLo, qHi, radius, r2, count, minMatches } = g;
  if (count > 1) {
    let possible = 0;
    for (let j = 0; j < count; j++) {
      if (((mLo & qLo[j]!) | (mHi & qHi[j]!)) !== 0) possible++;
    }
    if (possible < minMatches) return false;
  }
  let matched = 0;
  for (let j = 0; j < count; j++) {
    if (matched + (count - j) < minMatches) return false;
    if (((mLo & qLo[j]!) | (mHi & qHi[j]!)) === 0) continue;
    const tl = gl[j]!;
    const ta = ga[j]!;
    const tb = gb[j]!;
    let hit = false;
    for (let s = start; s < end; s++) {
      const dl = l[s]! - tl;
      if (dl > radius || dl < -radius) continue;
      const da = a[s]! - ta;
      if (da > radius || da < -radius) continue;
      const db = b[s]! - tb;
      if (db > radius || db < -radius) continue;
      if (dl * dl + da * da + db * db <= r2) {
        hit = true;
        break;
      }
    }
    if (hit) {
      matched++;
      if (matched >= minMatches) return true;
    }
  }
  return matched >= minMatches;
}

/** Zero-allocation scoring pass: returns perceptual rank score or `NaN` if `< minMatches`.
 *  Matches `buildColorRankJoin`: score = -matched + AVG(minDist) - AVG(maxWeight) * 0.02. */
function scoreGroup(
  idx: ColorIndexData,
  start: number,
  end: number,
  mLo: number,
  mHi: number,
  g: CompiledGroup,
  minMatches: number,
): number {
  if (((mLo & g.unionLo) | (mHi & g.unionHi)) === 0) return NaN;
  const { l, a, b, weight } = idx;
  const { l: gl, a: ga, b: gb, qLo, qHi, radius, r2, count } = g;
  if (count > 1 && minMatches > 1) {
    let possible = 0;
    for (let j = 0; j < count; j++) {
      if (((mLo & qLo[j]!) | (mHi & qHi[j]!)) !== 0) possible++;
    }
    if (possible < minMatches) return NaN;
  }
  let matched = 0;
  let sumDist = 0;
  let sumW = 0;
  for (let j = 0; j < count; j++) {
    if (matched + (count - j) < minMatches) return NaN;
    if (((mLo & qLo[j]!) | (mHi & qHi[j]!)) === 0) continue;
    const tl = gl[j]!;
    const ta = ga[j]!;
    const tb = gb[j]!;
    let bestD = Infinity;
    let bestW = -1;
    for (let s = start; s < end; s++) {
      const dl = l[s]! - tl;
      if (dl > radius || dl < -radius) continue;
      const da = a[s]! - ta;
      if (da > radius || da < -radius) continue;
      const db = b[s]! - tb;
      if (db > radius || db < -radius) continue;
      const d2 = dl * dl + da * da + db * db;
      if (d2 <= r2) {
        if (d2 < bestD) bestD = d2;
        const w = weight[s]!;
        if (w > bestW) bestW = w;
      }
    }
    if (bestW >= 0) {
      matched++;
      sumDist += bestD;
      sumW += bestW;
    }
  }
  if (matched < minMatches) return NaN;
  return -matched + sumDist / matched - (sumW / matched) * 0.02;
}

function matchesCompiledFilter(
  idx: ColorIndexData,
  start: number,
  end: number,
  mLo: number,
  mHi: number,
  andGroups: CompiledGroup[],
  orGroups: CompiledGroup[],
  notGroups: CompiledGroup[],
): boolean {
  for (const g of andGroups) {
    if (!matchesGroup(idx, start, end, mLo, mHi, g)) return false;
  }
  if (orGroups.length > 0) {
    let any = false;
    for (const g of orGroups) {
      if (matchesGroup(idx, start, end, mLo, mHi, g)) {
        any = true;
        break;
      }
    }
    if (!any) return false;
  }
  for (const g of notGroups) {
    if (matchesGroup(idx, start, end, mLo, mHi, g)) return false;
  }
  return true;
}

/**
 * Evaluate a color filter (AND, OR, NOT groups) in RAM without ranking.
 * Used by non-similarity sorts (date/name/size/random), timeline buckets/months,
 * and semantic/similar search combined with color chips.
 *
 * Negated-only queries (`andGroups` and `orGroups` both empty) return
 * `{ mode: "exclude", ids }` so files without indexed swatches are preserved
 * (exact SQL `NOT EXISTS` semantics).
 */
export async function matchColorsInMemory(
  filter: ColorFilterSpec,
  opts?: { includeIds?: ReadonlySet<string>; excludeIds?: ReadonlySet<string> },
): Promise<{ mode: "include" | "exclude"; ids: string[] }> {
  const idx = await ensureColorIndex();
  const hasPositive = filter.andGroups.length > 0 || filter.orGroups.length > 0;
  if (idx.fileCount === 0) {
    return { mode: hasPositive ? "include" : "exclude", ids: [] };
  }
  const compiled = compileFilter(filter);
  if (!compiled) {
    return { mode: hasPositive ? "include" : "exclude", ids: [] };
  }

  const { starts, ends, maskLo, maskHi, fileIds, fileCount } = idx;
  const exclude = opts?.excludeIds;
  const ids: string[] = [];

  if (!hasPositive) {
    // Negated-only: collect files that match ANY notGroup to exclude them in SQL.
    const { notGroups } = compiled;
    if (notGroups.length === 0) return { mode: "exclude", ids: [] };
    if (opts?.includeIds) {
      for (const id of opts.includeIds) {
        const i = idx.idToIndex.get(id);
        if (i === undefined) continue;
        const start = starts[i]!;
        const end = ends[i]!;
        if (start === end) continue;
        const mLo = maskLo[i]!;
        const mHi = maskHi[i]!;
        for (const g of notGroups) {
          if (matchesGroup(idx, start, end, mLo, mHi, g)) {
            ids.push(id);
            break;
          }
        }
      }
      return { mode: "exclude", ids };
    }
    for (let i = 0; i < fileCount; i++) {
      const start = starts[i]!;
      const end = ends[i]!;
      if (start === end) continue;
      const mLo = maskLo[i]!;
      const mHi = maskHi[i]!;
      for (const g of notGroups) {
        if (matchesGroup(idx, start, end, mLo, mHi, g)) {
          ids.push(fileIds[i]!);
          break;
        }
      }
    }
    return { mode: "exclude", ids };
  }

  const { andGroups, orGroups, notGroups } = compiled;
  if (opts?.includeIds) {
    for (const id of opts.includeIds) {
      if (exclude?.size && exclude.has(id)) continue;
      const i = idx.idToIndex.get(id);
      if (i === undefined) continue;
      const start = starts[i]!;
      const end = ends[i]!;
      if (start === end) continue;
      if (matchesCompiledFilter(idx, start, end, maskLo[i]!, maskHi[i]!, andGroups, orGroups, notGroups)) {
        ids.push(id);
      }
    }
    return { mode: "include", ids };
  }

  for (let i = 0; i < fileCount; i++) {
    const start = starts[i]!;
    const end = ends[i]!;
    if (start === end) continue;
    if (!matchesCompiledFilter(idx, start, end, maskLo[i]!, maskHi[i]!, andGroups, orGroups, notGroups)) continue;
    const id = fileIds[i]!;
    if (exclude?.size && exclude.has(id)) continue;
    ids.push(id);
  }
  return { mode: "include", ids };
}

/**
 * Rank files by perceptual OKLab similarity in RAM using flat Float32Arrays + 64-bit cell masks.
 * Matches the exact filter + scoring semantics of `colorTokenClause` + `buildColorRankJoin`:
 *   score = matched * -1.0 + AVG(minDist) - AVG(maxWeight) * 0.02, ties broken by fileId ASC.
 *
 * When `includeIds` is provided (e.g. selective tag/folder pre-filter), only evaluates those files.
 * When `topK` is set, maintains a fixed-size max-heap of size `topK` to avoid sorting all matches.
 */
export async function rankColorsInMemory(opts: {
  rankColors: string[];
  rankRadius: number;
  groups?: ColorGroupSpec[];
  filter?: ColorFilterSpec;
  includeIds?: ReadonlySet<string>;
  excludeIds?: ReadonlySet<string>;
  topK?: number;
}): Promise<string[]> {
  const idx = await ensureColorIndex();
  const nFiles = idx.fileCount;
  if (nFiles === 0) return [];

  const rankCompiled = compileGroup(opts.rankColors, opts.rankRadius, 1);
  if (!rankCompiled) return [];

  const filterSpec: ColorFilterSpec = opts.filter ?? {
    andGroups: opts.groups ?? [],
    orGroups: [],
    notGroups: [],
  };
  const compiledFilter = compileFilter(filterSpec);
  if (!compiledFilter) return [];

  // Fast path: single positive AND group identical to rankColors/rankRadius avoids evaluating twice.
  const singleIdenticalGroup =
    filterSpec.andGroups.length === 1 &&
    filterSpec.andGroups[0]!.radius === opts.rankRadius &&
    filterSpec.andGroups[0]!.colors.length === opts.rankColors.length &&
    filterSpec.andGroups[0]!.colors.every((c, i) => c === opts.rankColors[i]);
  const singleMinMatches = singleIdenticalGroup ? filterSpec.andGroups[0]!.minMatches : 1;
  const extraAndGroups = singleIdenticalGroup ? [] : compiledFilter.andGroups;
  const extraOrGroups = compiledFilter.orGroups;
  const extraNotGroups = compiledFilter.notGroups;
  const hasExtraFilter = extraAndGroups.length > 0 || extraOrGroups.length > 0 || extraNotGroups.length > 0;

  const { starts, ends, maskLo, maskHi, fileIds, idToIndex } = idx;
  const exclude = opts.excludeIds;
  const hasExclude = Boolean(exclude && exclude.size > 0);
  const useHeap = opts.topK !== undefined && opts.topK > 0 && opts.topK <= 16_384;

  // Build index list when restricted to a pre-filtered ID set so we never scan the whole library.
  let subsetIndices: Int32Array | null = null;
  let subsetLen = 0;
  if (opts.includeIds) {
    subsetIndices = new Int32Array(opts.includeIds.size);
    for (const id of opts.includeIds) {
      if (hasExclude && exclude!.has(id)) continue;
      const fi = idToIndex.get(id);
      if (fi !== undefined) subsetIndices[subsetLen++] = fi;
    }
    if (subsetLen === 0) return [];
  }

  const totalIter = subsetIndices ? subsetLen : nFiles;

  if (useHeap) {
    const cap = opts.topK!;
    // Max-heap by (score, fileId): root (index 0) is the WORST kept item.
    const hScore = new Float64Array(cap);
    const hIdx = new Int32Array(cap);
    let hSize = 0;

    const worseThan = (s1: number, i1: number, s2: number, i2: number) =>
      s1 > s2 || (s1 === s2 && fileIds[i1]! > fileIds[i2]!);

    const siftUp = (pos: number) => {
      while (pos > 0) {
        const parent = (pos - 1) >> 1;
        if (!worseThan(hScore[pos]!, hIdx[pos]!, hScore[parent]!, hIdx[parent]!)) break;
        const ts = hScore[parent]!; hScore[parent] = hScore[pos]!; hScore[pos] = ts;
        const ti = hIdx[parent]!; hIdx[parent] = hIdx[pos]!; hIdx[pos] = ti;
        pos = parent;
      }
    };

    const siftDown = (pos: number) => {
      for (;;) {
        const left = pos * 2 + 1;
        const right = left + 1;
        let largest = pos;
        if (left < hSize && worseThan(hScore[left]!, hIdx[left]!, hScore[largest]!, hIdx[largest]!)) largest = left;
        if (right < hSize && worseThan(hScore[right]!, hIdx[right]!, hScore[largest]!, hIdx[largest]!)) largest = right;
        if (largest === pos) break;
        const ts = hScore[largest]!; hScore[largest] = hScore[pos]!; hScore[pos] = ts;
        const ti = hIdx[largest]!; hIdx[largest] = hIdx[pos]!; hIdx[pos] = ti;
        pos = largest;
      }
    };

    for (let k = 0; k < totalIter; k++) {
      const i = subsetIndices ? subsetIndices[k]! : k;
      const start = starts[i]!;
      const end = ends[i]!;
      if (start === end) continue;
      const mLo = maskLo[i]!;
      const mHi = maskHi[i]!;

      const score = scoreGroup(idx, start, end, mLo, mHi, rankCompiled, singleMinMatches);
      if (Number.isNaN(score)) continue;
      if (hasExtraFilter && !matchesCompiledFilter(idx, start, end, mLo, mHi, extraAndGroups, extraOrGroups, extraNotGroups)) {
        continue;
      }
      if (!subsetIndices && hasExclude && exclude!.has(fileIds[i]!)) continue;

      if (hSize < cap) {
        hScore[hSize] = score;
        hIdx[hSize] = i;
        siftUp(hSize);
        hSize++;
      } else if (worseThan(hScore[0]!, hIdx[0]!, score, i)) {
        hScore[0] = score;
        hIdx[0] = i;
        siftDown(0);
      }
    }

    const order = Array.from({ length: hSize }, (_, k) => k);
    order.sort((a, b) => {
      const diff = hScore[a]! - hScore[b]!;
      if (diff !== 0) return diff;
      const fa = fileIds[hIdx[a]!]!;
      const fb = fileIds[hIdx[b]!]!;
      return fa < fb ? -1 : fa > fb ? 1 : 0;
    });
    return order.map((k) => fileIds[hIdx[k]!]!);
  }

  // Full ranked candidate list (used for deep pagination or fallback after broad filters).
  let cap = 1024;
  let scores = new Float64Array(cap);
  let indices = new Int32Array(cap);
  let count = 0;

  for (let k = 0; k < totalIter; k++) {
    const i = subsetIndices ? subsetIndices[k]! : k;
    const start = starts[i]!;
    const end = ends[i]!;
    if (start === end) continue;
    const mLo = maskLo[i]!;
    const mHi = maskHi[i]!;

    const score = scoreGroup(idx, start, end, mLo, mHi, rankCompiled, singleMinMatches);
    if (Number.isNaN(score)) continue;
    if (hasExtraFilter && !matchesCompiledFilter(idx, start, end, mLo, mHi, extraAndGroups, extraOrGroups, extraNotGroups)) {
      continue;
    }
    if (!subsetIndices && hasExclude && exclude!.has(fileIds[i]!)) continue;

    if (count === cap) {
      cap *= 2;
      const ns = new Float64Array(cap);
      const ni = new Int32Array(cap);
      ns.set(scores);
      ni.set(indices);
      scores = ns;
      indices = ni;
    }
    scores[count] = score;
    indices[count] = i;
    count++;
  }

  const order = Array.from({ length: count }, (_, k) => k);
  order.sort((a, b) => {
    const diff = scores[a]! - scores[b]!;
    if (diff !== 0) return diff;
    const fa = fileIds[indices[a]!]!;
    const fb = fileIds[indices[b]!]!;
    return fa < fb ? -1 : fa > fb ? 1 : 0;
  });
  return order.map((k) => fileIds[indices[k]!]!);
}
