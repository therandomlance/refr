import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { db } from "refr/server/db";
import { paths } from "refr/server/services/dataDir";
import { getRules, migrateTimelineHidden, saveRules, TagRulesInvalid } from "refr/server/services/tagRules";
import {
  applyRulesToExisting,
  clearHardExclusivityConflicts,
  countHardExclusivityConflicts,
  merge,
  rename,
  searchTags,
  setTags,
  undoTags,
} from "refr/server/services/tags";
import { scanNow } from "refr/server/services/scanner";
import { makeToken, resolveTagAliases } from "refr/server/services/search";
import { searchRouter } from "refr/server/api/routers/search";
import { mainTimelineWhere } from "refr/server/services/fileQuery";
import * as config from "refr/server/services/config";
import {
  addFolderImplication,
  addImplication,
  addTagToExclusivityRule,
  conflictingExclusiveTags,
  createExclusivityRuleId,
  expandImplications,
  groupAliasesByTarget,
  groupAllImplicationsByImplied,
  groupImplicationsByImplied,
  isExcludedByExclusivity,
  normalizeFolderPath,
  removeAliasTarget,
  removeExclusivityRule,
  removeFolderImplication,
  removeImplication,
  removeImpliedTarget,
  removeTagFromExclusivityRule,
  resolveAlias,
  resolveExplicitTagsBatch,
  rewriteRuleTags,
  sanitizeRules,
  setExclusivityMode,
  validateRules,
  type TagRules,
} from "refr/lib/tag-rules";
import { isUnder } from "refr/lib/tag-names";

// tag-rules.json is global to the shared test data dir: every test here leaves
// it removed so other suites' setTags calls see no rules.
const clearRules = () => fs.rmSync(paths.tagRules, { force: true });

const IDS = ["tr1", "tr2", "tr3", "tr4"];
async function tagsOf(fileHash: string): Promise<string[]> {
  const f = await db.file.findUnique({ where: { hash: fileHash }, select: { id: true } });
  if (!f) return [];
  const rows = await db.fileTag.findMany({ where: { fileId: f.id }, include: { tag: true } });
  return rows.map((r) => r.tag.name).sort();
}

const rules = (r: Partial<TagRules>): TagRules => sanitizeRules({ aliases: {}, implications: {}, folderImplications: {}, ...r });

