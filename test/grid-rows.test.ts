import { describe, expect, it, vi } from "vitest";
import { buildRows, squareEdgePad, squareMetrics, tileWidth, PACK_GAP, PAD, type GridRow } from "refr/lib/grid-rows";
import type { FileSummary } from "refr/server/services/search";

const DAY = 24 * 3600 * 1000;
const d0 = Date.UTC(2026, 0, 5, 12); // midday UTC: same local day in every tz

function img(id: string, mtime: number, w = 1000, h = 1000): FileSummary {
  return { id, mediaType: "image", width: w, height: h, duration: null, mtime };
}

function tiles(rows: GridRow[]) {
  return rows.filter((r): r is Extract<GridRow, { type: "tiles" }> => r.type === "tiles");
}
function headers(rows: GridRow[]) {
  return rows.filter((r): r is Extract<GridRow, { type: "header" }> => r.type === "header");
}

const OPTS = { width: 1200, rowH: 200, gap: 4, grouping: "day" as const };

it.each([false, true])("closes review gaps at fixed height (grouping=%s) and restores on undo", (doGrouping) => {
  const items = [img("a", d0), img("b", d0), img("c", d0), img("d", d0), img("e", d0 + DAY)];
  const options = { ...OPTS, width: 460, items, doGrouping };
  const original = buildRows(options);
  const hidden = new Set(["b", "e"]);
  const remaining = buildRows({ ...options, items: items.filter((file) => !hidden.has(file.id)) });
  expect(tiles(remaining).map((row) => row.files.map((file) => file.id))).toEqual([["a", "c"], ["d"]]);
  expect(tiles(remaining).every((row) => row.height === OPTS.rowH)).toBe(true);
  expect(headers(remaining).flatMap((row) => row.segs.flatMap((seg) => seg.ids))).not.toContain("e");
  expect(buildRows({ ...options, items: [] })).toEqual([]);
  expect(buildRows(options)).toEqual(original);
});

it("wraps mixed aspect ratios without overflow or stretching the last row", () => {
  const items = [img("portrait", d0, 500, 1000), img("square", d0), img("panorama", d0, 10000, 1000), img("unknown", d0, 0, 0)];
  const rows = tiles(buildRows({ ...OPTS, width: 460, items, doGrouping: false }));
  expect(rows.map((row) => row.files.map((file) => file.id))).toEqual([["portrait", "square"], ["panorama"], ["unknown"]]);
  for (const row of rows) {
    expect(row.height).toBe(OPTS.rowH);
    const footprint = row.files.reduce((sum, file) => sum + tileWidth(file, row.height, 424), 0) + OPTS.gap * (row.files.length - 1);
    expect(footprint).toBeLessThanOrEqual(424);
  }
});

