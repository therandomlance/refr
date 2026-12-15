"use client";

import { Icon } from "refr/app/_components/icon";
import { VIEWER_SHORTCUTS } from "refr/lib/keyboard";
import { BOARD_COLORS, type AlignMode, type Arrow, type BoardColor, type PaletteItem, type TextItem } from "refr/lib/boards";

type PaneBtn = { label: string; on: boolean; onClick: () => void; content: React.ReactNode; hint?: string; wide?: boolean };

function PaneButton({ label, on, onClick, content, hint, wide }: PaneBtn) {
  return (
    <button
      type="button"
      className={`${on ? "on" : ""}${wide ? " wide" : ""}`}
      aria-pressed={on}
      aria-label={label}
      title={hint ? `${label} (${hint})` : label}
      onClick={onClick}
    >
      {content}
    </button>
  );
}

const Sep = () => <span className="sep" aria-hidden="true" />;

/** Study tools for the selected image(s) — same set and keys as the viewer, saved per image. */
export function StudyPane({
  state,
  canCrop,
  cropping,
  hasCrop,
  onFlip,
  onGray,
  onBlur,
  onValue,
  onGrid,
  onCrop,
  onResetCrop,
}: {
  state: { flip: boolean; gray: boolean; blur: boolean; value: number; grid: "off" | "thirds" | "4x4" };
  canCrop: boolean;
  cropping: boolean;
  hasCrop: boolean;
  onFlip: () => void;
  onGray: () => void;
  onBlur: () => void;
  onValue: () => void;
  onGrid: () => void;
  onCrop: () => void;
  onResetCrop: () => void;
}) {
  const k = (name: keyof typeof VIEWER_SHORTCUTS) => VIEWER_SHORTCUTS[name].hint();
  return (
    <div className="board-pane vertical" role="toolbar" aria-label="Study tools">
      <PaneButton label="Flip horizontally" hint={k("flip")} on={state.flip} onClick={onFlip} content={<Icon name="flip" />} />
      <PaneButton label="Grayscale" hint={k("gray")} on={state.gray} onClick={onGray} content={<Icon name="contrast" />} />
      <PaneButton label="Squint blur" hint={k("blur")} on={state.blur} onClick={onBlur} content={<Icon name="blur" />} />
      <PaneButton
        label={state.value ? `Value steps: ${state.value}` : "Value steps"}
        hint={k("value")}
        on={state.value > 0}
        onClick={onValue}
        content={state.value ? <span className="vstudy-n">{state.value}</span> : <Icon name="steps" />}
      />
      <PaneButton
        label={state.grid === "off" ? "Grid overlay" : `Grid overlay: ${state.grid}`}
        hint={k("grid")}
        on={state.grid !== "off"}
        onClick={onGrid}
        content={<Icon name="gridlines" />}
      />
      {canCrop && (
        <>
          <span className="hsep" aria-hidden="true" />
          <PaneButton label={cropping ? "Finish crop" : "Crop image"} hint="C" on={cropping || hasCrop} onClick={onCrop} content={<Icon name="crop" />} />
        </>
      )}
      {hasCrop && !cropping && (
        <PaneButton label="Reset crop" on={false} onClick={onResetCrop} content={<span className="vstudy-n">1:1</span>} />
      )}
    </div>
  );
}

/** Active crop-mode bar. */
export function CropPane({ hasCrop, onReset, onDone }: { hasCrop: boolean; onReset: () => void; onDone: () => void }) {
  return (
    <div className="board-pane" role="toolbar" aria-label="Crop image">
      <span className="px-2 text-xs text-fg-muted">Drag edges to crop</span>
      {hasCrop && <PaneButton label="Reset crop" on={false} wide onClick={onReset} content={<span className="text-xs">Reset</span>} />}
      <PaneButton label="Done cropping" hint="Enter" on wide onClick={onDone} content={<span className="text-xs font-medium">Done</span>} />
    </div>
  );
}

/** Alignment, distribution, size matching, and auto-pack for multi-item selections. */
export function LayoutPane({
  count,
  onAlign,
  onDistribute,
  onMatchSize,
  onPack,
}: {
  count: number;
  onAlign: (mode: AlignMode) => void;
  onDistribute: (axis: "x" | "y") => void;
  onMatchSize: (dim: "width" | "height") => void;
  onPack: () => void;
}) {
  return (
    <div className="board-pane" role="toolbar" aria-label="Arrange selected items">
      <PaneButton label="Align left edges" on={false} onClick={() => onAlign("left")} content={<Icon name="edge-left" size={16} />} />
      <PaneButton label="Align horizontal centers" on={false} onClick={() => onAlign("centerX")} content={<Icon name="edge-cx" size={16} />} />
      <PaneButton label="Align right edges" on={false} onClick={() => onAlign("right")} content={<Icon name="edge-right" size={16} />} />
      <PaneButton label="Align top edges" on={false} onClick={() => onAlign("top")} content={<Icon name="edge-top" size={16} />} />
      <PaneButton label="Align vertical centers" on={false} onClick={() => onAlign("centerY")} content={<Icon name="edge-cy" size={16} />} />
      <PaneButton label="Align bottom edges" on={false} onClick={() => onAlign("bottom")} content={<Icon name="edge-bottom" size={16} />} />
      {count >= 3 && (
        <>
          <Sep />
          <PaneButton label="Distribute horizontally" on={false} onClick={() => onDistribute("x")} content={<Icon name="dist-x" size={16} />} />
          <PaneButton label="Distribute vertically" on={false} onClick={() => onDistribute("y")} content={<Icon name="dist-y" size={16} />} />
        </>
      )}
      <Sep />
      <PaneButton label="Match width" on={false} onClick={() => onMatchSize("width")} content={<Icon name="match-w" size={16} />} />
      <PaneButton label="Match height" on={false} onClick={() => onMatchSize("height")} content={<Icon name="match-h" size={16} />} />
      <Sep />
      <PaneButton label="Auto-pack selection" on={false} onClick={onPack} content={<Icon name="pack" size={16} />} />
    </div>
  );
}

