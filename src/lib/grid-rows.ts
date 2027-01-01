import type { FileSummary } from "refr/server/services/search";

export type HeaderSeg = { label: string; ids: string[]; width?: number };

export type GridRow =
  | { type: "header"; segs: HeaderSeg[] }
  | { type: "tiles"; files: FileSummary[]; height: number; groupSizes?: number[] };

/** Keep only the first occurrence of each file ID so paginated or shifting lists
 *  never emit duplicate React keys into the flat virtualized tile container. */
export function dedupeFiles(files: FileSummary[]): FileSummary[] {
  if (files.length < 2) return files;
  const seen = new Set<string>();
  let out: FileSummary[] | null = null;
  for (let i = 0; i < files.length; i++) {
    const f = files[i]!;
    if (seen.has(f.id)) {
      out ??= files.slice(0, i);
      continue;
    }
    seen.add(f.id);
    if (out) out.push(f);
  }
  return out ?? files;
}

export const SIZE_SCALE = { small: 1, medium: 1.5, large: 2.25 };
/** Scale factor range applied to rowH when sizing cropped square tiles on narrow screens (phones -> 960px). */
const NARROW_SQUARE_SCALE_MIN = 0.38;
const NARROW_SQUARE_SCALE_MAX = 0.62;

/** Gap between groups packed onto one row (bigger than the tile gap, for visibility). */
export const PACK_GAP = 16;
/** Padding around every thumb on desktop (per side). Tiles are laid out footprint = h*aspect + 2*PAD. */
export const PAD = 3;

/** Per-side tile padding: 0 on narrow mobile grids for tight spacing, PAD on desktop. */
export function tilePad(narrow = false): number {
  return narrow ? 0 : PAD;
}

/** Tighter inter-thumbnail gap in mobile mode. */
export function effectiveTileGap(gap: number, narrow = false): number {
  return narrow ? Math.min(gap, 2) : gap;
}

/** Total horizontal padding (left + right) inside the scroll container in square mode. */
export function squareEdgePad(narrow = false): number {
  return narrow ? 4 : 32;
}

/**
 * Column count and uniform square tile geometry for `width`.
 * `slotWidth` is the tile footprint (inner square `side` + `2 * pad`), quantized
 * to 0.25 px (exact in binary float) so `cols` tiles + `(cols - 1)` gaps fill
 * the full available width cleanly without horizontal overflow.
 */
export function squareMetrics(
  width: number,
  rowH: number,
  gap: number,
  narrow = false,
): { cols: number; side: number; slotWidth: number } {
  const pad = tilePad(narrow);
  const avail = Math.max(2 * pad + 1, width - squareEdgePad(narrow));
  const narrowScale = Math.min(
    NARROW_SQUARE_SCALE_MAX,
    Math.max(NARROW_SQUARE_SCALE_MIN, NARROW_SQUARE_SCALE_MIN + ((avail - 360) / 540) * (NARROW_SQUARE_SCALE_MAX - NARROW_SQUARE_SCALE_MIN)),
  );
  const target = narrow ? rowH * narrowScale : rowH;
  const minCols = narrow && avail >= 160 ? 2 : 1;
  const cols = Math.max(minCols, Math.round((avail + gap) / (target + 2 * pad + gap)));
  const rawSide = (avail - gap * (cols - 1)) / cols - 2 * pad;
  const side = Math.max(1, Math.floor(rawSide * 4) / 4);
  const slotWidth = side + 2 * pad;
  return { cols, side, slotWidth };
}

/** Fixed-height footprint; crop panoramas only when a single tile cannot fit (or force 1:1 when `square`). */
export function tileWidth(file: FileSummary, height: number, available: number, square = false, narrow = false): number {
  const pad = tilePad(narrow);
  const aspect = square ? 1 : file.width && file.height ? file.width / file.height : 1;
  return Math.min(height * aspect + 2 * pad, Math.max(2 * pad + 1, available));
}