describe("tag rules (pure)", () => {
  it("resolves aliases by longest prefix, one hop", () => {
    const r = rules({ aliases: { fig: "reference/figure", "fig/h": "reference/hands" } });
    expect(resolveAlias(r, "Fig")).toBe("reference/figure");
    expect(resolveAlias(r, "fig/arms")).toBe("reference/figure/arms");
    expect(resolveAlias(r, "fig/h/left")).toBe("reference/hands/left");
    expect(resolveAlias(r, "figure")).toBe("figure");
  });

  it("expands implications transitively and through ancestors", () => {
    const r = rules({ implications: { "artist/x": ["medium/digital"], "medium/digital": ["style/painterly"] } });
    expect(expandImplications(r, ["artist/x/sketch"]).sort()).toEqual(["medium/digital", "style/painterly"]);
    expect(expandImplications(r, ["artist/y"])).toEqual([]);
  });

  it("rejects loops, chains and hierarchy-redundant rules", () => {
    expect(validateRules(rules({ implications: { a: ["b"], b: ["a/x"] } }))).not.toEqual([]);
    expect(validateRules(rules({ aliases: { x: "y", y: "z" } }))).not.toEqual([]);
    expect(validateRules(rules({ aliases: { x: "x/y" } }))).not.toEqual([]);
    expect(validateRules(rules({ implications: { "a/b": ["a"] } }))).not.toEqual([]);
    expect(validateRules(rules({ aliases: { fig: "reference/figure" }, implications: { a: ["b"] } }))).toEqual([]);
  });

  it("rewrites alias chips in search tokens, leaving keywords and wildcards", () => {
    const r = rules({ aliases: { fig: "reference/figure" } });
    const out = resolveTagAliases(
      [makeToken({ tag: "fig/arms", negate: true }), makeToken({ tag: "fig*" }), makeToken({ tag: "tagged:no" }), makeToken({ tag: "suggest:fig" })],
      r,
    );
    expect(out.map((t) => t.tag)).toEqual(["reference/figure/arms", "fig*", "tagged:no", "suggest:reference/figure"]);
    expect(out[0]!.negate).toBe(true);
  });

  it("groups and mutates implications and aliases as many → one", () => {
    let r = rules({
      aliases: { fig: "reference/figure", f: "reference/figure", bg: "env/bg" },
      implications: {
        "artwork/fanart/zootopia": ["artwork/furry"],
        "artwork/fanart/beastars": ["artwork/furry", "medium/manga"],
      },
    });
    expect(groupImplicationsByImplied(r.implications)).toEqual([
      { implied: "artwork/furry", triggers: ["artwork/fanart/beastars", "artwork/fanart/zootopia"] },
      { implied: "medium/manga", triggers: ["artwork/fanart/beastars"] },
    ]);
    expect(groupAliasesByTarget(r.aliases)).toEqual([
      { target: "env/bg", shorthands: ["bg"] },
      { target: "reference/figure", shorthands: ["f", "fig"] },
    ]);

    r = addImplication(r, "artwork/fanart/bna", "artwork/furry");
    expect(groupImplicationsByImplied(r.implications)[0]!.triggers).toEqual([
      "artwork/fanart/beastars",
      "artwork/fanart/bna",
      "artwork/fanart/zootopia",
    ]);

    r = removeImplication(r, "artwork/fanart/zootopia", "artwork/furry");
    expect(r.implications["artwork/fanart/zootopia"]).toBeUndefined();

    r = removeImpliedTarget(r, "artwork/furry");
    expect(r.implications).toEqual({ "artwork/fanart/beastars": ["medium/manga"] });

    r = removeAliasTarget(r, "reference/figure");
    expect(r.aliases).toEqual({ bg: "env/bg" });
  });

  it("normalizes, validates, groups, and mutates folder implications", () => {
    expect(normalizeFolderPath(" path:refs/Poses/// ")).toBe("refs/Poses");
    expect(normalizeFolderPath("/mnt/art/hands/")).toBe("/mnt/art/hands");

    expect(
      validateRules(rules({ aliases: { fig: "reference/figure" }, folderImplications: { "refs/poses": ["fig"] } })),
    ).not.toEqual([]);
    expect(
      validateRules(rules({ aliases: { fig: "reference/figure" }, folderImplications: { "refs/poses": ["reference/figure"] } })),
    ).toEqual([]);

    let r = rules({
      implications: { "pose/dynamic": ["reference/figure"] },
      folderImplications: {
        "refs/figure/": ["reference/figure"],
        "refs/hands": ["study/hands"],
      },
    });
    expect(groupAllImplicationsByImplied(r.implications, r.folderImplications)).toEqual([
      { implied: "reference/figure", triggers: ["pose/dynamic"], folders: ["refs/figure"] },
      { implied: "study/hands", triggers: [], folders: ["refs/hands"] },
    ]);

    r = addFolderImplication(r, "photos/life-drawing/", "reference/figure");
    expect(groupAllImplicationsByImplied(r.implications, r.folderImplications)[0]!.folders).toEqual([
      "photos/life-drawing",
      "refs/figure",
    ]);

    r = removeFolderImplication(r, "refs/figure", "reference/figure");
    expect(r.folderImplications["refs/figure"]).toBeUndefined();

    // removeImpliedTarget removes both tag and folder triggers for that implied tag
    r = removeImpliedTarget(r, "reference/figure");
    expect(r.implications).toEqual({});
    expect(r.folderImplications).toEqual({ "refs/hands": ["study/hands"] });
  });

  it("sanitizes, validates, queries, and mutates mutual exclusivity rules", () => {
    // Sanitize normalizes, dedupes, sorts, drops empty sets, and deduplicates IDs
    const sanitized = sanitizeRules({
      exclusivities: [
        { id: "ex-1", mode: "hard", tags: ["Time/Night", "time/day", "time/day"] },
        { id: "ex-1", mode: "soft", tags: ["mood/calm", "mood/tense"] },
        { id: "empty", mode: "hard", tags: ["   "] },
      ],
    });
    expect(sanitized.exclusivities).toHaveLength(2);
    expect(sanitized.exclusivities[0]).toEqual({ id: "ex-1", mode: "hard", tags: ["time/day", "time/night"] });
    expect(sanitized.exclusivities[1]!.id).not.toBe("ex-1");
    expect(sanitized.exclusivities[1]!.mode).toBe("soft");

    // Validation catches aliases, parent/child overlap, and implication contradictions
    expect(
      validateRules(rules({ aliases: { fig: "ref/figure" }, exclusivities: [{ id: "e1", mode: "soft", tags: ["fig", "env"] }] })),
    ).not.toEqual([]);
    expect(
      validateRules(rules({ exclusivities: [{ id: "e1", mode: "hard", tags: ["time", "time/day"] }] })),
    ).not.toEqual([]);
    expect(
      validateRules(rules({
        implications: { "time/day": ["lighting/bright"] },
        exclusivities: [{ id: "e1", mode: "soft", tags: ["time/day", "lighting/bright"] }],
      })),
    ).not.toEqual([]);
    expect(
      validateRules(rules({
        implications: { "time/day/noon": ["time/night"] },
        exclusivities: [{ id: "e1", mode: "hard", tags: ["time/day", "time/night"] }],
      })),
    ).not.toEqual([]);

    // Overlapping sets (same tag in both a hard and soft rule) are valid
    const valid = rules({
      implications: { sunrise: ["time/day"] },
      exclusivities: [
        { id: "e1", mode: "hard", tags: ["time/day", "time/night"] },
        { id: "e2", mode: "soft", tags: ["time/day", "indoor"] },
      ],
    });
    expect(validateRules(valid)).toEqual([]);

    // Hierarchy matching: descendants trigger member; ancestors do not
    expect(conflictingExclusiveTags(valid, "time/day/noon")).toEqual(["indoor", "time/night"]);
    expect(conflictingExclusiveTags(valid, "time/day/noon", { mode: "hard" })).toEqual(["time/night"]);
    expect(conflictingExclusiveTags(valid, "time/day/noon", { mode: "soft" })).toEqual(["indoor"]);
    expect(conflictingExclusiveTags(valid, "time")).toEqual([]);
    expect(conflictingExclusiveTags(valid, "sunrise", { includeImplications: true })).toEqual(["indoor", "time/night"]);
    expect(isExcludedByExclusivity(valid, "time/night/midnight", ["time/day/noon"])).toBe(true);
    expect(isExcludedByExclusivity(valid, "sunrise", ["time/night"], { includeImplications: true })).toBe(true);
    expect(isExcludedByExclusivity(valid, "time", ["time/day"])).toBe(false);

    // Ordered batch resolution: later hard-exclusive tag wins, soft pairs survive
    expect(resolveExplicitTagsBatch(valid, ["time/day/noon", "indoor", "time/night"])).toEqual(["indoor", "time/night"]);
    expect(resolveExplicitTagsBatch(valid, ["time/day", "indoor"])).toEqual(["time/day", "indoor"]);

    // CRUD helpers
    let r = rules({});
    const id = createExclusivityRuleId(r);
    r = addTagToExclusivityRule(r, id, "Day", "soft");
    r = addTagToExclusivityRule(r, id, "Night", "soft");
    r = setExclusivityMode(r, id, "hard");
    expect(r.exclusivities).toEqual([{ id, mode: "hard", tags: ["day", "night"] }]);
    r = removeTagFromExclusivityRule(r, id, "day");
    expect(r.exclusivities).toEqual([{ id, mode: "hard", tags: ["night"] }]);
    r = removeExclusivityRule(r, id);
    expect(r.exclusivities).toEqual([]);
  });

  it("rewriteRuleTags keeps rules valid across hierarchy moves, cycles, alias chains, and exclusivity conflicts", () => {
    const renameMap = (from: string, to: string) => (name: string) =>
      isUnder(name, from) ? to + name.slice(from.length) : name;

    // 1. Standard prefix rename updates alias targets, implication keys/values, folder targets, and exclusivities
    const base = rules({
      aliases: { fig: "ref/figure", fpose: "ref/figure/pose" },
      implications: { "ref/figure/pose": ["study/anatomy"], "artist/a": ["ref/figure"] },
      folderImplications: { "refs/life": ["ref/figure"] },
      exclusivities: [{ id: "ex-1", mode: "hard", tags: ["ref/figure", "ref/landscape"] }],
    });
    const renamed = rewriteRuleTags(base, renameMap("ref", "reference"));
    expect(renamed).toEqual({
      aliases: { fig: "reference/figure", fpose: "reference/figure/pose" },
      implications: { "artist/a": ["reference/figure"], "reference/figure/pose": ["study/anatomy"] },
      folderImplications: { "refs/life": ["reference/figure"] },
      exclusivities: [{ id: "ex-1", mode: "hard", tags: ["reference/figure", "reference/landscape"] }],
    });
    expect(validateRules(renamed)).toEqual([]);

    // 2. Moving a trigger under its implied parent drops the now-redundant hierarchy implication
    const redundant = rewriteRuleTags(
      rules({ implications: { zootopia: ["artwork/furry", "medium/film"] } }),
      renameMap("zootopia", "artwork/furry/zootopia"),
    );
    expect(redundant.implications).toEqual({ "artwork/furry/zootopia": ["medium/film"] });
    expect(validateRules(redundant)).toEqual([]);

    // 3. Moving an implied tag under its trigger drops the invalid parent ⇒ child implication
    const parentToChild = rewriteRuleTags(
      rules({ implications: { furry: ["anthro"] } }),
      renameMap("anthro", "furry/anthro"),
    );
    expect(parentToChild.implications).toEqual({});
    expect(validateRules(parentToChild)).toEqual([]);

    // 4. Merging/renaming into an implication loop breaks the cycle
    const cycled = rewriteRuleTags(
      rules({ implications: { a: ["b"], c: ["a"] } }),
      renameMap("c", "b"),
    );
    expect(validateRules(cycled)).toEqual([]);
    expect(cycled.implications).toEqual({ a: ["b"] });

    // 5. Renaming an alias target inside its own alias source drops the degenerate alias
    const selfNestedAlias = rewriteRuleTags(
      rules({ aliases: { fig: "ref/figure" }, implications: { "ref/figure": ["study"] } }),
      renameMap("ref/figure", "fig/body"),
    );
    expect(selfNestedAlias.aliases).toEqual({});
    expect(selfNestedAlias.implications).toEqual({ "fig/body": ["study"] });
    expect(validateRules(selfNestedAlias)).toEqual([]);

    // 6. Renaming an alias target onto another alias collapses the chain instead of creating an invalid chain
    const chainedAlias = rewriteRuleTags(
      rules({ aliases: { a: "x", b: "y" }, implications: { x: ["z"] } }),
      renameMap("x", "b"),
    );
    expect(chainedAlias.aliases).toEqual({ a: "y", b: "y" });
    expect(chainedAlias.implications).toEqual({ y: ["z"] });
    expect(validateRules(chainedAlias)).toEqual([]);

    // 7. Renaming an implication trigger under a mutually exclusive peer drops the contradicting implication
    const exclConflict = rewriteRuleTags(
      rules({
        implications: { sunrise: ["time/day", "mood/warm"] },
        exclusivities: [{ id: "ex-1", mode: "hard", tags: ["time/day", "time/night"] }],
      }),
      renameMap("sunrise", "time/night/sunrise"),
    );
    expect(exclConflict.implications).toEqual({ "time/night/sunrise": ["mood/warm"] });
    expect(validateRules(exclConflict)).toEqual([]);
  });
});

