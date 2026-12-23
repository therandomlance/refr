import { expect, it } from "vitest";
import {
  buildTimelineLayout,
  restoreTimelineScrollTop,
  scrollTopToTimelineOffset,
  timelineOffset,
  timelineOffsetToScrollTop,
  timelinePosition,
  timelineRowHeight,
  timelineScrollScale,
} from "refr/lib/timeline-layout";
import type { FileSummary } from "refr/server/services/search";

const buckets = [3, 2, 1].map((month) => ({ year: 2025, month, count: 600, minMtime: 0, maxMtime: 0 }));
const images = (month: number): FileSummary[] => Array.from({ length: 600 }, (_, i) => ({
  id: `${month}-${i}`, mediaType: "image", width: 100, height: 100, duration: null,
  mtime: new Date(2025, month - 1, 15).getTime(), // all 600 share a timestamp
}));
const options = { buckets, width: 1200, rowH: 200, gap: 4, grouping: "month" as const };

it("seeks anywhere in a dense/tied month and preserves the date/fraction when placeholders load", () => {
  const unloaded = buildTimelineLayout({ ...options, months: [] });
  const loaded = buildTimelineLayout({ ...options, months: [images(3), images(2)] });
  const target = { year: 2025, month: 2, fraction: 0.63 };
  const before = timelinePosition(unloaded, timelineOffset(unloaded, target))!;
  const after = timelinePosition(loaded, timelineOffset(loaded, before))!;
  expect(after.year).toBe(target.year);
  expect(after.month).toBe(target.month);
  expect(after.fraction).toBeCloseTo(target.fraction);
  expect(loaded.rows.filter((r) => r.type === "tiles").flatMap((r) => r.type === "tiles" ? r.files : [])).toHaveLength(1200);
  expect(loaded.rows.reduce((sum, row) => sum + timelineRowHeight(row, options.gap), 0)).toBe(loaded.height);
  expect(timelinePosition(loaded, loaded.height)).toEqual({ year: 2025, month: 1, fraction: 1 });
  expect(timelinePosition(loaded, -100)?.fraction).toBe(0);
  expect(timelinePosition(buildTimelineLayout({ ...options, buckets: [], months: [] }), 0)).toBeNull();
});

it("keeps one year header and includes all loaded files of the year in its selection", () => {
  const layout = buildTimelineLayout({ ...options, grouping: "year", months: [images(3), images(2), images(1)] });
  const headers = layout.rows.filter((r) => r.type === "header");
  expect(headers).toHaveLength(1);
  expect(headers[0]?.type === "header" && headers[0].segs[0]?.ids).toHaveLength(1800);
});

it.each(["day", "month", "year"] as const)("reserves the unloaded remainder after a first-page preview (%s)", (grouping) => {
  const month = images(3);
  const partial = buildTimelineLayout({ ...options, grouping, months: [month.slice(0, 200)], partialMonths: [true] });
  const prefix = partial.rows.filter((r) => r.monthIndex === 0);
  expect(prefix.flatMap((r) => r.type === "tiles" ? r.files : [])).toEqual(month.slice(0, 200));
  const tail = prefix.at(-1)!;
  expect(tail.type).toBe("placeholder");
  expect(timelineRowHeight(tail, options.gap)).toBeGreaterThan(0);
  expect(partial.positions[1]!.top).toBe(prefix.reduce((sum, r) => sum + timelineRowHeight(r, options.gap), 0));
  const target = { year: 2025, month: 3, fraction: 0.75 };
  expect(timelinePosition(partial, timelineOffset(partial, target))?.fraction).toBeCloseTo(0.75);

  const loaded = buildTimelineLayout({ ...options, grouping, months: [month], partialMonths: [false] });
  expect(loaded.rows.filter((r) => r.monthIndex === 0).some((r) => r.type === "placeholder")).toBe(false);
  expect(loaded.rows.flatMap((r) => r.type === "tiles" ? r.files : [])).toEqual(month);
});

it.each([false, true])("computes exact square timeline layout and seek mapping (narrow=%s)", (narrow) => {
  const width = narrow ? 390 : 1200;
  const opts = { ...options, width, rowH: 300, gap: 6, square: true, narrow };
  const unloaded = buildTimelineLayout({ ...opts, months: [] });
  const loaded = buildTimelineLayout({ ...opts, months: [images(3), images(2), images(1)] });
  // Square mode knows exact column count + row height for month grouping, so unloaded matches loaded.
  expect(unloaded.height).toBe(loaded.height);
  const target = { year: 2025, month: 2, fraction: 0.42 };
  const mapped = timelinePosition(loaded, timelineOffset(unloaded, target))!;
  expect(mapped.year).toBe(2025);
  expect(mapped.month).toBe(2);
  expect(mapped.fraction).toBeCloseTo(0.42);
});

