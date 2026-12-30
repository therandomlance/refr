import { describe, expect, it } from "vitest";
import { db } from "refr/server/db";
import { layoutTileTags, tileTagBadges } from "refr/lib/tagging";
import { executeList, idsWhere, listByOrderedIds, timelineMonth } from "refr/server/services/fileQuery";
import { setTags } from "refr/server/services/tags";
import * as config from "refr/server/services/config";

describe("tileTagBadges", () => {
  it("drops the browsed tag and its ancestors, shows descendants relative to it", () => {
    const names = ["reference", "reference/figure", "reference/figure/arms", "nsfw", "artwork/fanart/warframe/loki"];
    expect(tileTagBadges(names, "reference/figure")).toEqual([
      { label: "arms", full: "reference/figure/arms" },
      { label: "nsfw", full: "nsfw" },
      { label: "…/warframe/loki", full: "artwork/fanart/warframe/loki" },
    ]);
  });
  it("without a context keeps every tag (shortened)", () => {
    expect(tileTagBadges(["a", "a/b/c"]).map((b) => b.label)).toEqual(["a", "…/b/c"]);
  });
  it("does not treat a name prefix as an ancestor", () => {
    expect(tileTagBadges(["ref", "reference/x"], "reference").map((b) => b.label)).toEqual(["ref", "x"]);
  });
  it("leafOnly reduces every tag to its bottom-level segment regardless of context", () => {
    const names = ["reference", "reference/figure", "reference/figure/arms/left", "nsfw", "artwork/fanart/warframe/loki"];
    expect(tileTagBadges(names, null, { leafOnly: true }).map((b) => b.label)).toEqual([
      "reference",
      "figure",
      "left",
      "nsfw",
      "loki",
    ]);
    expect(tileTagBadges(names, "reference/figure", { leafOnly: true }).map((b) => b.label)).toEqual([
      "left",
      "nsfw",
      "loki",
    ]);
  });
});

describe("layoutTileTags progressive tiers", () => {
  const owlHouse = [
    "fanart/the owl house/amity",
    "fanart/the owl house/luz",
    "rating/safe",
    "reference/tomboy",
  ];
  const marathon = [
    "fanart/marathon/assasin",
    "fanart/marathon/destroyer",
    "fanart/marathon/rook",
    "fanart/marathon/thief",
    "fanart/marathon/triage",
    "fanart/marathon/vandal",
  ];
  const pokemon = [
    "character/furry/bunny",
    "character/furry/canine",
    "fanart/pokemon/lopunny",
    "fanart/pokemon/lucario",
    "rating/safe",
  ];

  it("uses tier 1 (prefix-grouped compound pills, no overflow) by default when tags fit in 2 rows", () => {
    const res = layoutTileTags(owlHouse, null, { availableWidth: 220 });
    expect(res.tier).toBe(1);
    expect(res.overflowCount).toBe(0);
    expect(res.pills.map((p) => (p.prefix ? `${p.prefix}/${p.label}` : p.label))).toEqual([
      "the owl house/amity, luz",
      "rating/safe",
      "reference/tomboy",
    ]);
    expect(res.groups).toEqual([]);
  });

  it("packs pills across 2 rows before dropping prefixes when a wide middle pill would otherwise strand a short pill", () => {
    // At 190px, sequential order wraps furry/bunny, canine -> pokemon/lopunny, lucario -> rating/safe (3 rows),
    // while bin-packing pairs furry/bunny, canine + rating/safe on row 1 and pokemon/lopunny, lucario on row 2.
    const res = layoutTileTags(pokemon, null, { availableWidth: 190 });
    expect(res.tier).toBe(1);
    expect(res.overflowCount).toBe(0);
    expect(res.pills.map((p) => (p.prefix ? `${p.prefix}/${p.label}` : p.label))).toEqual([
      "furry/bunny, canine",
      "rating/safe",
      "pokemon/lopunny, lucario",
    ]);
  });

  it("steps to tier 2 (grouped pills, no prefix, no overflow) when tier 1 does not fit in 2 rows", () => {
    // At 125px, pokemon/lopunny, lucario doesn't fit with its prefix, so it drops prefixes cleanly in tier 2.
    const res = layoutTileTags(pokemon, null, { availableWidth: 125 });
    expect(res.tier).toBe(2);
    expect(res.overflowCount).toBe(0);
    expect(res.pills.every((p) => p.prefix === undefined)).toBe(true);
    expect(res.pills.map((p) => p.label)).toEqual(["bunny, canine", "safe", "lopunny, lucario"]);
    expect(res.groups.map((g) => g.parent)).toEqual(["character/furry", "fanart/pokemon", "rating"]);
  });

  it("steps to tier 3 (grouped pills, no prefix, with +N overflow) when even tier 2 cannot fit", () => {
    const res = layoutTileTags(marathon, null, { availableWidth: 168 });
    expect(res.tier).toBe(3);
    expect(res.pills.every((p) => p.prefix === undefined)).toBe(true);
    expect(res.overflowCount).toBeGreaterThan(0);
    expect(res.pills[res.pills.length - 1]).toMatchObject({
      label: `+${res.overflowCount}`,
      overflow: true,
    });
    const shownLeaves = res.pills
      .filter((p) => !p.overflow)
      .flatMap((p) => p.label.split(", "));
    expect(shownLeaves.length + res.overflowCount).toBe(marathon.length);
  });

  it("keeps flat tags as separate pills and groups only tags sharing the exact parent path", () => {
    const mixed = ["alpha", "beta", "a/foo/one", "b/foo/two", "a/foo/three"];
    const res = layoutTileTags(mixed, null, { availableWidth: 150 });
    const labels = res.pills.filter((p) => !p.overflow).map((p) => p.label);
    // alpha and beta must not be merged together; a/foo/* merges one+three, separate from b/foo/two
    expect(labels).toContain("alpha");
    expect(labels).toContain("beta");
    expect(labels).toContain("one, three");
    expect(labels).toContain("two");
  });

  it("preserves leafOnly on narrow/mobile viewports", () => {
    const res = layoutTileTags(marathon, null, { leafOnly: true, availableWidth: 120 });
    expect(res.tier).toBe(1);
    expect(res.groups).toEqual([]);
    expect(res.pills.map((p) => p.label)).toEqual(["assasin", "destroyer", "rook", "thief", "triage", "vandal"]);
  });

  it("hides blacklisted tags and their descendants from pills while keeping them in the hover panel", () => {
    // Blacklisting "rating" hides "rating/safe" (descendant), but does not match "rat/mouse" (name prefix).
    const tags = ["fanart/the owl house/amity", "rating/safe", "rat/mouse"];
    const res = layoutTileTags(tags, null, { availableWidth: 400, blacklist: ["rating"] });
    expect(res.tier).toBe(1);
    expect(res.hiddenCount).toBe(1);
    expect(res.pills.map((p) => (p.prefix ? `${p.prefix}/${p.label}` : p.label))).toEqual([
      "the owl house/amity",
      "rat/mouse",
    ]);
    // Hover panel groups are still populated even on Tier 1 so the blacklisted tag stays inspectable on hover.
    expect(res.groups).toEqual([
      { parent: "fanart/the owl house", items: [{ leaf: "amity", full: "fanart/the owl house/amity" }] },
      { parent: "rating", items: [{ leaf: "safe", full: "rating/safe", hidden: true }] },
      { parent: "rat", items: [{ leaf: "mouse", full: "rat/mouse" }] },
    ]);
  });

  it("returns no pills when every tag on a tile is blacklisted", () => {
    const res = layoutTileTags(["rating/safe", "rating"], null, { availableWidth: 300, blacklist: ["rating"] });
    expect(res.pills).toEqual([]);
    expect(res.hiddenCount).toBe(2);
  });

  it("filters blacklisted tags on narrow leafOnly thumbnails too", () => {
    const res = layoutTileTags(owlHouse, null, { leafOnly: true, availableWidth: 120, blacklist: ["rating"] });
    expect(res.pills.map((p) => p.label)).toEqual(["amity", "luz", "tomboy"]);
    expect(res.hiddenCount).toBe(1);
  });
});