export function groupLabel(mtime: number, grouping: "day" | "month" | "year"): string {
  const d = new Date(mtime);
  if (grouping === "year") return String(d.getFullYear());
  if (grouping === "month") return d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  // day grouping: include the year (drop the weekday) for dates outside the
  // current calendar year, so "Apr 11, 2024" is distinguishable from "Apr 11"
  if (d.getFullYear() !== new Date().getFullYear()) {
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

/** Numeric local-calendar keys; format labels only once per group. */
function groupKey(mtime: number, grouping: "day" | "month" | "year"): string {
  const d = new Date(mtime);
  if (grouping === "year") return String(d.getFullYear());
  if (grouping === "month") return `${d.getFullYear()}-${d.getMonth()}`;
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/**
 * Fixed-height horizontal rows. When grouping: a group that fits on one row at
 * natural height is packed with other fitting groups (PACK_GAP between groups,
 * header label over each group's segment); a group too wide for a row gets
 * wrapped rows of its own. Ungrouped: one continuous wrapped partition.
 */
export function buildRows({
  items,
  width,
  rowH,
  gap,
  grouping,
  doGrouping,
  square = false,
  narrow = false,
}: {
  items: FileSummary[];
  width: number;
  rowH: number;
  gap: number;
  grouping: "day" | "month" | "year";
  doGrouping: boolean;
  square?: boolean;
  narrow?: boolean;
}): GridRow[] {
  const pad = tilePad(narrow);
  const avail = square ? Math.max(2 * pad + 1, width - squareEdgePad(narrow)) : width - 36; // page padding
  const sq = square ? squareMetrics(width, rowH, gap, narrow) : null;
  const tileH = sq ? sq.side : rowH;
  const out: GridRow[] = [];
  const natWidth = (files: FileSummary[], h: number) =>
    sq
      ? files.length * sq.slotWidth + gap * (files.length - 1)
      : files.reduce((s, f) => s + tileWidth(f, h, avail, false, narrow), 0) + gap * (files.length - 1);

  // split into consecutive groups (single unlabeled group when not grouping)
  const groups: { label: string | null; files: FileSummary[] }[] = [];
  let lastKey: string | null = null;
  for (const f of items) {
    const g = doGrouping ? groupKey(f.mtime, grouping) : null;
    const last = groups[groups.length - 1];
    if (last && g === lastKey) {
      last.files.push(f);
    } else {
      groups.push({ label: g === null ? null : groupLabel(f.mtime, grouping), files: [f] });
      lastKey = g;
    }
  }

  /** Wrap before overflow; never stretch sparse or final rows. */
  const partition = (files: FileSummary[]) => {
    if (sq) {
      for (let i = 0; i < files.length; i += sq.cols) {
        out.push({ type: "tiles", files: files.slice(i, i + sq.cols), height: tileH });
      }
      return;
    }
    let cur: FileSummary[] = [];
    let sum = 0;
    const flush = () => {
      if (cur.length === 0) return;
      out.push({ type: "tiles", files: cur, height: tileH });
      cur = [];
      sum = 0;
    };
    for (const f of files) {
      const w = tileWidth(f, tileH, avail, false, narrow);
      if (cur.length && sum + gap + w > avail) flush();
      sum += (cur.length ? gap : 0) + w;
      cur.push(f);
    }
    flush();
  };

  let pack: { label: string; files: FileSummary[] }[] = [];
  let packW = 0;
  const flushPack = () => {
    if (pack.length === 0) return;
    out.push({
      type: "header",
      segs: pack.map((g) => ({ label: g.label, ids: g.files.map((f) => f.id), width: natWidth(g.files, tileH) })),
    });
    out.push({
      type: "tiles",
      files: pack.flatMap((g) => g.files),
      height: tileH,
      groupSizes: pack.map((g) => g.files.length),
    });
    pack = [];
    packW = 0;
  };

  // On narrow screens date headers get full width instead of packing side by side.
  const allowPack = doGrouping && !narrow;
  for (const g of groups) {
    const w = natWidth(g.files, tileH);
    if (!allowPack || w > avail) {
      flushPack();
      if (g.label !== null) out.push({ type: "header", segs: [{ label: g.label, ids: g.files.map((f) => f.id) }] });
      partition(g.files);
    } else if (packW + (pack.length > 0 ? PACK_GAP : 0) + w > avail) {
      flushPack();
      pack = [{ label: g.label!, files: g.files }];
      packW = w;
    } else {
      pack.push({ label: g.label!, files: g.files });
      packW += (pack.length > 1 ? PACK_GAP : 0) + w;
    }
  }
  flushPack();
  return out;
}