describe("buildRows", () => {
  it("packs multiple small groups onto one row with per-group header segments", () => {
    // 3 days × 2 square images: footprint 416 each (2*(200+6)+4), two fit per 1164px row
    const items = [
      img("a1", d0), img("a2", d0),
      img("b1", d0 + DAY), img("b2", d0 + DAY),
      img("c1", d0 + 2 * DAY), img("c2", d0 + 2 * DAY),
    ];
    const rows = buildRows({ ...OPTS, items, doGrouping: true });
    const hs = headers(rows);
    const ts = tiles(rows);
    expect(hs).toHaveLength(2);
    expect(hs[0]!.segs).toHaveLength(2); // one segment per packed group
    expect(hs[0]!.segs[0]!.ids).toEqual(["a1", "a2"]);
    expect(hs[0]!.segs[1]!.ids).toEqual(["b1", "b2"]);
    expect(hs[1]!.segs).toHaveLength(1);
    expect(hs[1]!.segs[0]!.ids).toEqual(["c1", "c2"]);
    // segment widths match the group's footprint so labels sit over their tiles
    expect(hs[0]!.segs[0]!.width).toBe(2 * (200 + 2 * PAD) + 4);
    expect(ts).toHaveLength(2);
    expect(ts[0]!.groupSizes).toEqual([2, 2]);
    expect(ts[0]!.height).toBe(200); // natural height, not stretched
    expect(ts[1]!.groupSizes).toEqual([2]);
  });

  it("day labels are 'Mon, Jan 5' style (no year)", () => {
    const rows = buildRows({ ...OPTS, items: [img("a", d0)], doGrouping: true });
    const label = headers(rows)[0]!.segs[0]!.label;
    expect(label).toContain("Jan 5");
    expect(label).not.toContain("2026");
  });

  it("same day-label different year stays separate groups", () => {
    const items = [img("a", d0), img("b", d0 + 365 * DAY)];
    const rows = buildRows({ ...OPTS, items, doGrouping: true });
    // both fit one row easily, but they're different days → two segments
    expect(headers(rows)[0]!.segs).toHaveLength(2);
  });

  it("formats month headers once per group, including across years", () => {
    const format = vi.spyOn(Date.prototype, "toLocaleDateString");
    try {
      const items = [
        ...Array.from({ length: 1000 }, (_, i) => img(`a${i}`, new Date(2026, 0, 5, 12).getTime())),
        img("previous-year", new Date(2025, 0, 5, 12).getTime()),
      ];
      const rows = buildRows({ ...OPTS, grouping: "month", items, doGrouping: true });
      expect(headers(rows).flatMap((row) => row.segs).map((s) => s.ids.length)).toEqual([1000, 1]);
      expect(format).toHaveBeenCalledTimes(2);
    } finally { format.mockRestore(); }
  });

  it("gives a too-wide group its own fixed-height rows", () => {
    const items = Array.from({ length: 20 }, (_, i) => img(`f${i}`, d0));
    const rows = buildRows({ ...OPTS, items, doGrouping: true });
    const hs = headers(rows);
    const ts = tiles(rows);
    expect(hs).toHaveLength(1);
    expect(hs[0]!.segs).toHaveLength(1);
    expect(hs[0]!.segs[0]!.ids).toHaveLength(20);
    expect(ts.length).toBeGreaterThan(1);
    expect(ts.every((t) => t.groupSizes === undefined)).toBe(true);
    expect(ts.every((t) => t.height === OPTS.rowH)).toBe(true);
  });

  it("ungrouped: no headers, single fixed-height partition", () => {
    const items = [img("a", d0), img("b", d0 + DAY), img("c", d0 + 2 * DAY)];
    const rows = buildRows({ ...OPTS, items, doGrouping: false });
    expect(headers(rows)).toHaveLength(0);
    const ts = tiles(rows);
    expect(ts).toHaveLength(1);
    expect(ts[0]!.files.map((f) => f.id)).toEqual(["a", "b", "c"]);
  });

  it("a group exactly filling a row is not packed with a neighbor", () => {
    // 5 squares = 5*206+16 = 1046; adding another group (206) + PACK_GAP exceeds 1164
    const items = [
      ...Array.from({ length: 5 }, (_, i) => img(`a${i}`, d0)),
      img("b1", d0 + DAY),
    ];
    const rows = buildRows({ ...OPTS, items, doGrouping: true });
    const ts = tiles(rows);
    expect(ts).toHaveLength(2);
    expect(ts[0]!.groupSizes).toEqual([5]);
    expect(ts[1]!.groupSizes).toEqual([1]);
    expect(PACK_GAP).toBeGreaterThan(4); // gap wider than tile gap
  });

  it("square mode crops mixed aspect ratios into uniform square rows filling width without overflow", () => {
    const items = [
      img("portrait", d0, 500, 1000),
      img("wide", d0, 3000, 1000),
      img("panorama", d0, 10000, 1000),
      img("unknown", d0, 0, 0),
      img("tall", d0, 400, 1600),
      img("sq", d0, 1000, 1000),
      img("extra", d0, 1600, 900),
    ];
    const m = squareMetrics(OPTS.width, OPTS.rowH, OPTS.gap, false);
    const avail = OPTS.width - squareEdgePad(false);
    const rows = tiles(buildRows({ ...OPTS, items, doGrouping: false, square: true }));
    expect(m.cols).toBeGreaterThanOrEqual(4);
    expect(m.slotWidth).toBe(m.side + 2 * PAD);
    const rowWidth = m.cols * m.slotWidth + (m.cols - 1) * OPTS.gap;
    expect(rowWidth).toBeLessThanOrEqual(avail);
    expect(avail - rowWidth).toBeLessThan(m.cols * 0.25 + 0.01);
    expect(rows.map((r) => r.files.length)).toEqual([m.cols, items.length - m.cols]);
    for (const row of rows) {
      expect(row.height).toBe(m.side);
      for (const file of row.files) {
        expect(tileWidth(file, row.height, avail, true)).toBe(m.slotWidth);
      }
    }
  });

  it("narrow square mode scales to fill the full window width based on thumb size and keeps full-width date headers", () => {
    const items = [
      img("a1", d0, 2000, 1000),
      img("b1", d0 + DAY, 500, 1000),
      img("b2", d0 + DAY, 1000, 1000),
      img("b3", d0 + DAY, 4000, 1000),
      img("b4", d0 + DAY, 1000, 1000),
    ];
    // 375px phone with overlaid timeline scrubber and tight mobile edge padding
    const avail375 = 375 - squareEdgePad(true);
    const small = squareMetrics(375, 200, 6, true);
    const medium = squareMetrics(375, 300, 6, true);
    const large = squareMetrics(375, 450, 6, true);
    expect(small.cols).toBeGreaterThan(medium.cols);
    expect(medium.cols).toBeGreaterThan(large.cols);
    expect(medium.cols).toBe(3);
    for (const m of [small, medium, large]) {
      const rowWidth = m.cols * m.slotWidth + (m.cols - 1) * 6;
      expect(rowWidth).toBeLessThanOrEqual(avail375);
      expect(avail375 - rowWidth).toBeLessThan(m.cols * 0.25 + 0.01);
    }

    // wider narrow viewport (e.g. 960px) scales up smoothly
    const avail960 = 960 - squareEdgePad(true);
    const wideNarrow = squareMetrics(960, 300, 6, true);
    expect(wideNarrow.cols).toBeGreaterThanOrEqual(4);
    expect(wideNarrow.side).toBeGreaterThan(medium.side);
    const wideRowWidth = wideNarrow.cols * wideNarrow.slotWidth + (wideNarrow.cols - 1) * 6;
    expect(wideRowWidth).toBeLessThanOrEqual(avail960);
    expect(avail960 - wideRowWidth).toBeLessThan(wideNarrow.cols * 0.25 + 0.01);

    const rows = buildRows({ width: 375, rowH: 300, gap: 6, grouping: "day", items, doGrouping: true, square: true, narrow: true });
    const hs = headers(rows);
    const ts = tiles(rows);
    // narrow never packs distinct days onto one row so date headers stay full width
    expect(hs).toHaveLength(2);
    expect(hs.every((h) => h.segs.length === 1 && h.segs[0]!.width === undefined)).toBe(true);
    expect(ts.map((r) => r.files.map((f) => f.id))).toEqual([["a1"], ["b1", "b2", "b3"], ["b4"]]);
    expect(ts.every((r) => r.height === medium.side && r.groupSizes === undefined)).toBe(true);
  });
});
