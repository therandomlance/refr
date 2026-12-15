import "server-only";
import fsp from "node:fs/promises";
import { db } from "refr/server/db";
import { rgbToHex, rgbToOklab, type Rgb } from "refr/lib/color";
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

/** Extract dominant OKLab swatches from an image/thumbnail file. */
export async function colorsOfFile(file: string, k = SWATCHES_PER_FILE): Promise<DominantSwatch[]> {
  const sharp = (await import("sharp")).default;
  const buf = await fsp.readFile(file);
  const { data, info } = await sharp(buf)
    .resize(64, 64, { fit: "inside" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels: Rgb[] = [];
  for (let i = 0; i < data.length; i += info.channels) {
    pixels.push([data[i]!, data[i + 1]!, data[i + 2]!]);
  }
  return quantizeColors(pixels, k);
}

/** Replace stored dominant colors for one file atomically. */
export async function storeColors(fileId: string, swatches: DominantSwatch[]) {
  if (swatches.length === 0) return;
  await db.$transaction([
    db.fileColor.deleteMany({ where: { fileId } }),
    db.fileColor.createMany({
      data: swatches.map((s) => ({
        fileId,
        rank: s.rank,
        hex: s.hex,
        l: s.l,
        a: s.a,
        b: s.b,
        weight: s.weight,
      })),
    }),
  ]);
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
      for (const { id } of rows) {
        colorWorker.done++;
        const thumb = thumbPath(id);
        if (!(await fsp.access(thumb).then(() => true, () => false))) continue;
        try {
          await storeColors(id, await colorsOfFile(thumb));
        } catch {
          // unreadable thumbnail — skip
        }
      }
    }
  })().finally(() => {
    colorWorker.running = null;
  });
  return colorWorker.running;
}
