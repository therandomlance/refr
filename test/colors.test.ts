import { describe, expect, it } from "vitest";
import { db } from "refr/server/db";
import {
  analyzePalette,
  colorRamps,
  colorTemperature,
  contrastRatio,
  convexHull2d,
  harmonyColors,
  harmonyCompanions,
  hexToHsl,
  hexToOklab,
  hexToOklch,
  isNeutralColor,
  oklabDistSq,
  perceptualValue,
  rgbHueToRyb,
  rgbToOklab,
  rybHueToRgb,
  wcagRating,
  type Rgb,
} from "refr/lib/color";
import { buildAse, buildGpl, buildProcreateSwatches } from "refr/lib/palette-exports";
import { parseColorKeyword, parseValueKeyword } from "refr/lib/keywords";
import { dominantColorsForFiles, matchColorsInMemory, quantizeColors, rankColorsInMemory, removeColorsFromIndex, storeColors } from "refr/server/services/colors";
import { colorRankFromTokens, extractColorFilter, makeToken, tokensToWhere } from "refr/server/services/search";
import { executeList, resolveTokensWhere, timelineBuckets, timelineMonth } from "refr/server/services/fileQuery";
import { setTags } from "refr/server/services/tags";

describe("perceptual color math & harmonies", () => {
  it("converts sRGB to OKLab with expected monotonicity and distance", () => {
    const black = rgbToOklab(0, 0, 0);
    const white = rgbToOklab(255, 255, 255);
    const red = hexToOklab("#ff0000")!;
    const darkRed = hexToOklab("#cc1111")!;
    const blue = hexToOklab("#0033ff")!;

    expect(black.l).toBeCloseTo(0, 4);
    expect(white.l).toBeCloseTo(1, 4);
    expect(oklabDistSq(red, darkRed)).toBeLessThan(oklabDistSq(red, blue));
    expect(perceptualValue("#ffffff")).toBe(100);
    expect(perceptualValue("#000000")).toBe(0);
    expect(colorTemperature("#e05a47")).toBe("Warm");
    expect(colorTemperature("#2b6cb0")).toBe("Cool");
    expect(colorTemperature("#808080")).toBe("Neutral");
  });

  it("generates accurate hue rotations for harmonies", () => {
    // Pure red (hue 0) -> complementary cyan (hue 180)
    const comp = harmonyColors("#ff0000", "complementary");
    expect(comp).toHaveLength(1);
    expect(hexToHsl(comp[0]!)?.h).toBeCloseTo(180, 0);

    const triadic = harmonyColors("#ff0000", "triadic");
    expect(triadic).toHaveLength(2);
    expect(triadic.map((c) => Math.round(hexToHsl(c)!.h))).toEqual([120, 240]);

    const split = harmonyColors("#ff0000", "split");
    expect(split.map((c) => Math.round(hexToHsl(c)!.h))).toEqual([150, 210]);

    const analogous = harmonyColors("#ff0000", "analogous");
    expect(analogous.map((c) => Math.round(hexToHsl(c)!.h))).toEqual([330, 30]);

    expect(harmonyColors("#ff0000", "tetradic")).toHaveLength(3);
    expect(harmonyColors("#e05a47", "monochromatic").length).toBeGreaterThanOrEqual(2);
  });

  it("maps RGB and painter's RYB hues inversely and produces RYB complements", () => {
    for (const deg of [0, 15, 30, 45, 60, 90, 120, 180, 210, 240, 270, 315, 350]) {
      expect(rybHueToRgb(rgbHueToRyb(deg))).toBeCloseTo(deg, 5);
    }
    // RYB complements: Red(0)->Green(120 RGB), Orange(30)->Blue(240 RGB), Yellow(60)->Violet(270 RGB)
    const redCompRyb = harmonyColors("#ff0000", "complementary", "ryb");
    expect(hexToHsl(redCompRyb[0]!)?.h).toBeCloseTo(120, 0);
    const orangeCompRyb = harmonyColors("#ff8000", "complementary", "ryb");
    expect(hexToHsl(orangeCompRyb[0]!)?.h).toBeCloseTo(240, 0);
    const yellowCompRyb = harmonyColors("#ffff00", "complementary", "ryb");
    expect(hexToHsl(yellowCompRyb[0]!)?.h).toBeCloseTo(270, 0);

    // RYB triad of red is red + yellow + blue
    const rybTriad = harmonyCompanions("#ff0000", "triadic", "ryb");
    expect(rybTriad.map((c) => Math.round(hexToHsl(c.hex)!.h))).toEqual([60, 240]);
    expect(rybTriad[0]!.label).toContain("+120°");
    expect(isNeutralColor("#888888")).toBe(true);
    expect(isNeutralColor("#e05a47")).toBe(false);
  });

  it("computes OKLCH, WCAG contrast, painter ramps, convex hull, and palette analysis", () => {
    const oklch = hexToOklch("#ff0000")!;
    expect(oklch.l).toBeGreaterThan(0.5);
    expect(oklch.c).toBeGreaterThan(0.2);

    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 1);
    expect(wcagRating(contrastRatio("#000000", "#ffffff"))).toBe("AAA");
    expect(contrastRatio("#777777", "#777777")).toBeCloseTo(1, 5);
    expect(wcagRating(2.5)).toBe("Fail");
    expect(wcagRating(3.5)).toBe("AA Large");
    expect(wcagRating(5.0)).toBe("AA");

    const warmRamp = colorRamps("#c85a32", "ryb", "warm-light");
    const coolRamp = colorRamps("#c85a32", "ryb", "cool-light");
    expect(warmRamp.valueSteps).toHaveLength(7);
    expect(perceptualValue(warmRamp.valueSteps[0]!)).toBeLessThan(perceptualValue(warmRamp.valueSteps[6]!));
    expect(warmRamp.lightShadowSteps).toHaveLength(7);
    expect(warmRamp.lightShadowSteps[3]).toBe("#c85a32");
    expect(warmRamp.lightShadowSteps[0]).not.toBe(coolRamp.lightShadowSteps[0]);
    expect(warmRamp.toneSteps).toHaveLength(5);

    const achromatic = analyzePalette(["#888888", "#aaaaaa", "#cccccc"], "ryb");
    expect(achromatic.harmony.label).toBe("Achromatic");
    expect(achromatic.temperature.neutral).toBe(3);

    const compAnalysis = analyzePalette(["#d93829", "#2f9e44", "#222222", "#f5f5f5"], "ryb");
    expect(compAnalysis.harmony.label).toBe("Complementary");
    expect(compAnalysis.values.key).toBe("Full range");
    expect(compAnalysis.contrast.bestPair).not.toBeNull();
    expect(compAnalysis.contrast.bestPair!.ratio).toBeGreaterThan(10);

    // Close-value pair triggers a value collision warning
    const muddy = analyzePalette(["#c94a4a", "#4a8cc9"], "ryb");
    expect(muddy.values.collisions.length).toBeGreaterThanOrEqual(1);

    const hull = convexHull2d([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
      { x: 5, y: 5 },
    ]);
    expect(hull).toHaveLength(4);
  });
});

