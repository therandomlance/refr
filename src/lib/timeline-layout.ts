import { buildRows, squareMetrics, tilePad, type GridRow } from "./grid-rows";
import type { FileSummary } from "refr/server/services/search";
import type { TimelineBucket } from "./timeline";

type LayoutRow = GridRow | { type: "placeholder"; height: number };
export type TimelineRow = LayoutRow & { monthIndex: number };
export type TimelineLayout = ReturnType<typeof buildTimelineLayout>;
const HEADER_HEIGHT = 56; // 28px check button + 18px/10px header padding

export function timelineRowHeight(row: LayoutRow, gap: number, narrow = false): number {
  const pad = tilePad(narrow);
  return row.type === "header" ? HEADER_HEIGHT : row.type === "placeholder" ? row.height : row.height + 2 * pad + gap;
}

export function buildTimelineLayout({ buckets, months, partialMonths, width, rowH, gap, grouping, square = false, narrow = false }: {
  buckets: TimelineBucket[];
  months: (FileSummary[] | undefined)[];
  partialMonths?: boolean[];
  width: number;
  rowH: number;
  gap: number;
  grouping: "day" | "month" | "year";
  square?: boolean;
  narrow?: boolean;
}) {
  const pad = tilePad(narrow);
  const rows: TimelineRow[] = [];
  let top = 0;
  const sq = square ? squareMetrics(width, rowH, gap, narrow) : null;
  const perRow = sq ? sq.cols : Math.max(1, Math.floor((width - 36) / (rowH * 1.5 + 2 * pad + gap)));
  const estRowH = sq ? sq.side : rowH;
  const positions = buckets.map((bucket, monthIndex) => {
    const items = months[monthIndex];
    // ponytail: estimate unloaded rows at 3:2 aspect (exact grid geometry in square mode); replace on load.
    const yearContinuation = grouping === "year" && buckets[monthIndex - 1]?.year === bucket.year;
    const estimatedHeight = Math.ceil(bucket.count / perRow) * (estRowH + 2 * pad + gap)
      + (grouping === "day" ? Math.min(bucket.count, 31) : yearContinuation ? 0 : 1) * HEADER_HEIGHT;
    const monthRows: (GridRow | { type: "placeholder"; height: number })[] = items
      ? buildRows({ items, width, rowH, gap, grouping, doGrouping: true, square, narrow }).filter((row) => !yearContinuation || row.type !== "header")
      : [{ type: "placeholder", height: estimatedHeight }];
    if (grouping === "year" && !yearContinuation && monthRows[0]?.type === "header") {
      monthRows[0].segs[0]!.ids = months.flatMap((files, i) => buckets[i]?.year === bucket.year ? files?.map((f) => f.id) ?? [] : []);
    }
    if (items && partialMonths?.[monthIndex] && items.length < bucket.count) {
      monthRows.push({ type: "placeholder", height: Math.ceil(estimatedHeight * (bucket.count - items.length) / bucket.count) });
    }
    const height = monthRows.reduce((sum, row) => sum + timelineRowHeight(row, gap, narrow), 0);
    rows.push(...monthRows.map((row) => ({ ...row, monthIndex })));
    const position = { bucket, top, height };
    top += height;
    return position;
  });
  return { rows, positions, height: top };
}

/** Both directions use pixel geometry, never timestamp interpolation. */
export function timelinePosition(layout: TimelineLayout, offset: number) {
  const position = layout.positions.find((p) => offset < p.top + p.height) ?? layout.positions.at(-1);
  return position ? {
    year: position.bucket.year,
    month: position.bucket.month,
    fraction: position.height > 0 ? Math.max(0, Math.min(1, (offset - position.top) / position.height)) : 0,
  } : null;
}

export function timelineOffset(layout: TimelineLayout, position: { year: number; month: number; fraction: number }) {
  const month = layout.positions.find((p) => p.bucket.year === position.year && p.bucket.month === position.month);
  return month ? month.top + month.height * Math.max(0, Math.min(1, position.fraction)) : 0;
}
