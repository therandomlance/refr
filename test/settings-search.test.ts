import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { db } from "refr/server/db";
import * as config from "refr/server/services/config";
import { ruleCoverage, setTags } from "refr/server/services/tags";
import { getCatalogStats } from "refr/server/services/stats";
import { buildArchiveTimeline, buildTagStatTree, formatBytes } from "refr/lib/stats";
import {
  SETTINGS_SECTIONS,
  filterSettingsSections,
  resolveSettingsHash,
  splitHighlightSegments,
} from "refr/lib/settings-search";

describe("settings search & highlighting", () => {
  it("returns all sections when query is empty", () => {
    const results = filterSettingsSections("   ");
    expect(results.map((r) => r.section.id)).toEqual(SETTINGS_SECTIONS.map((s) => s.id));
    expect(results.every((r) => r.matchCount === 0)).toBe(true);
  });

  it("matches static content inside sections (labels, descriptions, options, buttons)", () => {
    expect(filterSettingsSections("cropped").map((r) => r.section.id)).toEqual(["appearance"]);
    expect(filterSettingsSections("vanished").map((r) => r.section.id)).toEqual(["backup"]);
    expect(filterSettingsSections("template").map((r) => r.section.id)).toEqual(["workflow"]);
    expect(filterSettingsSections("password").map((r) => r.section.id)).toEqual(["security"]);
    expect(filterSettingsSections("jsonl").map((r) => r.section.id)).toEqual(["backup"]);
    expect(filterSettingsSections("unclustered").map((r) => r.section.id)).toEqual(["ml"]);

    // Cross-section query finds every section containing static text for "nightly"
    const nightlyIds = filterSettingsSections("nightly").map((r) => r.section.id);
    expect(nightlyIds).toEqual(expect.arrayContaining(["libraries", "ml", "backup"]));
  });

  it("requires all space-separated search terms to match within a section", () => {
    expect(filterSettingsSections("folder implications").map((r) => r.section.id)).toEqual(["stats", "tags"]);
    expect(filterSettingsSections("shorthand prefix").map((r) => r.section.id)).toEqual(["tags"]);
    expect(filterSettingsSections("mutually exclusive").map((r) => r.section.id)).toEqual(["tags"]);
    expect(filterSettingsSections("hard exclusivity conflicts").map((r) => r.section.id)).toEqual(["backup"]);
    expect(filterSettingsSections("exclusivity negative training").map((r) => r.section.id)).toEqual(["ml"]);
    expect(filterSettingsSections("blacklisted tags").map((r) => r.section.id)).toEqual(["ml"]);
    expect(filterSettingsSections("tag only children").map((r) => r.section.id)).toEqual(["ml"]);
    expect(filterSettingsSections("send-to overwritten").map((r) => r.section.id)).toEqual(["workflow"]);
    expect(filterSettingsSections("password thumbnails")).toEqual([]);
  });

  it("splits text into highlight segments case-insensitively and escapes regex syntax", () => {
    expect(splitHighlightSegments("Semantic search (CLIP)", "clip")).toEqual([
      { text: "Semantic search (", match: false },
      { text: "CLIP", match: true },
      { text: ")", match: false },
    ]);

    expect(splitHighlightSegments("Semantic search (CLIP)", "(clip)")).toEqual([
      { text: "Semantic search ", match: false },
      { text: "(CLIP)", match: true },
    ]);

    expect(splitHighlightSegments("Default thumbnail size", "thumb size")).toEqual([
      { text: "Default ", match: false },
      { text: "thumb", match: true },
      { text: "nail ", match: false },
      { text: "size", match: true },
    ]);

    expect(splitHighlightSegments("Plain text", "")).toEqual([{ text: "Plain text", match: false }]);
  });

  it("resolves legacy and direct settings hash deep links", () => {
    expect(resolveSettingsHash("#services")).toEqual({ section: "ml", anchorId: undefined });
    expect(resolveSettingsHash("#clip")).toEqual({ section: "ml", anchorId: undefined });
    expect(resolveSettingsHash("#workspace")).toEqual({ section: "appearance", anchorId: undefined });
    expect(resolveSettingsHash("#maintenance")).toEqual({ section: "backup", anchorId: "maintenance" });
    expect(resolveSettingsHash("#sessions")).toEqual({ section: "workflow", anchorId: "sessions" });
    expect(resolveSettingsHash("#stats")).toEqual({ section: "stats", anchorId: undefined });
    expect(resolveSettingsHash("#tags")).toEqual({ section: "tags", anchorId: undefined });
    expect(resolveSettingsHash("")).toEqual({ section: "libraries" });
    expect(resolveSettingsHash("#unknown")).toEqual({ section: "libraries", anchorId: undefined });
  });

  it("finds static terms on the Stats page", () => {
    expect(filterSettingsSections("archive timeline").map((r) => r.section.id)).toEqual(["stats"]);
    expect(filterSettingsSections("curated metadata").map((r) => r.section.id)).toEqual(["stats"]);
    expect(filterSettingsSections("thumbnail cache").map((r) => r.section.id)).toEqual(["stats", "backup"]);
    expect(filterSettingsSections("folder matches").map((r) => r.section.id)).toEqual(["stats"]);
    expect(filterSettingsSections("tab order").map((r) => r.section.id)).toEqual(["navigation"]);
    expect(filterSettingsSections("export tags (json)").map((r) => r.section.id)).toEqual(["backup"]);

    const mlMeta = SETTINGS_SECTIONS.find((s) => s.id === "ml");
    expect(mlMeta?.label).toBe("CLIP");
    expect(mlMeta?.title).toBe("Semantic Search, Suggestions, and Grouping (CLIP)");
    expect(filterSettingsSections("maintenance").map((r) => r.section.id)).toEqual(["ml", "backup"]);
    expect(filterSettingsSections("suggestions grouping").map((r) => r.section.id)).toEqual(["ml"]);
  });
});

