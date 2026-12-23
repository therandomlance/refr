import { describe, expect, it } from "vitest";
import { db } from "refr/server/db";
import { tileTagBadges } from "refr/lib/tagging";
import { executeList, idsWhere, listByOrderedIds, timelineMonth } from "refr/server/services/fileQuery";
import { setTags } from "refr/server/services/tags";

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

describe("batched file summary tags", () => {
  it("embeds sorted tags directly in executeList, timelineMonth, and listByOrderedIds", async () => {
    const mtime = new Date(2025, 4, 15, 12, 0, 0);
    await db.file.upsert({ where: { id: "tt-1" }, create: { id: "tt-1", size: 1, mtime, mediaType: "image" }, update: {} });
    await db.file.upsert({ where: { id: "tt-2" }, create: { id: "tt-2", size: 1, mtime, mediaType: "image" }, update: {} });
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
