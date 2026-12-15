import { describe, expect, it } from "vitest";
import { db } from "refr/server/db";
import {
  colorTemperature,
  harmonyColors,
  hexToHsl,
  hexToOklab,
  oklabDistSq,
  perceptualValue,
  rgbToOklab,
  type Rgb,
} from "refr/lib/color";
import { buildAse, buildGpl, buildProcreateSwatches } from "refr/lib/palette-exports";
import { parseColorKeyword, parseValueKeyword } from "refr/lib/keywords";
import { dominantColorsForFiles, quantizeColors, storeColors } from "refr/server/services/colors";
import { colorRankFromTokens, makeToken, tokensToWhere } from "refr/server/services/search";
import { executeList } from "refr/server/services/fileQuery";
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
    for (let i = 0; i < ids.length; i++) {
      await db.file.create({
        data: { id: ids[i]!, size: 100, mtime: new Date(t0 + i * 1000), mediaType: "image", width: 800, height: 600 },
      });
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
      const where = tokensToWhere(tokens);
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
      where: { fileId: "clr-red-blue" },
      create: { fileId: "clr-red-blue", duplicateOf: "clr-red" },
      update: { duplicateOf: "clr-red" },
    });
    const pureColorRank = colorRankFromTokens([makeToken({ tag: "color:#e03131" })]);
    const page1 = await executeList({ sort: "similarity", colorRank: pureColorRank, nonColorWhere: null, limit: 1 });
    expect(page1.items.map((f) => f.id)).toContain("clr-red");
    const pureAll = await executeList({ sort: "similarity", colorRank: pureColorRank, nonColorWhere: null, limit: 50 });
    expect(pureAll.items.map((f) => f.id).filter((id) => ids.includes(id))).not.toContain("clr-red-blue");
    await db.fileMeta.update({ where: { fileId: "clr-red-blue" }, data: { duplicateOf: null } });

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
});