describe("art-app palette exporters", () => {
  const colors = ["#ff0000", "#0080ff", "#112233"];

  it("builds valid GIMP/Krita .gpl text", () => {
    const gpl = buildGpl("Warm & Cool", colors);
    expect(gpl).toContain("GIMP Palette\nName: Warm & Cool\nColumns: 3\n#");
    expect(gpl).toContain("255   0   0\t#FF0000");
    expect(gpl).toContain("  0 128 255\t#0080FF");
    expect(gpl).toContain(" 17  34  51\t#112233");
  });

  it("builds valid Adobe Swatch Exchange (.ase) binary", () => {
    const bytes = buildAse(colors);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Signature "ASEF" + v1.0 + 3 blocks
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("ASEF");
    expect(view.getUint16(4, false)).toBe(1);
    expect(view.getUint16(6, false)).toBe(0);
    expect(view.getUint32(8, false)).toBe(3);

    // First block: type 0x0001, name "#FF0000\0" (8 UTF-16BE code units), "RGB ", floats (1, 0, 0)
    expect(view.getUint16(12, false)).toBe(0x0001);
    const nameLen = view.getUint16(18, false);
    expect(nameLen).toBe(8);
    const spaceOff = 20 + nameLen * 2;
    expect(new TextDecoder().decode(bytes.slice(spaceOff, spaceOff + 4))).toBe("RGB ");
    expect(view.getFloat32(spaceOff + 4, false)).toBeCloseTo(1, 5);
    expect(view.getFloat32(spaceOff + 8, false)).toBeCloseTo(0, 5);
    expect(view.getFloat32(spaceOff + 12, false)).toBeCloseTo(0, 5);
  });

  it("builds valid Procreate .swatches ZIP containing Swatches.json", () => {
    const zip = buildProcreateSwatches("My Study", colors);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    // Local file header signature
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    const nameLen = view.getUint16(26, true);
    const size = view.getUint32(18, true);
    const fname = new TextDecoder().decode(zip.slice(30, 30 + nameLen));
    expect(fname).toBe("Swatches.json");

    const jsonText = new TextDecoder().decode(zip.slice(30 + nameLen, 30 + nameLen + size));
    const parsed = JSON.parse(jsonText) as [{ name: string; swatches: ({ hue: number; saturation: number; brightness: number; alpha: number; colorSpace: number } | null)[] }];
    expect(parsed[0].name).toBe("My Study");
    expect(parsed[0].swatches).toHaveLength(30);
    // #ff0000 -> H=0, S=1, B=1
    expect(parsed[0].swatches[0]).toMatchObject({ hue: 0, saturation: 1, brightness: 1, alpha: 1, colorSpace: 0 });
    expect(parsed[0].swatches[3]).toBeNull();
    // End-of-central-directory signature near end
    expect(view.getUint32(zip.length - 22, true)).toBe(0x06054b50);
  });
});

