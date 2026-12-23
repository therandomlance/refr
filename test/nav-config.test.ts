import { describe, expect, it } from "vitest";
import {
  DEFAULT_NAV_CONFIG,
  firstVisibleNavHref,
  NAV_PAGE_IDS,
  normalizeNavConfig,
  reorderNavPage,
  resolveAllNavPages,
  resolveVisibleNavPages,
} from "refr/lib/nav";
import * as config from "refr/server/services/config";

describe("nav configuration", () => {
  it("normalizes partial/duplicate orders and never hides settings", () => {
    const normalized = normalizeNavConfig({
      order: ["boards", "boards", "unknown", "queue"],
      hidden: ["duplicates", "settings", "duplicates", "bogus"],
    });
    expect(normalized.order.slice(0, 2)).toEqual(["boards", "queue"]);
    expect(normalized.order).toHaveLength(NAV_PAGE_IDS.length);
    expect(new Set(normalized.order).size).toBe(NAV_PAGE_IDS.length);
    expect(normalized.hidden).toEqual(["duplicates"]);
  });

  it("reorders pages and resolves visible pages and default landing href", () => {
    const reordered = reorderNavPage(DEFAULT_NAV_CONFIG.order, 3, 0);
    expect(reordered[0]).toBe("boards");
    const visible = resolveVisibleNavPages({ order: reordered, hidden: ["boards", "palettes"] });
    expect(visible.map((p) => p.id)).not.toContain("boards");
    expect(visible.map((p) => p.id)).not.toContain("palettes");
    expect(firstVisibleNavHref({ order: reordered, hidden: ["boards"] })).toBe("/search");
    expect(firstVisibleNavHref({ order: reordered, hidden: [] })).toBe("/boards");
    expect(resolveAllNavPages({ order: reordered, hidden: ["palettes"] }).find((p) => p.id === "palettes")?.hidden).toBe(true);
  });

  it("persists nav order and hidden pages in config.yaml", () => {
    const prev = config.get().nav;
    try {
      const updated = config.patch({
        nav: {
          order: ["browse", "search", "boards", "queue", "palettes", "sessions", "duplicates", "settings"],
          hidden: ["duplicates", "sessions"],
        },
      });
      expect(updated.nav.order.slice(0, 3)).toEqual(["browse", "search", "boards"]);
      expect(updated.nav.hidden).toEqual(["duplicates", "sessions"]);
    } finally {
      config.patch({ nav: prev });
    }
  });
});
