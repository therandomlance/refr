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

/**
 * Scale factor mapping timeline pixel height onto the scrollable range *below*
 * the header. Returns 0 when the timeline itself fits within the viewport.
 */
export function timelineScrollScale(timelineHeight: number, viewportHeight: number, bottomPadding = 40): number {
  return timelineHeight > 0
    ? Math.max(0, timelineHeight + bottomPadding - viewportHeight) / timelineHeight
    : 0;
}

/** Map a container `scrollTop` to a timeline pixel offset (0 while inside the header). */
export function scrollTopToTimelineOffset(scrollTop: number, headerHeight: number, scrollScale: number): number {
  return scrollScale > 0 ? Math.max(0, scrollTop - headerHeight) / scrollScale : 0;
}

/** Map a timeline pixel offset to a container `scrollTop` for scrubber seeks. */
export function timelineOffsetToScrollTop({
  offset,
  headerHeight,
  scrollScale,
  timelineHeight,
  viewportHeight,
  bottomPadding = 40,
}: {
  offset: number;
  headerHeight: number;
  scrollScale: number;
  timelineHeight: number;
  viewportHeight: number;
  bottomPadding?: number;
}): number {
  if (offset <= 0) return 0;
  if (scrollScale > 0) return headerHeight + offset * scrollScale;
  const maxScroll = Math.max(0, headerHeight + timelineHeight + bottomPadding - viewportHeight);
  return Math.min(maxScroll, headerHeight + offset);
}

/**
 * Compute the restored `scrollTop` after a timeline geometry change, or `null`
 * when the user has not scrolled past the header into the timeline (e.g. at the
 * top of the page or interacting with the suggestions strip) so scroll stays put.
 */
export function restoreTimelineScrollTop({
  scrollTop,
  previousLayout,
  previousScale,
  previousHeaderHeight,
  layout,
  scale,
  headerHeight,
}: {
  scrollTop: number;
  previousLayout: TimelineLayout;
  previousScale: number;
  previousHeaderHeight: number;
  layout: TimelineLayout;
  scale: number;
  headerHeight: number;
}): number | null {
  if (scrollTop <= previousHeaderHeight || previousScale <= 0 || scale <= 0) return null;
  const position = timelinePosition(previousLayout, (scrollTop - previousHeaderHeight) / previousScale);
  if (!position) return null;
  return headerHeight + timelineOffset(layout, position) * scale;
}