describe("thumbnail tag config options", () => {
  it("defaults showThumbnailTags, thumbnailTagHoverPanel, and thumbnailTagExclude and persists changes", () => {
    const origShow = config.get().showThumbnailTags;
    const origHover = config.get().thumbnailTagHoverPanel;
    const origExclude = config.get().thumbnailTagExclude;
    try {
      expect(typeof origShow).toBe("boolean");
      expect(typeof origHover).toBe("boolean");
      expect(Array.isArray(origExclude)).toBe(true);
      config.patch({ showThumbnailTags: false, thumbnailTagHoverPanel: false, thumbnailTagExclude: ["Rating", "rating", "meta/wip"] });
      expect(config.get().showThumbnailTags).toBe(false);
      expect(config.get().thumbnailTagHoverPanel).toBe(false);
      expect(config.get().thumbnailTagExclude).toEqual(["meta/wip", "rating"]);
      config.patch({ showThumbnailTags: true, thumbnailTagHoverPanel: true, thumbnailTagExclude: [] });
      expect(config.get().showThumbnailTags).toBe(true);
      expect(config.get().thumbnailTagHoverPanel).toBe(true);
      expect(config.get().thumbnailTagExclude).toEqual([]);
    } finally {
      config.patch({ showThumbnailTags: origShow, thumbnailTagHoverPanel: origHover, thumbnailTagExclude: origExclude });
    }
  });
});

describe("batched file summary tags", () => {
  it("embeds sorted tags directly in executeList, timelineMonth, and listByOrderedIds", async () => {
    const mtime = new Date(2025, 4, 15, 12, 0, 0);
    await db.file.upsert({ where: { hash: "tt-1" }, create: { hash: "tt-1", size: 1, mtime, mediaType: "image" }, update: {} });
    await db.file.upsert({ where: { hash: "tt-2" }, create: { hash: "tt-2", size: 1, mtime, mediaType: "image" }, update: {} });
    await setTags(["tt-1"], ["tt/zeta", "tt/alpha"], []);

    const listRes = await executeList({ where: idsWhere(["tt-1", "tt-2"]), sort: "date" });
    expect(listRes.items.find((f) => f.id === "tt-1")?.tags).toEqual(["tt/alpha", "tt/zeta"]);
    expect(listRes.items.find((f) => f.id === "tt-2")?.tags).toEqual([]);

    const monthRes = await timelineMonth(idsWhere(["tt-1", "tt-2"]), { year: 2025, month: 5 });
    expect(monthRes.items.find((f) => f.id === "tt-1")?.tags).toEqual(["tt/alpha", "tt/zeta"]);
    expect(monthRes.items.find((f) => f.id === "tt-2")?.tags).toEqual([]);

    const ordered = await listByOrderedIds(["tt-2", "tt-1"]);
    expect(ordered.map((f) => ({ id: f.id, tags: f.tags }))).toEqual([
      { id: "tt-2", tags: [] },
      { id: "tt-1", tags: ["tt/alpha", "tt/zeta"] },
    ]);
  });
});