describe("stats helpers & catalog stats", () => {
  it("builds a sorted hierarchical tag tree and archive timeline", () => {
    const tree = buildTagStatTree([
      { name: "ref", count: 10 },
      { name: "ref/hands", count: 6 },
      { name: "ref/hands/left", count: 2 },
      { name: "ref/head", count: 4 },
      { name: "env", count: 12 },
    ]);
    expect(tree.map((n) => n.name)).toEqual(["env", "ref"]);
    expect(tree[1]?.children.map((n) => n.name)).toEqual(["ref/hands", "ref/head"]);
    expect(tree[1]?.children[0]?.children.map((n) => n.name)).toEqual(["ref/hands/left"]);

    const timeline = buildArchiveTimeline([
      { ym: "2024-03", count: 5 },
      { ym: "2024-01", count: 2 },
      { ym: "2023-12", count: 9 },
      { ym: "invalid", count: 99 },
    ]);
    expect(timeline).toHaveLength(2);
    expect(timeline[0]?.year).toBe(2023);
    expect(timeline[0]?.count).toBe(9);
    expect(timeline[0]?.months[11]).toBe(9);
    expect(timeline[1]?.year).toBe(2024);
    expect(timeline[1]?.count).toBe(7);
    expect(timeline[1]?.months[0]).toBe(2);
    expect(timeline[1]?.months[2]).toBe(5);

    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.50 KB");
    expect(formatBytes(18.4 * 1024 * 1024)).toBe("18.4 MB");
  });
});

describe("tag rule coverage", () => {
  const IDS = ["rcov1", "rcov2", "rcov3"];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "refr-rcov-"));
  const subA = path.join(root, "hands");
  const subNested = path.join(subA, "left");
  const prevLibraries = config.get().libraries;

  beforeAll(async () => {
    fs.mkdirSync(subNested, { recursive: true });
    const byHash = new Map<string, number>();
    for (const hash of IDS) {
      const f = await db.file.upsert({
        where: { hash },
        create: { hash, mediaType: "image", size: 1, mtime: new Date(1000) },
        update: {},
      });
      byHash.set(hash, f.id);
    }
    const intIds = IDS.map((h) => byHash.get(h)!);
    await db.filePath.deleteMany({ where: { fileId: { in: intIds } } });
    await db.filePath.createMany({
      data: [
        { fileId: byHash.get("rcov1")!, path: path.join(subA, "a.png"), size: 1, mtime: new Date(1000) },
        { fileId: byHash.get("rcov2")!, path: path.join(subNested, "b.png"), size: 1, mtime: new Date(1000) },
        { fileId: byHash.get("rcov3")!, path: path.join(root, "other", "c.png"), size: 1, mtime: new Date(1000) },
      ],
    });
    await setTags(["rcov1"], ["rcov-test/hands"], []);
    await setTags(["rcov2"], ["rcov-test/hands/fingers"], []);
  });

  afterAll(async () => {
    config.patch({ libraries: prevLibraries });
    await db.file.deleteMany({ where: { hash: { in: IDS } } });
    await db.tag.deleteMany({ where: { name: { startsWith: "rcov-test" } } });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("counts direct + descendant tagged files and deduplicated folder matches", async () => {
    config.patch({ libraries: [...prevLibraries, { path: root, alias: "rcovlib" }] });
    onTestFinished(() => {
      config.patch({ libraries: prevLibraries });
    });

    const cov = await ruleCoverage("rcov-test/hands", ["rcovlib/hands", "rcovlib/hands/left", "missing/folder"]);
    expect(cov.taggedFiles).toBe(2);
    expect(cov.folderMatches).toBe(2);

    const noFolderCov = await ruleCoverage("rcov-test/hands/fingers", []);
    expect(noFolderCov.taggedFiles).toBe(1);
    expect(noFolderCov.folderMatches).toBe(0);

    const stats = await getCatalogStats();
    const libStat = stats.libraries.find((l) => l.alias === "rcovlib");
    expect(libStat).toBeDefined();
    expect(libStat?.files).toBe(3);
    expect(libStat?.taggedFiles).toBe(2);
    expect(stats.media.totalFiles).toBeGreaterThanOrEqual(3);
    expect(stats.formats.some((f) => f.label === "PNG" && f.count >= 3)).toBe(true);
  });
});