it("does not jump scroll when recent images update the top of the timeline while at top or inside the header", () => {
  const viewportHeight = 900;
  const headerHeight = 600;
  const dayOptions = { width: 1200, rowH: 200, gap: 4, grouping: "day" as const };
  const file = (id: string, year: number, month: number, day: number): FileSummary => ({
    id, mediaType: "image", width: 200, height: 200, duration: null,
    mtime: new Date(year, month - 1, day, 12).getTime(),
  });

  // Case 1: accepting a recent image into the current newest month adds a new day row
  const beforeSameMonth = buildTimelineLayout({
    ...dayOptions,
    buckets: [
      { year: 2026, month: 12, count: 1, minMtime: 0, maxMtime: 0 },
      { year: 2026, month: 11, count: 60, minMtime: 0, maxMtime: 0 },
    ],
    months: [[file("d1", 2026, 12, 20)], undefined],
  });
  const afterSameMonth = buildTimelineLayout({
    ...dayOptions,
    buckets: [
      { year: 2026, month: 12, count: 2, minMtime: 0, maxMtime: 0 },
      { year: 2026, month: 11, count: 60, minMtime: 0, maxMtime: 0 },
    ],
    months: [[file("d2", 2026, 12, 23), file("d1", 2026, 12, 20)], undefined],
  });
  const prevScale = timelineScrollScale(beforeSameMonth.height, viewportHeight);
  const nextScale = timelineScrollScale(afterSameMonth.height, viewportHeight);
  expect(prevScale).toBeGreaterThan(0);
  expect(nextScale).toBeGreaterThan(0);

  // Scrolled partway into the suggestions header: scroll must stay untouched
  expect(restoreTimelineScrollTop({
    scrollTop: 320,
    previousLayout: beforeSameMonth,
    previousScale: prevScale,
    previousHeaderHeight: headerHeight,
    layout: afterSameMonth,
    scale: nextScale,
    headerHeight,
  })).toBeNull();

  // Case 2: accepting a recent image creates a brand-new newest month while at scrollTop = 0
  const afterNewMonth = buildTimelineLayout({
    ...dayOptions,
    buckets: [
      { year: 2027, month: 1, count: 1, minMtime: 0, maxMtime: 0 },
      { year: 2026, month: 12, count: 1, minMtime: 0, maxMtime: 0 },
      { year: 2026, month: 11, count: 60, minMtime: 0, maxMtime: 0 },
    ],
    months: [[file("new-m", 2027, 1, 2)], [file("d1", 2026, 12, 20)], undefined],
  });
  const newMonthScale = timelineScrollScale(afterNewMonth.height, viewportHeight);
  expect(restoreTimelineScrollTop({
    scrollTop: 0,
    previousLayout: beforeSameMonth,
    previousScale: prevScale,
    previousHeaderHeight: 0,
    layout: afterNewMonth,
    scale: newMonthScale,
    headerHeight: 0,
  })).toBeNull();
  expect(restoreTimelineScrollTop({
    scrollTop: 250,
    previousLayout: beforeSameMonth,
    previousScale: prevScale,
    previousHeaderHeight: headerHeight,
    layout: afterNewMonth,
    scale: newMonthScale,
    headerHeight,
  })).toBeNull();
});

it("maps scrubber seeks and scroll restoration below the header accurately", () => {
  const viewportHeight = 900;
  const headerHeight = 600;
  const unloaded = buildTimelineLayout({ ...options, months: [] });
  const loaded = buildTimelineLayout({ ...options, months: [images(3), images(2)] });
  const unloadedScale = timelineScrollScale(unloaded.height, viewportHeight);
  const loadedScale = timelineScrollScale(loaded.height, viewportHeight);

  // Inside header -> offset 0; seeking to offset 0 scrolls all the way to top (0)
  expect(scrollTopToTimelineOffset(0, headerHeight, unloadedScale)).toBe(0);
  expect(scrollTopToTimelineOffset(450, headerHeight, unloadedScale)).toBe(0);
  expect(timelineOffsetToScrollTop({
    offset: 0,
    headerHeight,
    scrollScale: unloadedScale,
    timelineHeight: unloaded.height,
    viewportHeight,
  })).toBe(0);

  // Seeking into month 2 lands past the header and round-trips back to the same month/fraction
  const target = { year: 2025, month: 2, fraction: 0.63 };
  const seekScroll = timelineOffsetToScrollTop({
    offset: timelineOffset(unloaded, target),
    headerHeight,
    scrollScale: unloadedScale,
    timelineHeight: unloaded.height,
    viewportHeight,
  });
  expect(seekScroll).toBeGreaterThan(headerHeight);
  const beforePos = timelinePosition(unloaded, scrollTopToTimelineOffset(seekScroll, headerHeight, unloadedScale))!;
  expect(beforePos.year).toBe(2025);
  expect(beforePos.month).toBe(2);
  expect(beforePos.fraction).toBeCloseTo(0.63);

  // Loading months restores the exact month/fraction below the header
  const restoredScroll = restoreTimelineScrollTop({
    scrollTop: seekScroll,
    previousLayout: unloaded,
    previousScale: unloadedScale,
    previousHeaderHeight: headerHeight,
    layout: loaded,
    scale: loadedScale,
    headerHeight,
  });
  expect(restoredScroll).not.toBeNull();
  const afterPos = timelinePosition(loaded, scrollTopToTimelineOffset(restoredScroll!, headerHeight, loadedScale))!;
  expect(afterPos.year).toBe(2025);
  expect(afterPos.month).toBe(2);
  expect(afterPos.fraction).toBeCloseTo(0.63);

  // Seeking to the end reaches maxScroll exactly
  const endScroll = timelineOffsetToScrollTop({
    offset: loaded.height,
    headerHeight,
    scrollScale: loadedScale,
    timelineHeight: loaded.height,
    viewportHeight,
  });
  expect(endScroll).toBeCloseTo(headerHeight + loaded.height + 40 - viewportHeight);
});
