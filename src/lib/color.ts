/**
 * Perceptual color math (sRGB ↔ OKLab, HSL, HSB) and color-wheel harmonies.
 * Pure, dependency-free, client- and server-safe.
 */

export type Rgb = [number, number, number];
export type Oklab = { l: number; a: number; b: number };
export type Hsl = { h: number; s: number; l: number }; // h in [0..360), s & l in [0..1]
export type Hsb = { h: number; s: number; b: number }; // h, s, b in [0..1]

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

/** Generate companion hex colors for a base hex using classical color-wheel harmonies. */
export function harmonyColors(hex: string, kind: HarmonyKind): string[] {
  const hsl = hexToHsl(hex);
  if (!hsl) return [];
  const { h, s, l } = hsl;
  const rot = (deg: number) => hslToHex(h + deg, s, l);
  switch (kind) {
    case "complementary":
      return [rot(180)];
    case "split":
      return [rot(150), rot(210)];
    case "analogous":
      return [rot(-30), rot(30)];
    case "triadic":
      return [rot(120), rot(240)];
    case "tetradic":
      return [rot(90), rot(180), rot(270)];
    case "monochromatic": {
      const steps = [0.22, 0.42, 0.64, 0.84].filter((lv) => Math.abs(lv - l) > 0.08);
      return steps.slice(0, 3).map((lv) => hslToHex(h, s, lv));
    }
  }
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

/** Curated quick-pick colors for the Search color popover. */
export const QUICK_SEARCH_COLORS = [
  "#c92a2a", "#e8590c", "#f59f00", "#ffd43b",
  "#74b816", "#2b8a3e", "#0ca678", "#1098ad",
  "#1c7ed6", "#3b5bdb", "#7048e8", "#ae3ec9",
  "#d6336c", "#a66a46", "#868e96", "#212529",
] as const;
