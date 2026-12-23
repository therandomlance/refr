"use client";

import { useRef, useState } from "react";
import {
  colorTemperature,
  HARMONY_LABELS,
  harmonyColors,
  hexToHsl,
  hslToHex,
  perceptualValue,
  type HarmonyKind,
} from "refr/lib/color";
import { contrast, MAX_PALETTE_COLORS } from "refr/lib/palette-colors";

const WHEEL_SIZE = 200;
const WHEEL_R = WHEEL_SIZE / 2 - 12;
const HARMONY_KEYS: HarmonyKind[] = [
  "complementary",
  "split",
  "analogous",
  "triadic",
  "tetradic",
  "monochromatic",
];

function polar(hDeg: number, sat: number): { x: number; y: number } {
  // 0° at top (12 o'clock), clockwise — matches CSS conic-gradient(from 0deg)
  const rad = ((hDeg - 90) * Math.PI) / 180;
  const r = Math.max(0, Math.min(1, sat)) * WHEEL_R;
  return { x: WHEEL_SIZE / 2 + Math.cos(rad) * r, y: WHEEL_SIZE / 2 + Math.sin(rad) * r };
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
  const [harmony, setHarmony] = useState<HarmonyKind>("complementary");
  const wheelRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const safeIdx = Math.max(0, Math.min(colors.length - 1, activeIdx));
  const baseHex = colors[safeIdx] ?? "#888888";
  const baseHsl = hexToHsl(baseHex) ?? { h: 0, s: 0, l: 0.5 };
  const companions = harmonyColors(baseHex, harmony);

  const pickWheelAt = (clientX: number, clientY: number) => {
    const el = wheelRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const dx = clientX - (r.left + r.width / 2);
    const dy = clientY - (r.top + r.height / 2);
    const dist = Math.hypot(dx, dy);
    const maxR = (r.width / 2) * (WHEEL_R / (WHEEL_SIZE / 2));
    const sat = Math.max(0, Math.min(1, dist / maxR));
    const deg = (((Math.atan2(dy, dx) * 180) / Math.PI + 90) % 360 + 360) % 360;
    onChangeColor(safeIdx, hslToHex(deg, sat, Math.max(0.12, Math.min(0.88, baseHsl.l))));
  };

  const basePt = polar(baseHsl.h, baseHsl.s);
  const compPts = companions.map((hex) => {
    const h = hexToHsl(hex) ?? { h: 0, s: 0, l: 0.5 };
    return { hex, pt: polar(h.h, h.s) };
  });
  const canAddCount = Math.max(0, MAX_PALETTE_COLORS - colors.length);

  return (
    <div className="color-wheel-panel scroll-thin flex w-full shrink-0 flex-col gap-3 overflow-y-auto rounded-lg border border-line-subtle bg-surface-1 p-3 lg:w-72">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">Color wheel</span>
        <span className="text-[11px] text-fg-muted">
          Swatch #{safeIdx + 1} · {colorTemperature(baseHex)} · L {perceptualValue(baseHex)}%
        </span>
      </div>

      {/* Interactive HSL wheel with palette dots & harmony lines */}
      <div className="flex justify-center">
        <div
          ref={wheelRef}
          className="color-wheel-disk"
          style={{ width: WHEEL_SIZE, height: WHEEL_SIZE }}
          title="Click or drag on the wheel to adjust hue & saturation of the selected swatch"
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("[data-wheel-dot]")) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            dragging.current = true;
            pickWheelAt(e.clientX, e.clientY);
          }}
          onPointerMove={(e) => {
            if (dragging.current) pickWheelAt(e.clientX, e.clientY);
          }}
          onPointerUp={() => { dragging.current = false; }}
          onPointerCancel={() => { dragging.current = false; }}
        >
          <div className="color-wheel-bg" style={{ inset: 12 }} />
          <svg
            width={WHEEL_SIZE}
            height={WHEEL_SIZE}
            viewBox={`0 0 ${WHEEL_SIZE} ${WHEEL_SIZE}`}
            className="pointer-events-none absolute inset-0"
          >
            {/* Harmony guide lines */}
            {compPts.map((c, i) => (
              <line
                key={i}
                x1={basePt.x}
                y1={basePt.y}
                x2={c.pt.x}
                y2={c.pt.y}
                stroke="rgba(255,255,255,0.75)"
                strokeWidth="1.5"
                strokeDasharray="3 3"
              />
            ))}
            {/* Suggested companion markers */}
            {compPts.map((c, i) => (
              <circle
                key={`h-${i}`}
                cx={c.pt.x}
                cy={c.pt.y}
                r={6}
                fill={c.hex}
                stroke="#ffffff"
                strokeWidth="2"
                strokeDasharray="2 1.5"
              />
            ))}
            {/* Existing palette swatches */}
            {colors.map((hex, i) => {
              const hsl = hexToHsl(hex) ?? { h: 0, s: 0, l: 0.5 };
              const pt = polar(hsl.h, hsl.s);
              const isSel = i === safeIdx;
              return (
                <g
                  key={i}
                  data-wheel-dot={i}
                  style={{ pointerEvents: "all", cursor: "pointer" }}
                  onClick={() => onSelectIdx(i)}
                >
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={isSel ? 10 : 7.5}
                    fill={hex}
                    stroke={isSel ? "var(--accent)" : "#ffffff"}
                    strokeWidth={isSel ? 2.5 : 1.5}
                  />
                  <text
                    x={pt.x}
                    y={pt.y}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fontSize={isSel ? 9 : 8}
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

      {/* Harmony selector */}
      <div className="flex flex-col gap-1.5">
        <span className="text-[11px] font-medium text-fg-muted">Harmony from swatch #{safeIdx + 1}</span>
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
      </div>

      {/* Companion suggestions */}
      <div className="flex flex-col gap-1.5">
        {companions.map((hex, i) => (
          <div key={`${hex}-${i}`} className="flex items-center gap-2 rounded border border-line-subtle bg-surface-2 px-2 py-1">
            <span className="h-5 w-5 shrink-0 rounded border border-line-strong" style={{ background: hex }} />
            <div className="min-w-0 flex-1">
              <div className="font-mono text-[11px]">{hex.toUpperCase()}</div>
              <div className="text-[10px] text-fg-subtle">{colorTemperature(hex)} · L {perceptualValue(hex)}%</div>
            </div>
            <button
              type="button"
              className="btn"
              style={{ padding: "2px 6px", fontSize: 11 }}
              title={`Replace swatch #${safeIdx + 1}`}
              onClick={() => onChangeColor(safeIdx, hex)}
            >
              Use
            </button>
            <button
              type="button"
              className="btn"
              style={{ padding: "2px 6px", fontSize: 11 }}
              disabled={canAddCount <= 0}
              title="Append to palette"
              onClick={() => onAddColor(hex)}
            >
              + Add
            </button>
          </div>
        ))}
        {companions.length > 1 && canAddCount > 0 && (
          <button
            type="button"
            className="btn"
            style={{ fontSize: 11, padding: "4px 8px" }}
            onClick={() => onAddMany(companions.slice(0, canAddCount))}
          >
            + Add all {Math.min(companions.length, canAddCount)} harmony colors
          </button>
        )}
      </div>

      {/* Value contrast check (perceptual grayscale strip) */}
      <div className="flex flex-col gap-1 border-t border-line-subtle pt-2">
        <span className="text-[11px] font-medium text-fg-muted">Value check (OKLab L%)</span>
        <div className="flex h-7 overflow-hidden rounded border border-line-subtle">
          {colors.map((hex, i) => {
            const pct = perceptualValue(hex);
            const g = Math.round((pct / 100) * 255);
            const grayHex = `rgb(${g}, ${g}, ${g})`;
            return (
              <button
                key={i}
                type="button"
                className="flex flex-1 items-center justify-center font-mono text-[10px] font-semibold"
                style={{
                  background: grayHex,
                  color: pct > 55 ? "#000" : "#fff",
                  outline: i === safeIdx ? "2px solid var(--accent)" : "none",
                  outlineOffset: -2,
                }}
                title={`Swatch #${i + 1}: ${hex.toUpperCase()} (${colorTemperature(hex)}, L ${pct}%)`}
                onClick={() => onSelectIdx(i)}
              >
                {pct}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