/** Style and library actions for selected palette swatch strips. */
export function PalettePane({
  palette,
  onChange,
  onSaveToLibrary,
}: {
  palette: PaletteItem;
  onChange: (patch: Partial<PaletteItem>) => void;
  onSaveToLibrary: () => void;
}) {
  return (
    <div className="board-pane" role="toolbar" aria-label="Palette strip">
      <PaneButton
        label="Horizontal stripes"
        on={palette.layout === "horizontal"}
        wide
        onClick={() => onChange({ layout: "horizontal", w: Math.max(palette.w, palette.h), h: Math.min(palette.w, palette.h) })}
        content={<span className="text-xs">Row</span>}
      />
      <PaneButton
        label="Vertical stripes"
        on={palette.layout === "vertical"}
        wide
        onClick={() => onChange({ layout: "vertical", w: Math.min(palette.w, palette.h), h: Math.max(palette.w, palette.h) })}
        content={<span className="text-xs">Col</span>}
      />
      <Sep />
      <PaneButton
        label={palette.showHex ? "Hide hex codes" : "Show hex codes"}
        on={palette.showHex}
        onClick={() => onChange({ showHex: !palette.showHex })}
        content={<span className="vstudy-n">#</span>}
      />
      <Sep />
      <PaneButton label="Save to Palettes library" on={false} wide onClick={onSaveToLibrary} content={<span className="text-xs">Save palette</span>} />
    </div>
  );
}

const COLOR_LABEL: Record<BoardColor, string> = { fg: "Default", muted: "Muted", accent: "Accent", danger: "Red" };

function Swatches({ value, onChange }: { value: BoardColor; onChange: (c: BoardColor) => void }) {
  return (
    <>
      {BOARD_COLORS.map((c) => (
        <PaneButton key={c} label={`Colour: ${COLOR_LABEL[c]}`} on={value === c} onClick={() => onChange(c)} content={<span className={`board-swatch c-${c}`} />} />
      ))}
    </>
  );
}

/** Formatting for the selected text box(es). The first selected box shows the current values. */
export function TextPane({ text, onChange, onEdit }: { text: TextItem; onChange: (patch: Partial<TextItem>) => void; onEdit: () => void }) {
  return (
    <div className="board-pane" role="toolbar" aria-label="Text formatting">
      <PaneButton label="Edit text (double-click or Enter)" on={false} onClick={onEdit} content={<Icon name="text" />} />
      <Sep />
      {(["s", "m", "l", "xl"] as const).map((s) => (
        <PaneButton key={s} label={`Size ${s.toUpperCase()}`} on={text.size === s} onClick={() => onChange({ size: s })} content={<span className="vstudy-n">{s.toUpperCase()}</span>} />
      ))}
      <Sep />
      {(["left", "center", "right"] as const).map((a) => (
        <PaneButton key={a} label={`Align ${a}`} on={text.align === a} onClick={() => onChange({ align: a })} content={<Icon name={`align-${a}`} />} />
      ))}
      <Sep />
      <Swatches value={text.color} onChange={(color) => onChange({ color })} />
      <Sep />
      {(["none", "card", "accent"] as const).map((b) => (
        <PaneButton key={b} label={`Background: ${b}`} on={text.bg === b} onClick={() => onChange({ bg: b })} content={<span className={`board-bg-swatch bg-${b}`} />} />
      ))}
    </div>
  );
}

/** Style for the selected arrow(s). */
export function ArrowPane({ arrow, onChange }: { arrow: Arrow; onChange: (patch: Partial<Arrow>) => void }) {
  return (
    <div className="board-pane" role="toolbar" aria-label="Arrow style">
      {(["s", "m", "l"] as const).map((w) => (
        <PaneButton key={w} label={`Line ${w === "s" ? "thin" : w === "m" ? "medium" : "thick"}`} on={arrow.width === w} onClick={() => onChange({ width: w })}
          content={<span className="board-line-swatch" style={{ height: w === "s" ? 1.5 : w === "m" ? 3 : 5 }} />} />
      ))}
      <PaneButton label="Dashed" on={arrow.dashed} onClick={() => onChange({ dashed: !arrow.dashed })} content={<span className="board-line-swatch dashed" />} />
      <Sep />
      {(["end", "both", "none"] as const).map((h) => (
        <PaneButton key={h} label={`Arrowheads: ${h}`} on={arrow.heads === h} onClick={() => onChange({ heads: h })}
          content={<span className="glyph">{h === "end" ? "→" : h === "both" ? "↔" : "—"}</span>} />
      ))}
      <Sep />
      <Swatches value={arrow.color} onChange={(color) => onChange({ color })} />
    </div>
  );
}
