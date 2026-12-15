import "server-only";
import fsp from "node:fs/promises";
import { db } from "refr/server/db";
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

// ---------------------------------------------------------------- in-memory color index

type ColorIndexData = {
  stamp: string;
  fileIds: string[];
  /** Start offset in l/a/b/weight for each file; length = fileIds.length + 1. */
  offsets: Int32Array;
  l: Float32Array;
  a: Float32Array;
  b: Float32Array;
  weight: Float32Array;
};

type ColorIndexCache = {
  data: ColorIndexData | null;
  loading: Promise<ColorIndexData> | null;
};

const globalForColorIndex = globalThis as typeof globalThis & { refrColorIndex?: ColorIndexCache };
const colorIndexCache = (globalForColorIndex.refrColorIndex ??= { data: null, loading: null });

async function readColorStamp(): Promise<string> {
  const rows = await db.$queryRawUnsafe<{ n: bigint | number; mx: bigint | number }[]>(
    `SELECT COUNT(*) AS n, COALESCE(MAX(rowid), 0) AS mx FROM FileColor`,
  );
  const row = rows[0];
  return `${Number(row?.n ?? 0)}:${Number(row?.mx ?? 0)}`;
}

async function loadColorIndex(stamp: string): Promise<ColorIndexData> {
  const count = Number(stamp.split(":")[0] ?? 0);
  if (count === 0) {
    return {
      stamp,
      fileIds: [],
      offsets: new Int32Array([0]),
      l: new Float32Array(0),
      a: new Float32Array(0),
      b: new Float32Array(0),
      weight: new Float32Array(0),
    };
  }
  const fileIds: string[] = [];
  const offsetList: number[] = [];
  let cap = Math.max(count, 64);
  let lArr = new Float32Array(cap);
  let aArr = new Float32Array(cap);
  let bArr = new Float32Array(cap);
  let wArr = new Float32Array(cap);
  let total = 0;

  const ensureCap = (need: number) => {
    if (need <= cap) return;
    while (cap < need) cap *= 2;
    const nl = new Float32Array(cap);
    const na = new Float32Array(cap);
    const nb = new Float32Array(cap);
    const nw = new Float32Array(cap);
    nl.set(lArr.subarray(0, total));
    na.set(aArr.subarray(0, total));
    nb.set(bArr.subarray(0, total));
    nw.set(wArr.subarray(0, total));
    lArr = nl;
    aArr = na;
    bArr = nb;
    wArr = nw;
  };

  let after = "";
  let currentFileId = "";
  const CHUNK_ROWS = 40_000;
  for (;;) {
    // Keyset by fileId using the FileColor(fileId, l, a, b, weight) covering index.
    // Because we slice strictly by `fileId > ?`, every file's swatches arrive together.
    const rows = await db.$queryRawUnsafe<{ fileId: string; l: number; a: number; b: number; weight: number }[]>(
      `SELECT fc.fileId, fc.l, fc.a, fc.b, fc.weight
       FROM FileColor fc
       WHERE fc.fileId > ?
       ORDER BY fc.fileId ASC
       LIMIT ?`,
      after,
      CHUNK_ROWS,
    );
    if (rows.length === 0) break;

    // If this chunk hit the row limit, drop the trailing partial fileId so the next
    // keyset page (`fileId > lastComplete`) fetches all swatches of that file together.
    let end = rows.length;
    if (rows.length === CHUNK_ROWS) {
      const lastId = rows[rows.length - 1]!.fileId;
      while (end > 0 && rows[end - 1]!.fileId === lastId) end--;
      if (end === 0) {
        // Pathological single file with >= CHUNK_ROWS swatches: keep all of them.
        end = rows.length;
      }
    }

    ensureCap(total + end);
    for (let i = 0; i < end; i++) {
      const r = rows[i]!;
      if (r.fileId !== currentFileId) {
        currentFileId = r.fileId;
        fileIds.push(currentFileId);
        offsetList.push(total);
      }
      lArr[total] = r.l;
      aArr[total] = r.a;
      bArr[total] = r.b;
      wArr[total] = r.weight;
      total++;
    }
    after = currentFileId;
    if (rows.length < CHUNK_ROWS) break;
  }

  offsetList.push(total);
  return {
    stamp,
    fileIds,
    offsets: Int32Array.from(offsetList),
    l: lArr.subarray(0, total),
    a: aArr.subarray(0, total),
    b: bArr.subarray(0, total),
    weight: wArr.subarray(0, total),
  };
}