describe("color keyword parsing & SQL color search", () => {
  const ids = ["clr-red", "clr-orange", "clr-blue", "clr-red-blue"];

  it("parses single and multi-color color: keywords", () => {
    expect(parseColorKeyword("color:#E05A47")).toEqual(["#e05a47"]);
    expect(parseColorKeyword("color:f00,00f")).toEqual(["#ff0000", "#0000ff"]);
    expect(parseValueKeyword("color:#112233")).toEqual({ kind: "color", colors: ["#112233"] });
    expect(parseColorKeyword("color:nothex")).toBeNull();
    expect(parseColorKeyword("color:")).toBeNull();
  });

  it("quantizes pixels into weighted dominant swatches", () => {
    const pixels: Rgb[] = [
      ...Array.from({ length: 80 }, (): Rgb => [220, 40, 40]),
      ...Array.from({ length: 20 }, (): Rgb => [30, 120, 220]),
    ];
    const swatches = quantizeColors(pixels, 2);
    expect(swatches).toHaveLength(2);
    expect(swatches[0]!.weight).toBeCloseTo(0.8, 2);
    expect(swatches[1]!.weight).toBeCloseTo(0.2, 2);
    expect(swatches[0]!.hex).toBe("#dc2828");
    expect(swatches[1]!.hex).toBe("#1e78dc");
  });

  it("filters and ranks files by single color, exact color, negation, tag combo, and palette", async () => {
    const t0 = Date.now();
    const intByHash = new Map<string, number>();
    for (let i = 0; i < ids.length; i++) {
      const f = await db.file.create({
        data: { hash: ids[i]!, size: 100, mtime: new Date(t0 + i * 1000), mediaType: "image", width: 800, height: 600 },
      });
      intByHash.set(ids[i]!, f.id);
    }
    const swatch = (rank: number, hex: string, weight: number) => {
      const lab = hexToOklab(hex)!;
      return { rank, hex, l: lab.l, a: lab.a, b: lab.b, weight };
    };
    await storeColors("clr-red", [swatch(0, "#e03131", 0.9), swatch(1, "#222222", 0.1)]);
    await storeColors("clr-orange", [swatch(0, "#f76707", 0.9), swatch(1, "#222222", 0.1)]);
    await storeColors("clr-blue", [swatch(0, "#1c7ed6", 0.9), swatch(1, "#ffffff", 0.1)]);
    await storeColors("clr-red-blue", [swatch(0, "#e03131", 0.5), swatch(1, "#1c7ed6", 0.5)]);
    await setTags(["clr-red", "clr-blue"], ["color-test/study"], []);

    const run = async (tokens: ReturnType<typeof makeToken>[], sort: "date" | "similarity" = "similarity") => {
      const where = await resolveTokensWhere(tokens);
      const colorRank = colorRankFromTokens(tokens);
      const res = await executeList({ where, sort, colorRank, limit: 50 });
      return res.items.map((f) => f.id).filter((id) => ids.includes(id));
    };

    // Single red match: includes clr-red & clr-red-blue, excludes clr-blue
    const redMatches = await run([makeToken({ tag: "color:#e03131" })]);
    expect(redMatches).toContain("clr-red");
    expect(redMatches).toContain("clr-red-blue");
    expect(redMatches).not.toContain("clr-blue");
    // Higher pixel share of exact #e03131 ranks clr-red ahead of clr-red-blue
    expect(redMatches[0]).toBe("clr-red");

    // Exact match excludes shifted orange
    const exactRed = await run([makeToken({ tag: "color:#e03131", exact: true })]);
    expect(exactRed).toContain("clr-red");
    expect(exactRed).not.toContain("clr-orange");

    // Combines with tags
    const redStudy = await run([makeToken({ tag: "color:#e03131" }), makeToken({ tag: "color-test/study" })]);
    expect(redStudy).toEqual(["clr-red"]);

    // Negation excludes blue
    const redNoBlue = await run([makeToken({ tag: "color:#e03131" }), makeToken({ tag: "color:#1c7ed6", negate: true })]);
    expect(redNoBlue).toContain("clr-red");
    expect(redNoBlue).not.toContain("clr-red-blue");

    // Multi-color palette search (2 colors requires matching both) -> clr-red-blue only
    const paletteMatches = await run([makeToken({ tag: "color:#e03131,#1c7ed6" })]);
    expect(paletteMatches).toEqual(["clr-red-blue"]);

    // Pure in-memory top-K path (nonColorWhere: null) respects hidden duplicates, pagination, and fresh storeColors
    await db.fileMeta.upsert({
      where: { fileId: intByHash.get("clr-red-blue")! },
      create: { fileId: intByHash.get("clr-red-blue")!, duplicateOf: intByHash.get("clr-red")! },
      update: { duplicateOf: intByHash.get("clr-red")! },
    });
    const pureColorRank = colorRankFromTokens([makeToken({ tag: "color:#e03131" })]);
    const page1 = await executeList({ sort: "similarity", colorRank: pureColorRank, nonColorWhere: null, limit: 1 });
    expect(page1.items.map((f) => f.id)).toContain("clr-red");
    const pureAll = await executeList({ sort: "similarity", colorRank: pureColorRank, nonColorWhere: null, limit: 50 });
    expect(pureAll.items.map((f) => f.id).filter((id) => ids.includes(id))).not.toContain("clr-red-blue");
    await db.fileMeta.update({ where: { fileId: intByHash.get("clr-red-blue")! }, data: { duplicateOf: null } });

    // Date-sorted multi-color palette uses the single-pass SQL path cleanly
    const datePalette = await run([makeToken({ tag: "color:#e03131,#1c7ed6" })], "date");
    expect(datePalette).toEqual(["clr-red-blue"]);

    // dominantColorsForFiles works for both a single file and a multi-file selection
    expect(await dominantColorsForFiles(["clr-red"])).toEqual(["#e03131", "#222222"]);
    const multi = await dominantColorsForFiles(["clr-red", "clr-blue"], 2);
    expect(multi).toHaveLength(2);
    expect(multi.some((c) => oklabDistSq(hexToOklab(c)!, hexToOklab("#e03131")!) < 0.01)).toBe(true);
    expect(multi.some((c) => oklabDistSq(hexToOklab(c)!, hexToOklab("#1c7ed6")!) < 0.01)).toBe(true);
  });

  it("handles in-memory color filters for date/size sorts, timelines, OR/NOT colors, delta sync, and eviction", async () => {
    const baseIds = ["clr2-red", "clr2-blue", "clr2-green", "clr2-uncolored"];
    const jan = new Date(2025, 0, 15, 12, 0, 0);
    const feb = new Date(2025, 1, 15, 12, 0, 0);
    const mtimes = [jan, feb, feb, jan];
    for (let i = 0; i < baseIds.length; i++) {
      await db.file.create({
        data: { hash: baseIds[i]!, size: (i + 1) * 1000, mtime: mtimes[i]!, mediaType: "image", width: 800, height: 600 },
      });
    }
    const swatch = (rank: number, hex: string, weight: number) => {
      const lab = hexToOklab(hex)!;
      return { rank, hex, l: lab.l, a: lab.a, b: lab.b, weight };
    };
    await storeColors("clr2-red", [swatch(0, "#e03131", 1)]);
    await storeColors("clr2-blue", [swatch(0, "#1c7ed6", 1)]);
    await storeColors("clr2-green", [swatch(0, "#2f9e44", 1)]);
    await setTags(["clr2-red", "clr2-blue"], ["clr2/scope"], []);
    await setTags(baseIds, ["clr2/all"], []);

    const runFast = async (tokens: ReturnType<typeof makeToken>[], sort: "date" | "size" | "similarity" = "similarity") => {
      const extracted = extractColorFilter(tokens);
      const nonColorWhere = extracted
        ? (extracted.rest.length === 0 ? null : tokensToWhere(extracted.rest))
        : undefined;
      const colorRank = colorRankFromTokens(tokens);
      const res = await executeList({
        where: extracted ? undefined : tokensToWhere(tokens),
        nonColorWhere,
        colorFilter: extracted?.filter,
        sort,
        colorRank,
        limit: 50,
      });
      return res.items.map((f) => f.id).filter((id) => baseIds.includes(id));
    };

    // Pure OR color tokens evaluated fully in memory (rest is empty)
    const orTokens = [makeToken({ tag: "color:#e03131", or: true }), makeToken({ tag: "color:#2f9e44", or: true })];
    const orExtracted = extractColorFilter(orTokens)!;
    expect(orExtracted.rest).toEqual([]);
    const orRes = await runFast(orTokens, "similarity");
    expect(orRes).toContain("clr2-red");
    expect(orRes).toContain("clr2-green");
    expect(orRes).not.toContain("clr2-blue");

    // Date and size sorts routed through in-memory color filter
    const dateRes = await runFast(orTokens, "date");
    expect(dateRes).toEqual(["clr2-green", "clr2-red"]); // feb before jan
    const sizeRes = await runFast(orTokens, "size");
    expect(sizeRes).toEqual(["clr2-green", "clr2-red"]); // 3000 > 1000

    // Timeline buckets & month routed through in-memory color filter
    const scopedTokens = [...orTokens, makeToken({ tag: "clr2/scope" })];
    const scopedExt = extractColorFilter(scopedTokens)!;
    const scopedNonColor = tokensToWhere(scopedExt.rest);
    const buckets = await timelineBuckets(undefined, undefined, { colorFilter: scopedExt.filter, nonColorWhere: scopedNonColor });
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({ year: 2025, month: 1, count: 1 });
    const monthRes = await timelineMonth(undefined, { year: 2025, month: 1 }, { colorFilter: scopedExt.filter, nonColorWhere: scopedNonColor });
    expect(monthRes.items.map((f) => f.id)).toEqual(["clr2-red"]);

    // Negated-only color filter preserves files without FileColor rows (matches SQL NOT EXISTS)
    const negOnlyTokens = [makeToken({ tag: "color:#1c7ed6", negate: true })];
    const negMatch = await matchColorsInMemory(extractColorFilter(negOnlyTokens)!.filter);
    expect(negMatch.mode).toBe("exclude");
    expect(negMatch.ids).toContain("clr2-blue");
    const negDate = await runFast([...negOnlyTokens, makeToken({ tag: "clr2/all" })], "date");
    expect(negDate).toContain("clr2-uncolored");
    expect(negDate).toContain("clr2-red");
    expect(negDate).toContain("clr2-green");
    expect(negDate).not.toContain("clr2-blue");

    // Incremental delta sync: adding a new file + updating an existing file's swatches without full reload
    const addedId = "clr2-delta";
    const addedRow = await db.file.create({
      data: { hash: addedId, size: 500, mtime: feb, mediaType: "image", width: 800, height: 600 },
    });
    await storeColors(addedId, [swatch(0, "#e03131", 0.95)]);
    const afterAdd = await rankColorsInMemory({
      rankColors: ["#e03131"],
      rankRadius: 0.16,
      includeIds: new Set([...baseIds, addedId]),
      topK: 10,
    });
    expect(afterAdd).toContain(addedId);
    expect(afterAdd).toContain("clr2-red");

    // Updating clr2-green to red replaces old swatches cleanly via delta sync
    await storeColors("clr2-green", [swatch(0, "#e03131", 1)]);
    const afterUpdate = await rankColorsInMemory({
      rankColors: ["#e03131"],
      rankRadius: 0.16,
      includeIds: new Set(["clr2-green"]),
      topK: 10,
    });
    expect(afterUpdate).toEqual(["clr2-green"]);
    const noLongerGreen = await rankColorsInMemory({
      rankColors: ["#2f9e44"],
      rankRadius: 0.16,
      includeIds: new Set(["clr2-green"]),
      topK: 10,
    });
    expect(noLongerGreen).toEqual([]);

    // In-place eviction removes deleted file from index immediately
    await db.fileColor.deleteMany({ where: { fileId: addedRow.id } });
    removeColorsFromIndex([addedId]);
    const afterEvict = await rankColorsInMemory({
      rankColors: ["#e03131"],
      rankRadius: 0.16,
      includeIds: new Set([addedId]),
      topK: 10,
    });
    expect(afterEvict).toEqual([]);
  });
});
