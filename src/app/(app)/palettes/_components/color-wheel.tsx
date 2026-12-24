"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  analyzePalette,
  colorRamps,
  colorTemperature,
  contrastRatio,
  convexHull2d,
  fromWheelHue,
  HARMONY_LABELS,
  harmonyCompanions,
  hexToHsl,
  hexToOklab,
  hexToOklch,
  hslToHex,
  hslToRgb,
  isNeutralColor,
  normDeg,
  oklabDistSq,
  perceptualValue,
  toWheelHue,
  wcagRating,
  type HarmonyKind,
  type LightTempMode,
  type WheelMode,
} from "refr/lib/color";
import { contrast, MAX_PALETTE_COLORS } from "refr/lib/palette-colors";

const WHEEL_SIZE = 236;
const WHEEL_PAD = 18;
const WHEEL_R = WHEEL_SIZE / 2 - WHEEL_PAD; // 100px exact radius
const WHEEL_CENTER = WHEEL_SIZE / 2;
const CANVAS_PX = WHEEL_R * 2;
const MODE_STORAGE_KEY = "refr.colorWheel.mode";

const HARMONY_KEYS: HarmonyKind[] = [
  "complementary",
  "split",
  "analogous",
  "triadic",
  "tetradic",
  "monochromatic",
];

const RIM_LABELS: Record<WheelMode, readonly { deg: number; label: string }[]> = {
  ryb: [
    { deg: 0, label: "R" },
    { deg: 60, label: "O" },
    { deg: 120, label: "Y" },
    { deg: 180, label: "G" },
    { deg: 240, label: "B" },
    { deg: 300, label: "V" },
  ],
  rgb: [
    { deg: 0, label: "R" },
    { deg: 60, label: "Y" },
    { deg: 120, label: "G" },
    { deg: 180, label: "C" },
    { deg: 240, label: "B" },
    { deg: 300, label: "M" },
  ],
};

type PanelTab = "adjust" | "harmony" | "analyze";

function polar(wheelDeg: number, sat: number, radius = WHEEL_R): { x: number; y: number } {
  // 0° at top (12 o'clock), clockwise
  const rad = ((wheelDeg - 90) * Math.PI) / 180;
  const r = Math.max(0, Math.min(1, sat)) * radius;
  return { x: WHEEL_CENTER + Math.cos(rad) * r, y: WHEEL_CENTER + Math.sin(rad) * r };
}

function wheelHueGradient(mode: WheelMode, sat: number, light: number): string {
  const s = Math.max(0.4, sat);
  const l = Math.max(0.28, Math.min(0.76, light));
  const stops: string[] = [];
  for (let deg = 0; deg <= 360; deg += 30) {
    stops.push(`${hslToHex(fromWheelHue(deg, mode), s, l)} ${Math.round((deg / 360) * 100)}%`);
  }
  return `linear-gradient(to right, ${stops.join(", ")})`;
}