/** Return the up-to-date in-memory OKLab swatch index, reloading only when FileColor changed. */
export async function ensureColorIndex(): Promise<ColorIndexData> {
  const stamp = await readColorStamp();
  if (colorIndexCache.data?.stamp === stamp) {
    return colorIndexCache.data;
  }
  if (colorIndexCache.loading) {
    const loaded = await colorIndexCache.loading;
    if (loaded.stamp === stamp) return loaded;
  }
  const p = loadColorIndex(stamp).then((data) => {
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

type CompiledGroup = {
  l: Float32Array;
  a: Float32Array;
  b: Float32Array;
  radius: number;
  r2: number;
  minMatches: number;
  count: number;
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
  for (let i = 0; i < n; i++) {
    l[i] = labs[i]!.l;
    a[i] = labs[i]!.a;
    b[i] = labs[i]!.b;
  }
  return { l, a, b, radius, r2: radius * radius, minMatches, count: n };
}

function evalGroup(
  idx: ColorIndexData,
  start: number,
  end: number,
  g: CompiledGroup,
): { matched: number; sumDist: number; sumW: number } {
  const { l, a, b, weight } = idx;
  const { l: gl, a: ga, b: gb, radius, r2, count } = g;
  let matched = 0;
  let sumDist = 0;
  let sumW = 0;
  for (let j = 0; j < count; j++) {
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
  return { matched, sumDist, sumW };
}

/**
 * Rank files by perceptual OKLab similarity in RAM using flat Float32Arrays.
 * Matches the exact filter + scoring semantics of `colorTokenClause` + `buildColorRankJoin`:
 *   score = matched * -1.0 + AVG(minDist) - AVG(maxWeight) * 0.02, ties broken by fileId ASC.
 *
 * When `topK` is set (and no external SQL post-filter is needed), maintains a fixed-size
 * max-heap of size `topK` so we avoid sorting tens of thousands of matches.
 */
export async function rankColorsInMemory(opts: {
  rankColors: string[];
  rankRadius: number;
  groups?: ColorGroupSpec[];
  excludeIds?: ReadonlySet<string>;
  topK?: number;
}): Promise<string[]> {
  const idx = await ensureColorIndex();
  const nFiles = idx.fileIds.length;
  if (nFiles === 0) return [];

  const rankCompiled = compileGroup(opts.rankColors, opts.rankRadius, 1);
  if (!rankCompiled) return [];

  const groupSpecs = opts.groups ?? [];
  const singleIdenticalGroup =
    groupSpecs.length === 1 &&
    groupSpecs[0]!.radius === opts.rankRadius &&
    groupSpecs[0]!.colors.length === opts.rankColors.length &&
    groupSpecs[0]!.colors.every((c, i) => c === opts.rankColors[i]);
  const singleMinMatches = singleIdenticalGroup ? groupSpecs[0]!.minMatches : 1;

  const extraGroups: CompiledGroup[] = [];
  if (!singleIdenticalGroup) {
    for (const gs of groupSpecs) {
      const compiled = compileGroup(gs.colors, gs.radius, gs.minMatches);
      if (!compiled) return [];
      extraGroups.push(compiled);
    }
  }

  const { offsets, fileIds } = idx;
  const exclude = opts.excludeIds;
  const useHeap = opts.topK !== undefined && opts.topK > 0 && opts.topK <= 4096;

  if (useHeap) {
    const cap = opts.topK!;
    // Max-heap by (score, fileIdx): root (index 0) is the WORST kept item.
    const hScore = new Float64Array(cap);
    const hIdx = new Int32Array(cap);
    let hSize = 0;

    const worseThan = (s1: number, i1: number, s2: number, i2: number) =>
      s1 > s2 || (s1 === s2 && i1 > i2);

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

    for (let i = 0; i < nFiles; i++) {
      if (exclude?.size && exclude.has(fileIds[i]!)) continue;
      const start = offsets[i]!;
      const end = offsets[i + 1]!;
      if (start === end) continue;

      const r = evalGroup(idx, start, end, rankCompiled);
      if (r.matched < singleMinMatches) continue;
      if (extraGroups.length > 0) {
        let ok = true;
        for (const eg of extraGroups) {
          if (evalGroup(idx, start, end, eg).matched < eg.minMatches) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
      }

      const score = -r.matched + r.sumDist / r.matched - (r.sumW / r.matched) * 0.02;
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
    order.sort((a, b) => hScore[a]! - hScore[b]! || hIdx[a]! - hIdx[b]!);
    return order.map((k) => fileIds[hIdx[k]!]!);
  }

  // Full ranked candidate list (used when streaming into an extra SQL WHERE filter).
  let cap = 1024;
  let scores = new Float64Array(cap);
  let indices = new Int32Array(cap);
  let count = 0;

  for (let i = 0; i < nFiles; i++) {
    if (exclude?.size && exclude.has(fileIds[i]!)) continue;
    const start = offsets[i]!;
    const end = offsets[i + 1]!;
    if (start === end) continue;

    const r = evalGroup(idx, start, end, rankCompiled);
    if (r.matched < singleMinMatches) continue;
    if (extraGroups.length > 0) {
      let ok = true;
      for (const eg of extraGroups) {
        if (evalGroup(idx, start, end, eg).matched < eg.minMatches) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }

    if (count === cap) {
      cap *= 2;
      const ns = new Float64Array(cap);
      const ni = new Int32Array(cap);
      ns.set(scores);
      ni.set(indices);
      scores = ns;
      indices = ni;
    }
    scores[count] = -r.matched + r.sumDist / r.matched - (r.sumW / r.matched) * 0.02;
    indices[count] = i;
    count++;
  }

  const order = Array.from({ length: count }, (_, k) => k);
  order.sort((a, b) => scores[a]! - scores[b]! || indices[a]! - indices[b]!);
  return order.map((k) => fileIds[indices[k]!]!);
}
