/**
 * Perceptual color math (sRGB ↔ OKLab, HSL, HSB) and color-wheel harmonies.
 * Pure, dependency-free, client- and server-safe.
 */

export type Rgb = [number, number, number];
export type Oklab = { l: number; a: number; b: number };
export type Oklch = { l: number; c: number; h: number }; // l in [0..1], c >= 0, h in [0..360)
export type Hsl = { h: number; s: number; l: number }; // h in [0..360), s & l in [0..1]
export type Hsb = { h: number; s: number; b: number }; // h, s, b in [0..1]
export type WheelMode = "ryb" | "rgb";

export function normDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

export function hexToRgb(hex: string): Rgb | null {
  const v = hex.trim().replace(/^#/, "").toLowerCase();
  const full = /^[0-9a-f]{3}$/.test(v)
    ? [...v].map((c) => c + c).join("")
    : /^[0-9a-f]{6}$/.test(v)
      ? v
      : null;
  if (!full) return null;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(r: number, g: number, b: number): string {
  const h = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

function srgbToLinear(c: number): number {
  const x = c / 255;
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

/** Björn Ottosson's OKLab conversion from sRGB [0..255]. L in [0..1], a/b ~ [-0.4..0.4]. */
export function rgbToOklab(r: number, g: number, b: number): Oklab {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  return {
    l: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  };
}

export function hexToOklab(hex: string): Oklab | null {
  const rgb = hexToRgb(hex);
  return rgb ? rgbToOklab(rgb[0], rgb[1], rgb[2]) : null;
}

export function oklabDistSq(x: Oklab, y: Oklab): number {
  const dl = x.l - y.l;
  const da = x.a - y.a;
  const db = x.b - y.b;
  return dl * dl + da * da + db * db;
}

export function rgbToHsl(r: number, g: number, b: number): Hsl {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (d > 1e-6) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
    else if (max === gn) h = ((bn - rn) / d + 2) * 60;
    else h = ((rn - gn) / d + 4) * 60;
  }
  return { h: ((h % 360) + 360) % 360, s, l };
}

export function hslToRgb(h: number, s: number, l: number): Rgb {
  const hn = (((h % 360) + 360) % 360) / 360;
  const sn = Math.max(0, Math.min(1, s));
  const ln = Math.max(0, Math.min(1, l));
  if (sn <= 1e-6) {
    const v = Math.round(ln * 255);
    return [v, v, v];
  }
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  const hue2rgb = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [
    Math.round(hue2rgb(hn + 1 / 3) * 255),
    Math.round(hue2rgb(hn) * 255),
    Math.round(hue2rgb(hn - 1 / 3) * 255),
  ];
}

export function hexToHsl(hex: string): Hsl | null {
  const rgb = hexToRgb(hex);
  return rgb ? rgbToHsl(rgb[0], rgb[1], rgb[2]) : null;
}

export function hslToHex(h: number, s: number, l: number): string {
  const [r, g, b] = hslToRgb(h, s, l);
  return rgbToHex(r, g, b);
}

/** Normalized HSB/HSV [0..1] (used by Procreate .swatches). */
export function rgbToHsb(r: number, g: number, b: number): Hsb {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  const s = max <= 1e-6 ? 0 : d / max;
  let h = 0;
  if (d > 1e-6) {
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
    else if (max === gn) h = ((bn - rn) / d + 2) / 6;
    else h = ((rn - gn) / d + 4) / 6;
  }
  return { h: ((h % 1) + 1) % 1, s, b: max };
}

export function oklabToOklch(lab: Oklab): Oklch {
  const c = Math.hypot(lab.a, lab.b);
  const h = c < 1e-6 ? 0 : normDeg((Math.atan2(lab.b, lab.a) * 180) / Math.PI);
  return { l: lab.l, c, h };
}

export function hexToOklch(hex: string): Oklch | null {
  const lab = hexToOklab(hex);
  return lab ? oklabToOklch(lab) : null;
}

/**
 * Piecewise-linear mapping between standard RGB/HSL hue [0..360) and
 * traditional painter's RYB wheel hue [0..360):
 *   Red 0° -> 0°, Orange 30° -> 60°, Yellow 60° -> 120°,
 *   Green 120° -> 180°, Blue 240° -> 240°, Violet 270° -> 300°.
 * Exact inverse pair; yields Red↔Green, Orange↔Blue, Yellow↔Violet complements.
 */
const RYB_STOPS: readonly [rgb: number, ryb: number][] = [
  [0, 0],
  [30, 60],
  [60, 120],
  [120, 180],
  [240, 240],
  [270, 300],
  [360, 360],
];

export function rgbHueToRyb(rgbDeg: number): number {
  const h = normDeg(rgbDeg);
  for (let i = 0; i < RYB_STOPS.length - 1; i++) {
    const [r0, y0] = RYB_STOPS[i]!;
    const [r1, y1] = RYB_STOPS[i + 1]!;
    if (h >= r0 && h <= r1) {
      return normDeg(y0 + ((h - r0) / (r1 - r0)) * (y1 - y0));
    }
  }
  return h;
}

export function rybHueToRgb(rybDeg: number): number {
  const h = normDeg(rybDeg);
  for (let i = 0; i < RYB_STOPS.length - 1; i++) {
    const [r0, y0] = RYB_STOPS[i]!;
    const [r1, y1] = RYB_STOPS[i + 1]!;
    if (h >= y0 && h <= y1) {
      return normDeg(r0 + ((h - y0) / (y1 - y0)) * (r1 - r0));
    }
  }
  return h;
}

export function toWheelHue(rgbDeg: number, mode: WheelMode): number {
  return mode === "ryb" ? rgbHueToRyb(rgbDeg) : normDeg(rgbDeg);
}

export function fromWheelHue(wheelDeg: number, mode: WheelMode): number {
  return mode === "ryb" ? rybHueToRgb(wheelDeg) : normDeg(wheelDeg);
}

/** True when a color has too little chroma or extreme lightness for meaningful hue harmonies. */
export function isNeutralColor(hex: string): boolean {
  const hsl = hexToHsl(hex);
  return !hsl || hsl.s < 0.08 || hsl.l < 0.06 || hsl.l > 0.94;
}

export type HarmonyKind =
  | "complementary"
  | "split"
  | "analogous"
  | "triadic"
  | "tetradic"
  | "monochromatic";

export const HARMONY_LABELS: Record<HarmonyKind, string> = {
  complementary: "Complementary",
  split: "Split-comp",
  analogous: "Analogous",
  triadic: "Triadic",
  tetradic: "Tetradic",
  monochromatic: "Mono values",
};

export type HarmonyCompanion = {
  hex: string;
  label: string;
  angleDeg: number;
  kind: "hue" | "value";
};

/** Detailed harmony companions with role labels, respecting either RGB or painter's RYB wheel. */
export function harmonyCompanions(hex: string, kind: HarmonyKind, wheel: WheelMode = "rgb"): HarmonyCompanion[] {
  const hsl = hexToHsl(hex);
  if (!hsl) return [];
  const { h, s, l } = hsl;
  const wHue = toWheelHue(h, wheel);
  const rot = (deg: number, label: string): HarmonyCompanion => ({
    hex: hslToHex(fromWheelHue(wHue + deg, wheel), s, l),
    label,
    angleDeg: deg,
    kind: "hue",
  });
  switch (kind) {
    case "complementary":
      return [rot(180, "Complement (+180°)")];
    case "split":
      return [rot(150, "Split left (+150°)"), rot(210, "Split right (+210°)")];
    case "analogous":
      return [rot(-30, "Analogous (-30°)"), rot(30, "Analogous (+30°)")];
    case "triadic":
      return [rot(120, "Triad (+120°)"), rot(240, "Triad (+240°)")];
    case "tetradic":
      return [rot(90, "Square (+90°)"), rot(180, "Opposite (+180°)"), rot(270, "Square (+270°)")];
    case "monochromatic": {
      const candidates: [number, string][] = [
        [0.2, "Deep shade"],
        [0.4, "Shadow"],
        [0.62, "Midtone"],
        [0.84, "Light tint"],
      ];
      const steps = candidates.filter(([lv]) => Math.abs(lv - l) > 0.08);
      return steps.slice(0, 3).map(([lv, label]) => ({
        hex: hslToHex(h, s, lv),
        label,
        angleDeg: 0,
        kind: "value",
      }));
    }
  }
}

/** Generate companion hex colors for a base hex using classical color-wheel harmonies. */
export function harmonyColors(hex: string, kind: HarmonyKind, wheel: WheelMode = "rgb"): string[] {
  return harmonyCompanions(hex, kind, wheel).map((c) => c.hex);
}

/** Rough artist temperature label for a color. */
export function colorTemperature(hex: string): "Warm" | "Cool" | "Neutral" {
  const hsl = hexToHsl(hex);
  if (!hsl || hsl.s < 0.08 || hsl.l < 0.06 || hsl.l > 0.94) return "Neutral";
  // Red/orange/yellow (~0..70) and magenta-red (~320..360) read warm; green/cyan/blue/violet read cool
  return hsl.h <= 70 || hsl.h >= 320 ? "Warm" : "Cool";
}

/** Perceptual value (0..100%) using OKLab L. */
export function perceptualValue(hex: string): number {
  const lab = hexToOklab(hex);
  return lab ? Math.round(lab.l * 100) : 50;
}

/** WCAG 2.1 relative luminance [0..1]. */
export function relativeLuminance(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  return 0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2]);
}

/** WCAG 2.1 contrast ratio [1..21]. */
export function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export type WcagRating = "AAA" | "AA" | "AA Large" | "Fail";

export function wcagRating(ratio: number): WcagRating {
  if (ratio >= 7) return "AAA";
  if (ratio >= 4.5) return "AA";
  if (ratio >= 3) return "AA Large";
  return "Fail";
}

/** Signed shortest angular distance from angle a to b in (-180..180]. */
function signedHueDelta(fromDeg: number, toDeg: number): number {
  let d = normDeg(toDeg) - normDeg(fromDeg);
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

export type LightTempMode = "warm-light" | "cool-light";

export type ColorRamps = {
  /** Dark shade → light tint at constant hue. */
  valueSteps: string[];
  /** Hue-shifted artist ramp: shadow → base → highlight. */
  lightShadowSteps: string[];
  /** Vivid → muted → neutral at constant lightness. */
  toneSteps: string[];
};

/** Generate practical painter ramps (tints/shades, hue-shifted light/shadow, and desaturation tones). */
export function colorRamps(hex: string, wheel: WheelMode = "ryb", lightTemp: LightTempMode = "warm-light"): ColorRamps {
  const hsl = hexToHsl(hex) ?? { h: 0, s: 0, l: 0.5 };
  const wHue = toWheelHue(hsl.h, wheel);

  // 7-step tints & shades spanning dark to light
  const valueLevels = [0.14, 0.26, 0.38, 0.5, 0.64, 0.78, 0.9];
  const valueSteps = valueLevels.map((lv) => {
    const sAdj = lv > 0.82 ? hsl.s * 0.85 : lv < 0.2 ? Math.min(1, hsl.s * 1.05) : hsl.s;
    return hslToHex(hsl.h, sAdj, lv);
  });

  // 7-step hue-shifted shadow -> base -> highlight ramp
  // Target anchors in wheel space: warm yellow-orange (~105° RYB / ~50° RGB), cool blue-violet (~255° RYB / ~230° RGB)
  const warmAnchor = wheel === "ryb" ? 105 : 50;
  const coolAnchor = wheel === "ryb" ? 255 : 230;
  const lightAnchor = lightTemp === "warm-light" ? warmAnchor : coolAnchor;
  const shadowAnchor = lightTemp === "warm-light" ? coolAnchor : warmAnchor;
  const toLight = signedHueDelta(wHue, lightAnchor);
  const toShadow = signedHueDelta(wHue, shadowAnchor);

  // Offsets centered around the swatch itself: 3 darker shadow steps, base, 3 lighter highlight steps
  const shiftFactors = [-1, -0.66, -0.33, 0, 0.33, 0.66, 1];
  const lightShadowSteps = shiftFactors.map((t) => {
    if (t === 0) return hex;
    const isLight = t > 0;
    const mag = Math.abs(t);
    const maxShift = 28;
    const delta = isLight
      ? Math.max(-maxShift, Math.min(maxShift, toLight * 0.38)) * mag
      : Math.max(-maxShift, Math.min(maxShift, toShadow * 0.38)) * mag;
    const targetL = isLight
      ? hsl.l + (0.93 - hsl.l) * (0.28 + 0.65 * mag)
      : hsl.l - (hsl.l - 0.1) * (0.28 + 0.65 * mag);
    const targetS = hsl.s < 0.06
      ? hsl.s
      : isLight
        ? Math.max(0.08, hsl.s * (1 - 0.18 * mag))
        : Math.min(1, hsl.s * (1 + 0.12 * mag));
    return hslToHex(fromWheelHue(wHue + delta, wheel), targetS, Math.max(0.06, Math.min(0.95, targetL)));
  });

  // 5-step tone (chroma/desaturation) ramp
  const maxS = Math.max(hsl.s, 0.75);
  const toneFactors = [1, 0.72, 0.45, 0.22, 0.04];
  const toneSteps = toneFactors.map((f) => hslToHex(hsl.h, maxS * f, hsl.l));

  return { valueSteps, lightShadowSteps, toneSteps };
}

export type SwatchMetrics = {
  idx: number;
  hex: string;
  hsl: Hsl;
  oklch: Oklch;
  temp: "Warm" | "Cool" | "Neutral";
  valueL: number;
  isNeutral: boolean;
  wheelHue: number;
};

export type ValueCollision = {
  a: number;
  b: number;
  diffL: number;
};

export type PaletteAnalysis = {
  swatches: SwatchMetrics[];
  temperature: {
    warm: number;
    cool: number;
    neutral: number;
    summary: string;
  };
  chroma: {
    avgSat: number;
    maxSat: number;
    accentIdx: number | null;
    summary: "Muted" | "Balanced" | "Vivid" | "Neutral";
  };
  values: {
    minL: number;
    maxL: number;
    rangeL: number;
    avgL: number;
    key: "High-key" | "Mid-key" | "Low-key" | "Full range" | "Moderate range";
    sorted: SwatchMetrics[];
    collisions: ValueCollision[];
  };
  harmony: {
    label: string;
    detail: string;
    hueSpan: number;
  };
  contrast: {
    bestPair: { a: number; b: number; ratio: number; rating: WcagRating } | null;
  };
};

/** Compute minimal circular arc span (0..360) containing a list of hue angles. */
function circularHueSpan(hues: number[]): { span: number; gaps: number[] } {
  if (hues.length <= 1) return { span: 0, gaps: [] };
  const sorted = [...hues].map(normDeg).sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const next = i === sorted.length - 1 ? sorted[0]! + 360 : sorted[i + 1]!;
    gaps.push(next - sorted[i]!);
  }
  const maxGap = Math.max(...gaps);
  return { span: Math.round(360 - maxGap), gaps };
}

/** Cluster hue angles within `tolDeg` on the circle into representative hue centroids. */
function clusterHues(hues: number[], tolDeg = 28): number[] {
  if (hues.length === 0) return [];
  const sorted = [...hues].map(normDeg).sort((a, b) => a - b);
  const groups: number[][] = [];
  for (const h of sorted) {
    const last = groups[groups.length - 1];
    if (!last || h - last[last.length - 1]! > tolDeg) groups.push([h]);
    else last.push(h);
  }
  // Wrap-around merge of last group into first if close across 0°/360°
  if (groups.length > 1) {
    const first = groups[0]!;
    const last = groups[groups.length - 1]!;
    if (first[0]! + 360 - last[last.length - 1]! <= tolDeg) {
      groups[0] = [...last.map((v) => v - 360), ...first];
      groups.pop();
    }
  }
  return groups.map((g) => normDeg(g.reduce((a, b) => a + b, 0) / g.length));
}

/** Analyze a full palette for harmony, temperature balance, chroma, value key/collisions, and best WCAG contrast. */
export function analyzePalette(colors: string[], wheel: WheelMode = "ryb"): PaletteAnalysis {
  const swatches: SwatchMetrics[] = colors.map((hex, idx) => {
    const hsl = hexToHsl(hex) ?? { h: 0, s: 0, l: 0.5 };
    const oklch = hexToOklch(hex) ?? { l: 0.5, c: 0, h: 0 };
    const temp = colorTemperature(hex);
    const valueL = perceptualValue(hex);
    const isNeutral = isNeutralColor(hex);
    return { idx, hex, hsl, oklch, temp, valueL, isNeutral, wheelHue: toWheelHue(hsl.h, wheel) };
  });

  // Temperature breakdown
  let warm = 0;
  let cool = 0;
  let neutral = 0;
  for (const s of swatches) {
    if (s.temp === "Warm") warm++;
    else if (s.temp === "Cool") cool++;
    else neutral++;
  }
  let tempSummary = "Neutral";
  if (warm > 0 && cool === 0) tempSummary = neutral > 0 ? "Warm + neutrals" : "All warm";
  else if (cool > 0 && warm === 0) tempSummary = neutral > 0 ? "Cool + neutrals" : "All cool";
  else if (warm > 0 && cool > 0) {
    if (warm > cool * 1.5) tempSummary = "Warm-dominant";
    else if (cool > warm * 1.5) tempSummary = "Cool-dominant";
    else tempSummary = "Balanced warm/cool";
  }

  // Chroma / saturation profile
  const sats = swatches.map((s) => s.hsl.s);
  const avgSat = sats.length ? sats.reduce((a, b) => a + b, 0) / sats.length : 0;
  const maxSat = sats.length ? Math.max(...sats) : 0;
  const vividSwatch = swatches.reduce<SwatchMetrics | null>(
    (best, cur) => (!cur.isNeutral && (!best || cur.hsl.s > best.hsl.s) ? cur : best),
    null,
  );
  const chromaSummary: PaletteAnalysis["chroma"]["summary"] =
    maxSat < 0.08 ? "Neutral" : avgSat < 0.28 ? "Muted" : avgSat > 0.6 ? "Vivid" : "Balanced";

  // Value structure & collision detection (OKLab L%)
  const ls = swatches.map((s) => s.valueL);
  const minL = ls.length ? Math.min(...ls) : 50;
  const maxL = ls.length ? Math.max(...ls) : 50;
  const rangeL = maxL - minL;
  const avgL = ls.length ? Math.round(ls.reduce((a, b) => a + b, 0) / ls.length) : 50;
  let valueKey: PaletteAnalysis["values"]["key"] = "Moderate range";
  if (rangeL >= 55) valueKey = "Full range";
  else if (avgL >= 68 && minL >= 40) valueKey = "High-key";
  else if (avgL <= 35 && maxL <= 65) valueKey = "Low-key";
  else if (rangeL <= 32) valueKey = "Mid-key";

  const sorted = [...swatches].sort((a, b) => a.valueL - b.valueL);
  const collisions: ValueCollision[] = [];
  for (let i = 0; i < swatches.length; i++) {
    for (let j = i + 1; j < swatches.length; j++) {
      const diffL = Math.abs(swatches[i]!.valueL - swatches[j]!.valueL);
      if (diffL <= 6) collisions.push({ a: i, b: j, diffL });
    }
  }
  collisions.sort((x, y) => x.diffL - y.diffL);

  // Harmony classification in active wheel space
  const chromatic = swatches.filter((s) => !s.isNeutral);
  const hues = chromatic.map((s) => s.wheelHue);
  const { span: hueSpan } = circularHueSpan(hues);
  const clusters = clusterHues(hues, 28);
  let harmonyLabel = "Neutral";
  let harmonyDetail = "No strong hue chroma";
  if (chromatic.length === 0) {
    harmonyLabel = "Achromatic";
    harmonyDetail = "All neutral grays / value-only";
  } else if (chromatic.length === 1) {
    harmonyLabel = neutral > 0 ? "Accent on neutral" : "Single hue";
    harmonyDetail = neutral > 0 ? `Swatch #${chromatic[0]!.idx + 1} anchors neutral tones` : "Add hues to build harmony";
  } else if (hueSpan <= 22) {
    harmonyLabel = "Monochromatic";
    harmonyDetail = `${hueSpan}° hue span — unified value study`;
  } else if (hueSpan <= 78) {
    harmonyLabel = "Analogous";
    harmonyDetail = `${hueSpan}° hue span — cohesive neighboring hues`;
  } else if (clusters.length === 2) {
    const diff = Math.abs(signedHueDelta(clusters[0]!, clusters[1]!));
    if (diff >= 145) {
      harmonyLabel = "Complementary";
      harmonyDetail = `${Math.round(diff)}° opposite hue contrast`;
    } else if (diff >= 85) {
      harmonyLabel = "Dyadic contrast";
      harmonyDetail = `${Math.round(diff)}° separation across the wheel`;
    } else {
      harmonyLabel = "Analogous";
      harmonyDetail = `${Math.round(diff)}° hue span`;
    }
  } else if (clusters.length === 3) {
    const sortedC = [...clusters].sort((a, b) => a - b);
    const gaps = [
      sortedC[1]! - sortedC[0]!,
      sortedC[2]! - sortedC[1]!,
      sortedC[0]! + 360 - sortedC[2]!,
    ].sort((a, b) => a - b);
    if (gaps[0]! >= 80 && gaps[2]! <= 165) {
      harmonyLabel = "Triadic";
      harmonyDetail = "3 balanced hue clusters around the wheel";
    } else if (gaps[0]! <= 75 && gaps[1]! >= 115 && gaps[2]! >= 115) {
      harmonyLabel = "Split-complementary";
      harmonyDetail = "1 anchor hue opposing a tight hue pair";
    } else {
      harmonyLabel = "Multi-hue triad";
      harmonyDetail = `${hueSpan}° wheel coverage across 3 hue groups`;
    }
  } else {
    harmonyLabel = clusters.length >= 4 && hueSpan >= 240 ? "Tetradic / Broad" : "Multi-hue";
    harmonyDetail = `${clusters.length} hue groups spanning ${hueSpan}°`;
  }

  // Best WCAG contrast pair
  let bestPair: PaletteAnalysis["contrast"]["bestPair"] = null;
  for (let i = 0; i < colors.length; i++) {
    for (let j = i + 1; j < colors.length; j++) {
      const ratio = contrastRatio(colors[i]!, colors[j]!);
      if (!bestPair || ratio > bestPair.ratio) {
        bestPair = { a: i, b: j, ratio, rating: wcagRating(ratio) };
      }
    }
  }

  return {
    swatches,
    temperature: { warm, cool, neutral, summary: tempSummary },
    chroma: {
      avgSat,
      maxSat,
      accentIdx: vividSwatch ? vividSwatch.idx : null,
      summary: chromaSummary,
    },
    values: { minL, maxL, rangeL, avgL, key: valueKey, sorted, collisions },
    harmony: { label: harmonyLabel, detail: harmonyDetail, hueSpan },
    contrast: { bestPair },
  };
}

/** 2D convex hull (Monotone chain) for drawing the palette's gamut mask on the color wheel. */
export function convexHull2d(points: readonly { x: number; y: number }[]): { x: number; y: number }[] {
  if (points.length <= 2) return [...points];
  const pts = [...points].sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  const cross = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: { x: number; y: number }[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: { x: number; y: number }[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

/** Curated quick-pick colors for the Search color popover. */
export const QUICK_SEARCH_COLORS = [
  "#c92a2a", "#e8590c", "#f59f00", "#ffd43b",
  "#74b816", "#2b8a3e", "#0ca678", "#1098ad",
  "#1c7ed6", "#3b5bdb", "#7048e8", "#ae3ec9",
  "#d6336c", "#a66a46", "#868e96", "#212529",
] as const;