export function ColorWheelPanel({
  colors,
  activeIdx,
  onSelectIdx,
  onChangeColor,
  onAddColor,
  onAddMany,
}: {
  colors: string[];
  activeIdx: number;
  onSelectIdx: (idx: number) => void;
  onChangeColor: (idx: number, hex: string) => void;
  onAddColor: (hex: string) => void;
  onAddMany: (hexes: string[]) => void;
}) {
  const [wheelMode, setWheelMode] = useState<WheelMode>("ryb");
  const [tab, setTab] = useState<PanelTab>("adjust");
  const [harmony, setHarmony] = useState<HarmonyKind>("complementary");
  const [lightTemp, setLightTemp] = useState<LightTempMode>("warm-light");
  const [rampMode, setRampMode] = useState<"replace" | "add">("replace");
  const [valueSort, setValueSort] = useState<"order" | "sorted">("sorted");

  const wheelRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragState = useRef<{
    idx: number;
    startX: number;
    startY: number;
    moved: boolean;
    baseL: number;
  } | null>(null);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(MODE_STORAGE_KEY);
      if (saved === "rgb" || saved === "ryb") setWheelMode(saved);
    } catch {
      /* ignore storage errors */
    }
  }, []);

  const setModePersisted = (mode: WheelMode) => {
    setWheelMode(mode);
    try {
      window.localStorage.setItem(MODE_STORAGE_KEY, mode);
    } catch {
      /* ignore storage errors */
    }
  };

  const safeIdx = Math.max(0, Math.min(colors.length - 1, activeIdx));
  const baseHex = colors[safeIdx] ?? "#888888";
  const baseHsl = hexToHsl(baseHex) ?? { h: 0, s: 0, l: 0.5 };
  const baseOklch = hexToOklch(baseHex) ?? { l: 0.5, c: 0, h: 0 };
  const baseWheelHue = toWheelHue(baseHsl.h, wheelMode);
  const baseValueL = perceptualValue(baseHex);
  const neutralBase = isNeutralColor(baseHex);

  // Quantize visual wheel lightness to 2% steps within a legible range so hues stay readable
  // even when editing very dark or very light swatches, while responding smoothly to L edits.
  const displayL = Math.round(Math.max(0.24, Math.min(0.8, baseHsl.l)) * 50) / 50;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const img = ctx.createImageData(CANVAS_PX, CANVAS_PX);
    const data = img.data;
    const rMax = CANVAS_PX / 2;

    for (let y = 0; y < CANVAS_PX; y++) {
      const dy = y - rMax + 0.5;
      for (let x = 0; x < CANVAS_PX; x++) {
        const dx = x - rMax + 0.5;
        const dist = Math.hypot(dx, dy);
        const off = (y * CANVAS_PX + x) * 4;
        if (dist > rMax + 0.5) {
          data[off + 3] = 0;
          continue;
        }
        const sat = Math.min(1, dist / rMax);
        const wDeg = normDeg((Math.atan2(dy, dx) * 180) / Math.PI + 90);
        const rgbHue = fromWheelHue(wDeg, wheelMode);
        const [r, g, b] = hslToRgb(rgbHue, sat, displayL);
        data[off] = r;
        data[off + 1] = g;
        data[off + 2] = b;
        data[off + 3] = dist > rMax - 0.5 ? Math.round((rMax + 0.5 - dist) * 255) : 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }, [wheelMode, displayL]);

  const analysis = useMemo(() => analyzePalette(colors, wheelMode), [colors, wheelMode]);
  const companions = useMemo(
    () => harmonyCompanions(baseHex, harmony, wheelMode),
    [baseHex, harmony, wheelMode],
  );
  const ramps = useMemo(
    () => colorRamps(baseHex, wheelMode, lightTemp),
    [baseHex, wheelMode, lightTemp],
  );

  const paletteOklabs = useMemo(
    () => colors.map((c) => hexToOklab(c)).filter((v): v is NonNullable<typeof v> => v !== null),
    [colors],
  );

  const isNearExisting = (hex: string) => {
    const lab = hexToOklab(hex);
    if (!lab) return false;
    return paletteOklabs.some((p) => oklabDistSq(p, lab) < 0.0036);
  };

  const pickWheelAt = (idx: number, clientX: number, clientY: number, baseL: number) => {
    const el = wheelRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const dx = clientX - (r.left + r.width / 2);
    const dy = clientY - (r.top + r.height / 2);
    const dist = Math.hypot(dx, dy);
    const maxR = (r.width / 2) * (WHEEL_R / (WHEEL_SIZE / 2));
    const sat = Math.max(0, Math.min(1, dist / maxR));
    const wDeg = normDeg((Math.atan2(dy, dx) * 180) / Math.PI + 90);
    const rgbHue = fromWheelHue(wDeg, wheelMode);
    // Preserve exact lightness unless the swatch was pure black/white where chroma would be invisible.
    const nextL = sat > 0.04 && (baseL <= 0.02 || baseL >= 0.98) ? 0.5 : baseL;
    onChangeColor(idx, hslToHex(rgbHue, sat, nextL));
  };

  // True geometric wheel positions for every swatch
  const rawPts = useMemo(
    () =>
      colors.map((hex) => {
        const hsl = hexToHsl(hex) ?? { h: 0, s: 0, l: 0.5 };
        return polar(toWheelHue(hsl.h, wheelMode), hsl.s);
      }),
    [colors, wheelMode],
  );

  // Fan out overlapping non-active dots slightly (e.g. stacked neutrals at center) so all dots stay clickable
  const displayPts = useMemo(() => {
    const placed: { x: number; y: number }[] = [];
    const out = rawPts.map((p) => ({ ...p }));
    // Place active swatch first at its exact coordinate so dragging never feels offset
    const order = [safeIdx, ...colors.map((_, i) => i).filter((i) => i !== safeIdx)];
    for (const idx of order) {
      const pt = rawPts[idx];
      if (!pt) continue;
      const collisions = placed.filter((p) => Math.hypot(p.x - pt.x, p.y - pt.y) < 5).length;
      if (collisions === 0 || idx === safeIdx) {
        out[idx] = { ...pt };
        placed.push(pt);
      } else {
        const angle = ((collisions - 1) * 2 * Math.PI) / 6 - Math.PI / 2;
        const nudged = { x: pt.x + Math.cos(angle) * 9, y: pt.y + Math.sin(angle) * 9 };
        out[idx] = nudged;
        placed.push(nudged);
      }
    }
    return out;
  }, [rawPts, colors, safeIdx]);

  const gamutHull = useMemo(() => {
    if (rawPts.length < 2) return [];
    const hull = convexHull2d(rawPts);
    // Check if points have meaningful spread (not all stacked at center)
    const maxSpread = hull.reduce(
      (max, p) => Math.max(max, Math.hypot(p.x - hull[0]!.x, p.y - hull[0]!.y)),
      0,
    );
    return maxSpread >= 6 ? hull : [];
  }, [rawPts]);

  const basePt = rawPts[safeIdx] ?? { x: WHEEL_CENTER, y: WHEEL_CENTER };
  const showHarmonyOverlay =
    tab === "harmony" && harmony !== "monochromatic" && !neutralBase;
  const compPts = useMemo(
    () =>
      showHarmonyOverlay
        ? companions.map((c) => {
            const h = hexToHsl(c.hex) ?? { h: 0, s: 0, l: 0.5 };
            return { ...c, pt: polar(toWheelHue(h.h, wheelMode), h.s) };
          })
        : [],
    [showHarmonyOverlay, companions, wheelMode],
  );

  const canAddCount = Math.max(0, MAX_PALETTE_COLORS - colors.length);
  const effectiveRampMode = canAddCount > 0 ? rampMode : "replace";

  const applyRampColor = (hex: string) => {
    if (effectiveRampMode === "add") onAddColor(hex);
    else onChangeColor(safeIdx, hex);
  };

  // Contrast rows for Analyze tab (active swatch vs every other swatch)
  const contrastRows = useMemo(
    () =>
      colors
        .map((hex, idx) => {
          const ratio = contrastRatio(baseHex, hex);
          return { idx, hex, ratio, rating: wcagRating(ratio) };
        })
        .filter((r) => r.idx !== safeIdx)
        .sort((a, b) => b.ratio - a.ratio),
    [colors, baseHex, safeIdx],
  );

  // Render non-active swatches first, active swatch last (always on top)
  const drawOrder = useMemo(
    () => [...colors.map((_, i) => i).filter((i) => i !== safeIdx), safeIdx].filter((i) => i < colors.length),
    [colors, safeIdx],
  );

  const hueSliderBg = useMemo(
    () => wheelHueGradient(wheelMode, baseHsl.s, baseHsl.l),
    [wheelMode, baseHsl.s, baseHsl.l],
  );
  const satSliderBg = `linear-gradient(to right, ${hslToHex(baseHsl.h, 0, baseHsl.l)}, ${hslToHex(baseHsl.h, 1, baseHsl.l)})`;
  const lightSliderBg = `linear-gradient(to right, #000000, ${hslToHex(baseHsl.h, baseHsl.s, 0.5)}, #ffffff)`;

  const valueList = valueSort === "sorted" ? analysis.values.sorted : analysis.swatches;

  return (
    <div className="color-wheel-panel scroll-thin flex shrink-0 flex-col gap-2.5 overflow-y-auto rounded-lg border border-line-subtle bg-surface-1 p-3">
      {/* Header + RYB/RGB wheel mode toggle */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">
          Color wheel
        </span>
        <div
          className="inline-flex rounded border border-line-subtle bg-surface-2 p-0.5 text-[11px]"
          role="group"
          aria-label="Color wheel model"
        >
          <button
            type="button"
            className={`rounded px-2 py-0.5 font-medium transition-colors ${wheelMode === "ryb" ? "bg-surface-0 text-fg shadow-xs" : "text-fg-muted hover:text-fg"}`}
            aria-pressed={wheelMode === "ryb"}
            title="Painter's RYB wheel (Red↔Green, Orange↔Blue, Yellow↔Violet)"
            onClick={() => setModePersisted("ryb")}
          >
            RYB
          </button>
          <button
            type="button"
            className={`rounded px-2 py-0.5 font-medium transition-colors ${wheelMode === "rgb" ? "bg-surface-0 text-fg shadow-xs" : "text-fg-muted hover:text-fg"}`}
            aria-pressed={wheelMode === "rgb"}
            title="Digital RGB wheel (Red↔Cyan, Yellow↔Blue, Green↔Magenta)"
            onClick={() => setModePersisted("rgb")}
          >
            RGB
          </button>
        </div>
      </div>

      {/* Quick swatch switcher strip (always accessible even when dots overlap) */}
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Select palette swatch">
        {colors.map((hex, i) => {
          const active = i === safeIdx;
          return (
            <button
              key={i}
              type="button"
              className="flex h-6 min-w-6 items-center justify-center rounded px-1.5 font-mono text-[11px] font-bold transition-transform"
              style={{
                background: hex,
                color: contrast(hex),
                outline: active ? "2px solid var(--accent)" : "1px solid var(--line-strong)",
                outlineOffset: active ? 1 : -1,
              }}
              aria-pressed={active}
              title={`Swatch #${i + 1}: ${hex.toUpperCase()} (${colorTemperature(hex)}, L ${perceptualValue(hex)}%)`}
              onClick={() => onSelectIdx(i)}
            >
              {i + 1}
            </button>
          );
        })}
      </div>

      {/* Interactive Wheel Canvas + SVG Overlay */}
      <div className="flex justify-center">
        <div
          ref={wheelRef}
          className="color-wheel-disk"
          style={{ width: WHEEL_SIZE, height: WHEEL_SIZE }}
          title="Drag any swatch dot or click anywhere on the wheel to adjust hue & saturation"
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("[data-harmony-dot]")) return;
            const dotEl = (e.target as HTMLElement).closest<HTMLElement>("[data-wheel-dot]");
            e.currentTarget.setPointerCapture(e.pointerId);
            if (dotEl) {
              const idx = Number(dotEl.dataset.wheelDot);
              if (!Number.isNaN(idx) && idx >= 0 && idx < colors.length) {
                const dotL = (hexToHsl(colors[idx]!) ?? { l: 0.5 }).l;
                onSelectIdx(idx);
                dragState.current = { idx, startX: e.clientX, startY: e.clientY, moved: false, baseL: dotL };
                return;
              }
            }
            dragState.current = { idx: safeIdx, startX: e.clientX, startY: e.clientY, moved: true, baseL: baseHsl.l };
            pickWheelAt(safeIdx, e.clientX, e.clientY, baseHsl.l);
          }}
          onPointerMove={(e) => {
            const ds = dragState.current;
            if (!ds) return;
            if (!ds.moved) {
              if (Math.hypot(e.clientX - ds.startX, e.clientY - ds.startY) < 3) return;
              ds.moved = true;
            }
            pickWheelAt(ds.idx, e.clientX, e.clientY, ds.baseL);
          }}
          onPointerUp={() => { dragState.current = null; }}
          onPointerCancel={() => { dragState.current = null; }}
        >
          <canvas
            ref={canvasRef}
            width={CANVAS_PX}
            height={CANVAS_PX}
            className="color-wheel-canvas"
            style={{ inset: WHEEL_PAD, width: CANVAS_PX, height: CANVAS_PX }}
          />
          <svg
            width={WHEEL_SIZE}
            height={WHEEL_SIZE}
            viewBox={`0 0 ${WHEEL_SIZE} ${WHEEL_SIZE}`}
            className="pointer-events-none absolute inset-0"
          >
            {/* Subtle saturation guide rings & center crosshair */}
            <circle cx={WHEEL_CENTER} cy={WHEEL_CENTER} r={WHEEL_R * 0.33} fill="none" stroke="rgba(0,0,0,0.16)" strokeWidth="1" strokeDasharray="2 3" />
            <circle cx={WHEEL_CENTER} cy={WHEEL_CENTER} r={WHEEL_R * 0.66} fill="none" stroke="rgba(0,0,0,0.16)" strokeWidth="1" strokeDasharray="2 3" />
            <circle cx={WHEEL_CENTER} cy={WHEEL_CENTER} r={WHEEL_R} fill="none" stroke="var(--line-strong)" strokeWidth="1" />
            <line x1={WHEEL_CENTER - 4} y1={WHEEL_CENTER} x2={WHEEL_CENTER + 4} y2={WHEEL_CENTER} stroke="rgba(255,255,255,0.45)" strokeWidth="1" />
            <line x1={WHEEL_CENTER} y1={WHEEL_CENTER - 4} x2={WHEEL_CENTER} y2={WHEEL_CENTER + 4} stroke="rgba(255,255,255,0.45)" strokeWidth="1" />

            {/* Cardinal hue rim labels */}
            {RIM_LABELS[wheelMode].map(({ deg, label }) => {
              const pt = polar(deg, 1, WHEEL_R + 11);
              return (
                <text
                  key={label}
                  x={pt.x}
                  y={pt.y}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontSize={9.5}
                  fontWeight="600"
                  fill="var(--fg-subtle)"
                >
                  {label}
                </text>
              );
            })}

            {/* Palette gamut mask polygon (convex hull) */}
            {gamutHull.length === 2 && (
              <line
                x1={gamutHull[0]!.x}
                y1={gamutHull[0]!.y}
                x2={gamutHull[1]!.x}
                y2={gamutHull[1]!.y}
                stroke={tab === "analyze" ? "rgba(255,255,255,0.85)" : "rgba(255,255,255,0.42)"}
                strokeWidth={tab === "analyze" ? 2 : 1.25}
              />
            )}
            {gamutHull.length >= 3 && (
              <>
                <polygon
                  points={gamutHull.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}
                  fill={tab === "analyze" ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.09)"}
                  stroke="rgba(0,0,0,0.4)"
                  strokeWidth={tab === "analyze" ? 2.5 : 1.5}
                  strokeLinejoin="round"
                />
                <polygon
                  points={gamutHull.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}
                  fill="none"
                  stroke={tab === "analyze" ? "rgba(255,255,255,0.9)" : "rgba(255,255,255,0.45)"}
                  strokeWidth={tab === "analyze" ? 1.25 : 0.9}
                  strokeLinejoin="round"
                />
              </>
            )}

            {/* Dual-stroke harmony guide spokes (legible on light & dark regions) */}
            {compPts.map((c, i) => (
              <g key={`hl-${i}`}>
                <line
                  x1={basePt.x}
                  y1={basePt.y}
                  x2={c.pt.x}
                  y2={c.pt.y}
                  stroke="rgba(0,0,0,0.45)"
                  strokeWidth="3"
                  strokeDasharray="4 3"
                />
                <line
                  x1={basePt.x}
                  y1={basePt.y}
                  x2={c.pt.x}
                  y2={c.pt.y}
                  stroke="rgba(255,255,255,0.92)"
                  strokeWidth="1.5"
                  strokeDasharray="4 3"
                />
              </g>
            ))}

            {/* Clickable harmony companion markers */}
            {compPts.map((c, i) => (
              <g
                key={`h-${i}`}
                data-harmony-dot={i}
                style={{ pointerEvents: "all", cursor: "pointer" }}
                onClick={(ev) => {
                  ev.stopPropagation();
                  if (canAddCount > 0) onAddColor(c.hex);
                  else onChangeColor(safeIdx, c.hex);
                }}
              >
                <title>
                  {`${c.label} · ${c.hex.toUpperCase()} — click to ${canAddCount > 0 ? "add to palette" : `replace swatch #${safeIdx + 1}`}`}
                </title>
                <circle cx={c.pt.x} cy={c.pt.y} r={8} fill="none" stroke="rgba(0,0,0,0.55)" strokeWidth="2.5" />
                <circle
                  cx={c.pt.x}
                  cy={c.pt.y}
                  r={7}
                  fill={c.hex}
                  stroke="#ffffff"
                  strokeWidth="1.8"
                  strokeDasharray="2.5 1.5"
                />
                <text
                  x={c.pt.x}
                  y={c.pt.y}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontSize={9}
                  fontWeight="700"
                  fill={contrast(c.hex)}
                >
                  +
                </text>
              </g>
            ))}

            {/* Palette swatch dots (active swatch rendered last / on top) */}
            {drawOrder.map((i) => {
              const hex = colors[i]!;
              const pt = displayPts[i] ?? { x: WHEEL_CENTER, y: WHEEL_CENTER };
              const isSel = i === safeIdx;
              return (
                <g
                  key={i}
                  data-wheel-dot={i}
                  style={{ pointerEvents: "all", cursor: "grab" }}
                >
                  <title>{`Swatch #${i + 1}: ${hex.toUpperCase()} — drag to adjust`}</title>
                  {isSel && (
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r={12.5}
                      fill="none"
                      stroke="rgba(0,0,0,0.55)"
                      strokeWidth="2.5"
                    />
                  )}
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={isSel ? 10.5 : 8}
                    fill={hex}
                    stroke={isSel ? "var(--accent)" : "rgba(0,0,0,0.55)"}
                    strokeWidth={isSel ? 2.5 : 2}
                  />
                  {!isSel && (
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r={7}
                      fill="none"
                      stroke="#ffffff"
                      strokeWidth="1"
                    />
                  )}
                  <text
                    x={pt.x}
                    y={pt.y}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fontSize={isSel ? 9.5 : 8}
                    fontWeight="700"
                    fill={contrast(hex)}
                  >
                    {i + 1}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      </div>

      {/* Active swatch compact telemetry bar */}
      <div className="flex items-center gap-2 rounded border border-line-subtle bg-surface-2 px-2 py-1.5">
        <span
          className="h-7 w-7 shrink-0 rounded border border-line-strong"
          style={{ background: baseHex }}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1">
            <span className="font-mono text-xs font-semibold">
              #{safeIdx + 1} · {baseHex.toUpperCase()}
            </span>
            <span className="text-[10px] font-medium text-fg-muted">
              {colorTemperature(baseHex)} · L {baseValueL}%
            </span>
          </div>
          <div
            className="flex items-center justify-between gap-1 font-mono text-[10px] text-fg-subtle"
            title="HSL (in RGB hue) and perceptual OKLCH"
          >
            <span>
              H {Math.round(baseWheelHue)}° S {Math.round(baseHsl.s * 100)}% L {Math.round(baseHsl.l * 100)}%
            </span>
            <span>
              OK C {baseOklch.c.toFixed(2)}
            </span>
          </div>
        </div>
      </div>

      {/* Mode tabs */}
      <div
        className="grid grid-cols-3 gap-1 rounded-md border border-line-subtle bg-surface-2 p-0.5"
        role="tablist"
        aria-label="Color wheel tools"
      >
        {(
          [
            ["adjust", "Adjust"],
            ["harmony", "Harmony"],
            ["analyze", "Analyze"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`rounded py-1 text-[11px] font-medium transition-colors ${tab === id ? "bg-surface-0 text-fg shadow-xs" : "text-fg-muted hover:text-fg"}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {/* TAB 1: ADJUST (H/S/L sliders + Painter ramps) */}
      {tab === "adjust" && (
        <div className="flex flex-col gap-3">
          {/* Sliders */}
          <div className="flex flex-col gap-2">
            <SliderRow
              label={`Hue (${wheelMode.toUpperCase()})`}
              valueLabel={`${Math.round(baseWheelHue)}°`}
              min={0}
              max={360}
              value={Math.round(baseWheelHue)}
              trackBackground={hueSliderBg}
              onChange={(val) => {
                const rgbHue = fromWheelHue(val, wheelMode);
                const nextS = baseHsl.s < 0.02 ? 0.5 : baseHsl.s;
                const nextL = baseHsl.l <= 0.02 || baseHsl.l >= 0.98 ? 0.5 : baseHsl.l;
                onChangeColor(safeIdx, hslToHex(rgbHue, nextS, nextL));
              }}
            />
            <SliderRow
              label="Saturation"
              valueLabel={`${Math.round(baseHsl.s * 100)}%`}
              min={0}
              max={100}
              value={Math.round(baseHsl.s * 100)}
              trackBackground={satSliderBg}
              onChange={(val) => {
                const nextL = baseHsl.l <= 0.02 || baseHsl.l >= 0.98 ? 0.5 : baseHsl.l;
                onChangeColor(safeIdx, hslToHex(baseHsl.h, val / 100, nextL));
              }}
            />
            <SliderRow
              label="Lightness"
              valueLabel={`${Math.round(baseHsl.l * 100)}% · OK ${baseValueL}%`}
              min={0}
              max={100}
              value={Math.round(baseHsl.l * 100)}
              trackBackground={lightSliderBg}
              onChange={(val) => onChangeColor(safeIdx, hslToHex(baseHsl.h, baseHsl.s, val / 100))}
            />
          </div>

          {/* Artist Ramps */}
          <div className="flex flex-col gap-2 border-t border-line-subtle pt-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-fg-muted">Ramps from #{safeIdx + 1}</span>
              <div className="inline-flex rounded border border-line-subtle bg-surface-2 p-0.5 text-[10px]">
                <button
                  type="button"
                  className={`rounded px-1.5 py-0.5 ${effectiveRampMode === "replace" ? "bg-surface-0 text-fg" : "text-fg-muted"}`}
                  onClick={() => setRampMode("replace")}
                >
                  Replace
                </button>
                <button
                  type="button"
                  disabled={canAddCount <= 0}
                  className={`rounded px-1.5 py-0.5 disabled:opacity-40 ${effectiveRampMode === "add" ? "bg-surface-0 text-fg" : "text-fg-muted"}`}
                  onClick={() => setRampMode("add")}
                >
                  + Add
                </button>
              </div>
            </div>

            <RampStrip
              title="Tints & shades"
              steps={ramps.valueSteps}
              activeHex={baseHex}
              actionLabel={effectiveRampMode === "add" ? "Add to palette" : `Apply to swatch #${safeIdx + 1}`}
              onPick={applyRampColor}
            />

            <RampStrip
              title="Light → shadow"
              steps={ramps.lightShadowSteps}
              activeHex={baseHex}
              centerMark
              actionLabel={effectiveRampMode === "add" ? "Add to palette" : `Apply to swatch #${safeIdx + 1}`}
              extra={
                <button
                  type="button"
                  className="text-[10px] text-accent hover:underline"
                  title="Flip light & shadow hue temperature bias"
                  onClick={() => setLightTemp((m) => (m === "warm-light" ? "cool-light" : "warm-light"))}
                >
                  {lightTemp === "warm-light" ? "Warm light / Cool shadow" : "Cool light / Warm shadow"}
                </button>
              }
              onPick={applyRampColor}
            />

            <RampStrip
              title="Tones (chroma)"
              steps={ramps.toneSteps}
              activeHex={baseHex}
              actionLabel={effectiveRampMode === "add" ? "Add to palette" : `Apply to swatch #${safeIdx + 1}`}
              onPick={applyRampColor}
            />
          </div>
        </div>
      )}

      {/* TAB 2: HARMONY */}
      {tab === "harmony" && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-fg-muted">
              {wheelMode.toUpperCase()} harmony from #{safeIdx + 1}
            </span>
            {showHarmonyOverlay && (
              <span className="text-[10px] text-fg-subtle">Click + dots on wheel</span>
            )}
          </div>
          <div className="flex flex-wrap gap-1">
            {HARMONY_KEYS.map((k) => (
              <button
                key={k}
                type="button"
                className={`btn ${harmony === k ? "primary" : ""}`}
                style={{ padding: "2px 7px", fontSize: 11 }}
                onClick={() => setHarmony(k)}
              >
                {HARMONY_LABELS[k]}
              </button>
            ))}
          </div>

          {neutralBase && harmony !== "monochromatic" ? (
            <div className="flex flex-col gap-2 rounded border border-line-subtle bg-surface-2 p-2.5 text-[11px] text-fg-muted">
              <p>
                Swatch #{safeIdx + 1} is neutral (S {Math.round(baseHsl.s * 100)}%), so hue rotations all produce the same gray.
              </p>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  className="btn primary"
                  style={{ padding: "2px 8px", fontSize: 11 }}
                  onClick={() =>
                    onChangeColor(
                      safeIdx,
                      hslToHex(baseHsl.h, 0.6, Math.max(0.25, Math.min(0.75, baseHsl.l))),
                    )
                  }
                >
                  Boost saturation (60%)
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ padding: "2px 8px", fontSize: 11 }}
                  onClick={() => setHarmony("monochromatic")}
                >
                  Use Mono values
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {companions.map((c, i) => {
                const compL = perceptualValue(c.hex);
                const dL = compL - baseValueL;
                const dLText = dL === 0 ? "same L" : `${dL > 0 ? "+" : ""}${dL}% L`;
                const dup = isNearExisting(c.hex);
                return (
                  <div
                    key={`${c.hex}-${i}`}
                    className="flex items-center gap-2 rounded border border-line-subtle bg-surface-2 px-2 py-1.5"
                  >
                    <span
                      className="h-6 w-6 shrink-0 rounded border border-line-strong"
                      style={{ background: c.hex }}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[11px] font-medium">{c.label}</span>
                        {dup && (
                          <span className="shrink-0 rounded bg-surface-0 px-1 text-[9px] text-fg-subtle">
                            In palette
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-[10px] text-fg-subtle">
                        {c.hex.toUpperCase()} · {colorTemperature(c.hex)} · L {compL}% ({dLText})
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn"
                      style={{ padding: "2px 6px", fontSize: 11 }}
                      title={`Replace swatch #${safeIdx + 1}`}
                      onClick={() => onChangeColor(safeIdx, c.hex)}
                    >
                      Use
                    </button>
                    <button
                      type="button"
                      className="btn"
                      style={{ padding: "2px 6px", fontSize: 11 }}
                      disabled={canAddCount <= 0}
                      title="Append to palette"
                      onClick={() => onAddColor(c.hex)}
                    >
                      +
                    </button>
                  </div>
                );
              })}
              {companions.length > 1 && canAddCount > 0 && (
                <button
                  type="button"
                  className="btn"
                  style={{ fontSize: 11, padding: "4px 8px" }}
                  onClick={() => onAddMany(companions.map((c) => c.hex).slice(0, canAddCount))}
                >
                  + Add all {Math.min(companions.length, canAddCount)} harmony colors
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: ANALYZE */}
      {tab === "analyze" && (
        <div className="flex flex-col gap-3">
          {/* Palette Harmony, Temperature, Chroma summary */}
          <div className="flex flex-col gap-1.5 rounded border border-line-subtle bg-surface-2 p-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[11px] font-semibold">{analysis.harmony.label}</span>
              <span className="text-[10px] text-fg-subtle">{wheelMode.toUpperCase()} gamut</span>
            </div>
            <p className="text-[10px] text-fg-muted">{analysis.harmony.detail}</p>

            {/* Temperature split bar */}
            <div className="mt-1 flex flex-col gap-1">
              <div className="flex items-center justify-between text-[10px] text-fg-muted">
                <span>{analysis.temperature.summary}</span>
                <span>
                  {analysis.temperature.warm}W · {analysis.temperature.neutral}N · {analysis.temperature.cool}C
                </span>
              </div>
              <div className="flex h-1.5 overflow-hidden rounded-full bg-surface-0">
                {analysis.temperature.warm > 0 && (
                  <div
                    style={{
                      flex: analysis.temperature.warm,
                      background: "#e06c47",
                    }}
                    title={`${analysis.temperature.warm} warm`}
                  />
                )}
                {analysis.temperature.neutral > 0 && (
                  <div
                    style={{
                      flex: analysis.temperature.neutral,
                      background: "#868e96",
                    }}
                    title={`${analysis.temperature.neutral} neutral`}
                  />
                )}
                {analysis.temperature.cool > 0 && (
                  <div
                    style={{
                      flex: analysis.temperature.cool,
                      background: "#4c8bd4",
                    }}
                    title={`${analysis.temperature.cool} cool`}
                  />
                )}
              </div>
            </div>

            {/* Chroma summary */}
            <div className="mt-0.5 flex items-center justify-between text-[10px] text-fg-muted">
              <span>
                Chroma: <strong className="font-medium text-fg">{analysis.chroma.summary}</strong> (avg S {Math.round(analysis.chroma.avgSat * 100)}%)
              </span>
              {analysis.chroma.accentIdx !== null && (
                <button
                  type="button"
                  className="text-accent hover:underline"
                  onClick={() => onSelectIdx(analysis.chroma.accentIdx!)}
                >
                  Accent #{analysis.chroma.accentIdx + 1}
                </button>
              )}
            </div>
          </div>

          {/* Value structure + Grayscale strip + Collisions */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-medium text-fg-muted">
                Value: <strong className="font-medium text-fg">{analysis.values.key}</strong>{" "}
                <span className="font-mono text-[10px] text-fg-subtle">
                  ({analysis.values.minL}–{analysis.values.maxL}%)
                </span>
              </span>
              <div className="inline-flex rounded border border-line-subtle bg-surface-2 p-0.5 text-[10px]">
                <button
                  type="button"
                  className={`rounded px-1.5 py-0.5 ${valueSort === "sorted" ? "bg-surface-0 text-fg" : "text-fg-muted"}`}
                  onClick={() => setValueSort("sorted")}
                >
                  Dark→Light
                </button>
                <button
                  type="button"
                  className={`rounded px-1.5 py-0.5 ${valueSort === "order" ? "bg-surface-0 text-fg" : "text-fg-muted"}`}
                  onClick={() => setValueSort("order")}
                >
                  Order
                </button>
              </div>
            </div>

            <div className="flex h-10 overflow-hidden rounded border border-line-subtle">
              {valueList.map((s) => {
                const g = Math.round((s.valueL / 100) * 255);
                const grayHex = `rgb(${g}, ${g}, ${g})`;
                const active = s.idx === safeIdx;
                return (
                  <button
                    key={s.idx}
                    type="button"
                    className="flex flex-1 flex-col items-center justify-center leading-tight"
                    style={{
                      background: grayHex,
                      color: s.valueL > 55 ? "#000" : "#fff",
                      outline: active ? "2px solid var(--accent)" : "none",
                      outlineOffset: -2,
                    }}
                    title={`Swatch #${s.idx + 1}: ${s.hex.toUpperCase()} (${s.temp}, OKLab L ${s.valueL}%)`}
                    onClick={() => onSelectIdx(s.idx)}
                  >
                    <span className="text-[9px] opacity-80">#{s.idx + 1}</span>
                    <span className="font-mono text-[10px] font-bold">{s.valueL}</span>
                  </button>
                );
              })}
            </div>

            {analysis.values.collisions.length > 0 ? (
              <div className="rounded border border-line-subtle bg-surface-2 px-2 py-1.5 text-[10px] text-fg-muted">
                <div className="mb-1 font-medium text-fg">
                  Close values (≤6% L — may blend in grayscale):
                </div>
                <div className="flex flex-wrap gap-1">
                  {analysis.values.collisions.slice(0, 4).map((col) => (
                    <span
                      key={`${col.a}-${col.b}`}
                      className="inline-flex items-center gap-1 rounded border border-line-subtle bg-surface-1 px-1.5 py-0.5 font-mono"
                    >
                      <button type="button" className="hover:text-accent" onClick={() => onSelectIdx(col.a)}>
                        #{col.a + 1}
                      </button>
                      <span>&amp;</span>
                      <button type="button" className="hover:text-accent" onClick={() => onSelectIdx(col.b)}>
                        #{col.b + 1}
                      </button>
                      <span className="text-fg-subtle">Δ{col.diffL}%</span>
                    </span>
                  ))}
                  {analysis.values.collisions.length > 4 && (
                    <span className="self-center text-fg-subtle">
                      +{analysis.values.collisions.length - 4} more
                    </span>
                  )}
                </div>
              </div>
            ) : (
              colors.length >= 2 && (
                <div className="text-[10px] text-fg-subtle">
                  Clear value separation — no swatches within 6% OKLab L.
                </div>
              )
            )}
          </div>

          {/* WCAG Contrast Checker */}
          {colors.length >= 2 && (
            <div className="flex flex-col gap-1.5 border-t border-line-subtle pt-2">
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-medium text-fg-muted">
                  WCAG contrast vs #{safeIdx + 1}
                </span>
                {analysis.contrast.bestPair && (
                  <span className="font-mono text-[10px] text-fg-subtle">
                    Best: #{analysis.contrast.bestPair.a + 1}/#{analysis.contrast.bestPair.b + 1}{" "}
                    ({analysis.contrast.bestPair.ratio.toFixed(1)}:1)
                  </span>
                )}
              </div>
              <div className="flex flex-col gap-1">
                {contrastRows.map((row) => (
                  <button
                    key={row.idx}
                    type="button"
                    className="flex items-center gap-2 rounded border border-line-subtle bg-surface-2 px-2 py-1 text-left transition-colors hover:border-line-strong"
                    onClick={() => onSelectIdx(row.idx)}
                  >
                    <span
                      className="flex h-5 w-8 shrink-0 items-center justify-center rounded border border-line-strong font-sans text-[11px] font-bold"
                      style={{ background: baseHex, color: row.hex }}
                      title={`Text ${row.hex.toUpperCase()} on ${baseHex.toUpperCase()}`}
                    >
                      Aa
                    </span>
                    <span className="font-mono text-[11px]">
                      #{row.idx + 1} · {row.hex.toUpperCase()}
                    </span>
                    <span className="ml-auto font-mono text-[11px] text-fg-muted">
                      {row.ratio.toFixed(1)}:1
                    </span>
                    <span
                      className={`w-11 rounded px-1 py-0.5 text-center font-mono text-[9px] font-semibold ${
                        row.rating === "AAA" || row.rating === "AA"
                          ? "bg-accent-soft text-accent"
                          : row.rating === "AA Large"
                            ? "bg-surface-0 text-fg-muted"
                            : "bg-surface-0 text-fg-subtle opacity-70"
                      }`}
                    >
                      {row.rating === "AA Large" ? "AA Lg" : row.rating}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SliderRow({
  label,
  valueLabel,
  min,
  max,
  value,
  trackBackground,
  onChange,
}: {
  label: string;
  valueLabel: string;
  min: number;
  max: number;
  value: number;
  trackBackground: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="font-medium text-fg-muted">{label}</span>
        <span className="font-mono text-[10px] text-fg-subtle">{valueLabel}</span>
      </div>
      <input
        type="range"
        className="color-wheel-slider"
        min={min}
        max={max}
        value={value}
        aria-label={label}
        style={{ background: trackBackground }}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  );
}

function RampStrip({
  title,
  steps,
  activeHex,
  centerMark = false,
  actionLabel,
  extra,
  onPick,
}: {
  title: string;
  steps: string[];
  activeHex: string;
  centerMark?: boolean;
  actionLabel: string;
  extra?: React.ReactNode;
  onPick: (hex: string) => void;
}) {
  const normActive = activeHex.toLowerCase();
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] text-fg-subtle">{title}</span>
        {extra}
      </div>
      <div className="flex h-7 overflow-hidden rounded border border-line-subtle">
        {steps.map((hex, i) => {
          const isBase = centerMark
            ? i === Math.floor(steps.length / 2)
            : hex.toLowerCase() === normActive;
          return (
            <button
              key={`${hex}-${i}`}
              type="button"
              className="relative flex flex-1 items-center justify-center transition-transform hover:z-10 hover:scale-y-110"
              style={{
                background: hex,
                color: contrast(hex),
              }}
              title={`${hex.toUpperCase()} (L ${perceptualValue(hex)}%) — ${actionLabel}`}
              onClick={() => onPick(hex)}
            >
              {isBase && (
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ background: contrast(hex) }}
                />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