describe("tag rules (applied)", () => {
  beforeAll(async () => {
    clearRules();
    for (const hash of IDS) await db.file.create({ data: { hash, size: 1, mtime: new Date(), mediaType: "image" } });
  });
  afterAll(clearRules);

  it("saveRules validates", () => {
    expect(() => saveRules(rules({ implications: { a: ["b"], b: ["a"] } }))).toThrow(TagRulesInvalid);
    expect(fs.existsSync(paths.tagRules)).toBe(false);
  });

  it("setTags resolves aliases and adds implied tags", async () => {
    saveRules(rules({
      aliases: { trfig: "trref/figure" },
      implications: { "trartist/x": ["trmedium/digital"], "trmedium/digital": ["trstyle/paint"] },
    }));
    await setTags(["tr1"], ["trfig/arms", "trartist/x/sketch"], []);
    expect(await tagsOf("tr1")).toEqual(["trartist/x/sketch", "trmedium/digital", "trref/figure/arms", "trstyle/paint"]);
  });

  it("implied tags skip files already carrying a descendant", async () => {
    await setTags(["tr2"], ["trmedium/digital/krita"], []);
    await setTags(["tr2"], ["trartist/x"], []);
    expect(await tagsOf("tr2")).toEqual(["trartist/x", "trmedium/digital/krita", "trstyle/paint"]);
  });

  it("search and autocomplete resolve aliases", async () => {
    const search = searchRouter.createCaller({ db, authed: true, headers: new Headers() });
    const res = await search.query({ tokens: [makeToken({ tag: "trfig" })], sort: "date" });
    expect(res.items.map((i) => i.id)).toEqual(["tr1"]);
    const rows = await searchTags("trfig");
    expect(rows[0]).toMatchObject({ name: "trref/figure", alias: "trfig" });
  });

  it("rename and merge rewrite rule references", async () => {
    await rename("trmedium", "trmed");
    expect(getRules().implications["trartist/x"]).toEqual(["trmed/digital"]);
    expect(getRules().implications["trmed/digital"]).toEqual(["trstyle/paint"]);
    // alias target also follows prefix renames and stays valid across back-to-back renames
    await rename("trref", "trreference");
    expect(getRules().aliases.trfig).toBe("trreference/figure");
    await rename("trreference/figure", "trreference/body");
    expect(getRules().aliases.trfig).toBe("trreference/body");
    expect(validateRules(getRules())).toEqual([]);
    await merge(["trstyle/paint"], "trstyle/painterly");
    expect(getRules().implications["trmed/digital"]).toEqual(["trstyle/painterly"]);
    expect(validateRules(getRules())).toEqual([]);
  });

  it("applyToExisting renames alias-named tags and backfills implications", async () => {
    clearRules();
    await setTags(["tr3"], ["trshort/a"], []);
    await setTags(["tr4"], ["trsrc/child"], []);
    saveRules(rules({ aliases: { trshort: "trlong" }, implications: { trsrc: ["trimplied"] } }));
    const result = await applyRulesToExisting();
    expect(result.renamedTags).toBe(1);
    expect(result.changedFiles).toBeGreaterThanOrEqual(1);
    expect(await tagsOf("tr3")).toEqual(["trlong/a"]);
    expect(await tagsOf("tr4")).toEqual(["trimplied", "trsrc/child"]);
    // idempotent
    expect(await applyRulesToExisting()).toEqual({ renamedTags: 0, changedFiles: 0 });
  });

  it("excluded tags leave the main timeline, follow aliases and renames, stay searchable", async () => {
    clearRules();
    // fixtures have no library paths: test only the tag half of the timeline filter
    const previous = config.get().libraries;
    config.patch({ libraries: [] });
    onTestFinished(() => { config.patch({ libraries: previous, timelineExclude: { tags: [] } }); });
    await setTags(["tr1"], ["trhide/sub"], []);
    const onTimeline = async () => {
      const where = mainTimelineWhere();
      const rows = await db.$queryRawUnsafe<{ id: string }[]>(
        `SELECT f.hash AS id FROM File f WHERE (${where?.text ?? "1=1"}) AND f.hash IN (${IDS.map(() => "?").join(",")}) ORDER BY f.hash`,
        ...(where?.params ?? []), ...IDS,
      );
      return rows.map((r) => r.id);
    };
    expect(await onTimeline()).toContain("tr1");
    config.patch({ timelineExclude: { tags: ["TRHIDE", "trhide"] } });
    expect(config.get().timelineExclude.tags).toEqual(["trhide"]);
    expect(await onTimeline()).toEqual(IDS.filter((id) => id !== "tr1"));
    const search = searchRouter.createCaller({ db, authed: true, headers: new Headers() });
    expect((await search.query({ tokens: [makeToken({ tag: "trhide" })] })).items.map((i) => i.id)).toEqual(["tr1"]);
    await rename("trhide", "trhidden");
    expect(config.get().timelineExclude.tags).toEqual(["trhidden"]);
    expect(await onTimeline()).not.toContain("tr1");
    // an excluded shorthand means its alias target
    config.patch({ timelineExclude: { tags: ["trsh"] } });
    expect(await onTimeline()).toContain("tr1");
    saveRules(rules({ aliases: { trsh: "trhidden" } }));
    expect(await onTimeline()).not.toContain("tr1");
    clearRules();
  });

  it("moves legacy timelineHidden tags from tag-rules.json into config", () => {
    onTestFinished(() => { clearRules(); config.patch({ timelineExclude: { tags: [] } }); });
    config.patch({ timelineExclude: { tags: ["trkeep"] } });
    fs.writeFileSync(paths.tagRules, JSON.stringify({ aliases: { trx: "try" }, implications: {}, timelineHidden: ["TRold"] }));
    migrateTimelineHidden();
    expect(config.get().timelineExclude.tags).toEqual(["trkeep", "trold"]);
    expect(JSON.parse(fs.readFileSync(paths.tagRules, "utf8"))).toEqual({
      aliases: { trx: "try" },
      implications: {},
      folderImplications: {},
      exclusivities: [],
    });
    migrateTimelineHidden(); // idempotent
    expect(config.get().timelineExclude.tags).toEqual(["trkeep", "trold"]);
  });

  it("applies folder implications on scan, on backfill, and across tag renames", async () => {
    const libDir = "/tmp/refr-vitest-folder-imp";
    const previousLibs = config.get().libraries;
    onTestFinished(() => {
      clearRules();
      config.patch({ libraries: previousLibs });
      fs.rmSync(libDir, { recursive: true, force: true });
    });

    fs.rmSync(libDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(libDir, "poses/dynamic"), { recursive: true });
    fs.mkdirSync(path.join(libDir, "poses2"), { recursive: true });
    fs.mkdirSync(path.join(libDir, "hands"), { recursive: true });

    const p1 = path.join(libDir, "poses/a.jpg");
    const p2 = path.join(libDir, "poses/dynamic/b.jpg");
    const pSibling = path.join(libDir, "poses2/c.jpg");
    const pHand = path.join(libDir, "hands/d.jpg");
    fs.writeFileSync(p1, "folder-imp-a");
    fs.writeFileSync(p2, "folder-imp-b");
    fs.writeFileSync(pSibling, "folder-imp-c");
    fs.writeFileSync(pHand, "folder-imp-d");
    const sha = (p: string) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    const id1 = sha(p1);
    const id2 = sha(p2);
    const idSibling = sha(pSibling);
    const idHand = sha(pHand);

    config.patch({ libraries: [...previousLibs, { path: libDir, alias: "fimp" }] });
    saveRules(rules({
      implications: { "trfolder/pose": ["trfolder/study"] },
      folderImplications: {
        "fimp/poses": ["trfolder/pose"],
      },
    }));

    // Scan auto-applies folder implications (including subfolders + transitive tag implications)
    // without matching sibling prefix folders (`poses2`)
    await scanNow();
    expect(await tagsOf(id1)).toEqual(["trfolder/pose", "trfolder/study"]);
    expect(await tagsOf(id2)).toEqual(["trfolder/pose", "trfolder/study"]);
    expect(await tagsOf(idSibling)).toEqual([]);
    expect(await tagsOf(idHand)).toEqual([]);

    // Manual untagging is respected on subsequent scans for already-known files
    await setTags([id1], [], ["trfolder/pose"]);
    expect(await tagsOf(id1)).toEqual(["trfolder/study"]);
    await scanNow();
    expect(await tagsOf(id1)).toEqual(["trfolder/study"]);

    // Adding a folder rule later + Apply to existing files backfills existing files,
    // skips files already carrying a descendant tag, and works with absolute paths too
    await setTags([idHand], ["trfolder/hands/left"], []);
    const pHand2 = path.join(libDir, "hands/e.jpg");
    fs.writeFileSync(pHand2, "folder-imp-e");
    const idHand2 = sha(pHand2);
    await scanNow(); // scanned before the hands rule exists
    expect(await tagsOf(idHand2)).toEqual([]);

    saveRules(rules({
      implications: { "trfolder/pose": ["trfolder/study"] },
      folderImplications: {
        "fimp/poses": ["trfolder/pose"],
        [path.join(libDir, "hands")]: ["trfolder/hands"],
      },
    }));
    const backfilled = await applyRulesToExisting();
    expect(backfilled.changedFiles).toBeGreaterThanOrEqual(2); // id1 (re-backfilled) and idHand2
    expect(await tagsOf(idHand2)).toEqual(["trfolder/hands"]);
    // idHand already had trfolder/hands/left — should not gain redundant parent trfolder/hands
    expect(await tagsOf(idHand)).toEqual(["trfolder/hands/left"]);
    // idempotent
    expect(await applyRulesToExisting()).toEqual({ renamedTags: 0, changedFiles: 0 });

    // Tag rename rewrites folderImplications targets too
    await rename("trfolder/hands", "trfolder/anatomy/hands");
    expect(getRules().folderImplications[path.join(libDir, "hands")]).toEqual(["trfolder/anatomy/hands"]);
  });

  it("enforces hard vs soft exclusivity on setTags, undo, rename/merge, backfill, and maintenance cleanup", async () => {
    const exIds = ["trex1", "trex2", "trex3", "trex4"];
    for (const hash of exIds) {
      await db.file.create({ data: { hash, size: 1, mtime: new Date(), mediaType: "image" } });
    }
    onTestFinished(async () => {
      clearRules();
      await db.file.deleteMany({ where: { hash: { in: exIds } } });
      await db.tag.deleteMany({ where: { name: { startsWith: "trex" } } });
    });

    // Seed pre-existing conflicts BEFORE creating the hard exclusivity rule
    clearRules();
    await setTags(["trex1"], ["trextime/day/noon", "trextime/night/midnight", "trexkeep"], []);
    await setTags(["trex2"], ["trexmood/happy", "trexmood/sad"], []);
    await setTags(["trex3"], ["trextime/day/morning", "trextime/day/noon"], []); // same member -> NOT a conflict

    saveRules(rules({
      implications: { trexsunrise: ["trextime/day"] },
      exclusivities: [
        { id: "hard-time", mode: "hard", tags: ["trextime/day", "trextime/night"] },
        { id: "soft-mood", mode: "soft", tags: ["trexmood/happy", "trexmood/sad"] },
      ],
    }));

    // Maintenance count detects only trex1 (hard conflict with 2 tags), ignoring soft rule (trex2) & same-member (trex3)
    expect(await countHardExclusivityConflicts()).toEqual({ links: 2, files: 1 });

    // Maintenance cleanup removes ALL conflicting tags from trex1, leaving unrelated tag intact
    const cleaned = await clearHardExclusivityConflicts();
    expect(cleaned).toEqual({ removed: 2, files: 1 });
    expect(await tagsOf("trex1")).toEqual(["trexkeep"]);
    expect(await tagsOf("trex2")).toEqual(["trexmood/happy", "trexmood/sad"]);
    expect(await tagsOf("trex3")).toEqual(["trextime/day/morning", "trextime/day/noon"]);
    expect(await countHardExclusivityConflicts()).toEqual({ links: 0, files: 0 });

    // Hard exclusivity overwrites present conflicting tag (including descendants) on manual add, and undo restores it
    await setTags(["trex4"], ["trextime/day/noon", "trexkeep"], []);
    const { changes } = await setTags(["trex4"], ["trextime/night"], []);
    expect(await tagsOf("trex4")).toEqual(["trexkeep", "trextime/night"]);
    expect(changes).toEqual([
      { fileId: "trex4", before: ["trexkeep", "trextime/day/noon"], after: ["trexkeep", "trextime/night"] },
    ]);
    await undoTags(changes);
    expect(await tagsOf("trex4")).toEqual(["trexkeep", "trextime/day/noon"]);

    // Implied tag from manual add also overwrites hard-conflicting tag
    await setTags(["trex4"], ["trextime/night"], []);
    await setTags(["trex4"], ["trexsunrise"], []);
    expect(await tagsOf("trex4")).toEqual(["trexkeep", "trexsunrise", "trextime/day"]);

    // Soft exclusivity allows adding both tags manually
    await setTags(["trex4"], ["trexmood/happy"], []);
    await setTags(["trex4"], ["trexmood/sad"], []);
    expect(await tagsOf("trex4")).toEqual(["trexkeep", "trexmood/happy", "trexmood/sad", "trexsunrise", "trextime/day"]);

    // Backfill (applyRulesToExisting) skips an implied tag if the file already has a hard-conflicting tag
    clearRules();
    await setTags(["trex1"], ["trextrig", "trextime/night"], []);
    saveRules(rules({
      implications: { trextrig: ["trextime/day"] },
      exclusivities: [
        { id: "hard-time", mode: "hard", tags: ["trextime/day", "trextime/night"] },
      ],
    }));
    await applyRulesToExisting();
    expect(await tagsOf("trex1")).toEqual(["trexkeep", "trextime/night", "trextrig"]);

    // Rename & merge rewrite exclusivity members
    await rename("trextime/day", "trextime/daylight");
    expect(getRules().exclusivities[0]!.tags).toEqual(["trextime/daylight", "trextime/night"]);
    await merge(["trextime/night"], "trextime/evening");
    expect(getRules().exclusivities[0]!.tags).toEqual(["trextime/daylight", "trextime/evening"]);
  });
});
