"use client";

import {
  aabb,
  NO_STUDY,
  resolveArrow,
  unionAabb,
  type Arrow,
  type Board,
  type BoardColor,
  type BoardItem,
  type Box,
  type ImageItem,
  type PaletteItem,
  type TextItem,
} from "refr/lib/boards";
import { contrast, exportFileName } from "refr/lib/palette-colors";
import { thumbUrl } from "refr/lib/thumbs";

const MAX_EXPORT_DIM = 4096;
const PAD = 48;
const TEXT_PX = { s: 13, m: 16, l: 22, xl: 32 } as const;
const ARROW_PX = { s: 2, m: 4, l: 7 } as const;

type ThemeColors = {
  bg: string;
  card: string;
  line: string;
  accentSoft: string;
  byName: Record<BoardColor, string>;
  fontSans: string;
  fontMono: string;
};

function readTheme(): ThemeColors {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    bg: v("--surface-0", "#111214"),
    card: v("--surface-2", "#1c1e22"),
    line: v("--line-subtle", "rgba(255,255,255,0.12)"),
    accentSoft: v("--accent-soft", "rgba(139,92,246,0.18)"),
    byName: {
      fg: v("--fg", "#f3f4f6"),
      muted: v("--fg-muted", "#9ca3af"),
      accent: v("--accent", "#8b5cf6"),
      danger: v("--danger", "#ef4444"),
    },
    fontSans: cs.fontFamily || "system-ui, sans-serif",
    fontMono: v("--font-mono", "ui-monospace, monospace"),
  };
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

/** Posterize an offscreen canvas in place to N luminance steps (mirrors SVG StudyFilterDefs). */
function applyValueSteps(canvas: HTMLCanvasElement, steps: number) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  const denom = Math.max(1, steps - 1);
  for (let i = 0; i < d.length; i += 4) {
    const lum = (0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!) / 255;
    const q = Math.round(Math.min(denom, Math.floor(lum * steps)) / denom * 255);
    d[i] = q;
    d[i + 1] = q;
    d[i + 2] = q;
  }
  ctx.putImageData(img, 0, 0);
}

function drawImageItem(
  ctx: CanvasRenderingContext2D,
  item: ImageItem,
  box: Box,
  img: HTMLImageElement,
  scale: number,
) {
  const s = item.study ?? NO_STUDY;
  const c = item.crop ?? { x: 0, y: 0, w: 1, h: 1 };
  const sx = c.x * img.naturalWidth;
  const sy = c.y * img.naturalHeight;
  const sw = c.w * img.naturalWidth;
  const sh = c.h * img.naturalHeight;

  ctx.save();
  ctx.translate(box.x + box.w / 2, box.y + box.h / 2);
  if (item.rot) ctx.rotate((item.rot * Math.PI) / 180);
  if (item.flipX) ctx.scale(-1, 1);

  if (s.value > 0) {
    const ow = Math.max(1, Math.min(1024, Math.round(box.w * scale)));
    const oh = Math.max(1, Math.min(1024, Math.round(box.h * scale)));
    const off = document.createElement("canvas");
    off.width = ow;
    off.height = oh;
    const octx = off.getContext("2d")!;
    if (s.blur) octx.filter = `blur(${Math.max(1, 6 * (ow / Math.max(1, box.w)))}px)`;
    octx.drawImage(img, sx, sy, sw, sh, 0, 0, ow, oh);
    applyValueSteps(off, s.value);
    ctx.drawImage(off, -box.w / 2, -box.h / 2, box.w, box.h);
  } else {
    const filters = [s.gray ? "grayscale(1)" : "", s.blur ? "blur(6px)" : ""].filter(Boolean);
    if (filters.length) ctx.filter = filters.join(" ");
    ctx.drawImage(img, sx, sy, sw, sh, -box.w / 2, -box.h / 2, box.w, box.h);
    ctx.filter = "none";
  }

  if (s.grid !== "off") {
    const fracs = s.grid === "thirds" ? [1 / 3, 2 / 3] : [0.25, 0.5, 0.75];
    const lw = Math.max(1, 1.5 / scale);
    ctx.beginPath();
    for (const f of fracs) {
      const gx = -box.w / 2 + box.w * f;
      const gy = -box.h / 2 + box.h * f;
      ctx.moveTo(gx, -box.h / 2);
      ctx.lineTo(gx, box.h / 2);
      ctx.moveTo(-box.w / 2, gy);
      ctx.lineTo(box.w / 2, gy);
    }
    ctx.strokeStyle = "rgba(0,0,0,0.45)";
    ctx.lineWidth = lw * 2;
    ctx.stroke();
    ctx.strokeStyle = "rgba(255,255,255,0.75)";
    ctx.lineWidth = lw;
    ctx.stroke();
  }
  ctx.restore();
}

function drawTextItem(ctx: CanvasRenderingContext2D, item: TextItem, theme: ThemeColors) {
  ctx.save();
  if (item.bg !== "none") {
    drawRoundedRect(ctx, item.x, item.y, item.w, item.h, 8);
    ctx.fillStyle = item.bg === "accent" ? theme.accentSoft : theme.card;
    ctx.fill();
    if (item.bg === "card") {
      ctx.strokeStyle = theme.line;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }
  const fontSize = TEXT_PX[item.size];
  const lineH = fontSize * 1.45;
  const padX = 14;
  const padY = 10;
  const maxW = Math.max(20, item.w - padX * 2);
  ctx.font = `${fontSize}px ${theme.fontSans}`;
  ctx.fillStyle = theme.byName[item.color];
  ctx.textBaseline = "top";
  ctx.textAlign = item.align;

  // Strip basic markdown punctuation for clean canvas text
  const plain = item.text
    .replace(/^#{1,3}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");

  const lines: string[] = [];
  for (const para of plain.split("\n")) {
    if (!para) {
      lines.push("");
      continue;
    }
    let cur = "";
    for (const word of para.split(/\s+/)) {
      const test = cur ? `${cur} ${word}` : word;
      if (ctx.measureText(test).width > maxW && cur) {
        lines.push(cur);
        cur = word;
      } else {
        cur = test;
      }
    }
    if (cur) lines.push(cur);
  }

  const anchorX = item.align === "center" ? item.x + item.w / 2 : item.align === "right" ? item.x + item.w - padX : item.x + padX;
  let y = item.y + padY;
  for (const line of lines) {
    ctx.fillText(line, anchorX, y, maxW);
    y += lineH;
  }
  ctx.restore();
}

function drawPaletteItem(ctx: CanvasRenderingContext2D, item: PaletteItem, theme: ThemeColors) {
  ctx.save();
  drawRoundedRect(ctx, item.x, item.y, item.w, item.h, 8);
  ctx.save();
  ctx.clip();

  const headerH = item.name ? Math.min(28, item.h * 0.28) : 0;
  if (headerH > 0) {
    ctx.fillStyle = theme.card;
    ctx.fillRect(item.x, item.y, item.w, headerH);
    ctx.fillStyle = theme.byName.fg;
    ctx.font = `600 ${Math.max(10, Math.min(14, headerH * 0.52))}px ${theme.fontSans}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText(item.name, item.x + 10, item.y + headerH / 2, Math.max(20, item.w - 20));
  }

  const sy = item.y + headerH;
  const sh = Math.max(1, item.h - headerH);
  const n = item.colors.length;
  item.colors.forEach((hex, idx) => {
    const rx = item.layout === "horizontal" ? item.x + (idx * item.w) / n : item.x;
    const ry = item.layout === "horizontal" ? sy : sy + (idx * sh) / n;
    const rw = item.layout === "horizontal" ? item.w / n : item.w;
    const rh = item.layout === "horizontal" ? sh : sh / n;
    ctx.fillStyle = hex;
    ctx.fillRect(rx, ry, rw + 0.5, rh + 0.5);

    if (item.showHex && Math.min(rw, rh) >= 20) {
      ctx.fillStyle = contrast(hex);
      const fs = Math.max(9, Math.min(13, (item.layout === "horizontal" ? rw * 0.16 : rh * 0.36)));
      ctx.font = `600 ${fs}px ${theme.fontMono}`;
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      ctx.fillText(hex.toUpperCase(), rx + rw / 2, ry + rh / 2, Math.max(10, rw - 6));
    }
  });

  ctx.restore();
  drawRoundedRect(ctx, item.x, item.y, item.w, item.h, 8);
  ctx.strokeStyle = theme.line;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

function drawArrow(ctx: CanvasRenderingContext2D, arrow: Arrow, from: { x: number; y: number }, to: { x: number; y: number }, theme: ThemeColors) {
  const w = ARROW_PX[arrow.width];
  const len = Math.hypot(to.x - from.x, to.y - from.y) || 1;
  const ux = (to.x - from.x) / len;
  const uy = (to.y - from.y) / len;
  const nx = -uy;
  const ny = ux;
  const head = Math.min(len / 2, 8 + w * 3);
  const endHead = arrow.heads !== "none";
  const startHead = arrow.heads === "both";
  const ax = startHead ? from.x + ux * head * 0.7 : from.x;
  const ay = startHead ? from.y + uy * head * 0.7 : from.y;
  const bx = endHead ? to.x - ux * head * 0.7 : to.x;
  const by = endHead ? to.y - uy * head * 0.7 : to.y;

  ctx.save();
  ctx.strokeStyle = theme.byName[arrow.color];
  ctx.fillStyle = theme.byName[arrow.color];
  ctx.lineWidth = w;
  ctx.lineCap = "round";
  if (arrow.dashed) ctx.setLineDash([w * 3, w * 2.5]);
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.stroke();
  ctx.setLineDash([]);

  const drawHead = (tipX: number, tipY: number, dx: number, dy: number) => {
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(tipX - dx * head + nx * head * 0.55, tipY - dy * head + ny * head * 0.55);
    ctx.lineTo(tipX - dx * head - nx * head * 0.55, tipY - dy * head - ny * head * 0.55);
    ctx.closePath();
    ctx.fill();
  };
  if (endHead) drawHead(to.x, to.y, ux, uy);
  if (startHead) drawHead(from.x, from.y, -ux, -uy);
  ctx.restore();
}

/**
 * Render the board (or a selected subset of its items) to a PNG download.
 * Uses full-res originals when available (falling back to thumbnails for videos/missing).
 */
export async function exportBoardPng(
  boardName: string,
  board: Board,
  boxOf: (it: BoardItem) => Box,
  isImageFile: (fileId: string) => boolean,
  onlyIds?: Set<string>,
): Promise<boolean> {
  const items = onlyIds && onlyIds.size > 0 ? board.items.filter((i) => onlyIds.has(i.id)) : board.items;
  if (items.length === 0) return false;

  const itemIds = new Set(items.map((i) => i.id));
  const byId = new Map(board.items.map((i) => [i.id, i]));
  const boxLookup = (id: string) => {
    const it = byId.get(id);
    return it ? boxOf(it) : null;
  };
  const arrows = onlyIds && onlyIds.size > 0
    ? board.arrows.filter((a) => onlyIds.has(a.id) || (("item" in a.from && itemIds.has(a.from.item)) && ("item" in a.to && itemIds.has(a.to.item))))
    : board.arrows;

  const bounds = unionAabb(items.map((it) => aabb(boxOf(it))));
  const worldW = Math.max(1, bounds.x1 - bounds.x0) + PAD * 2;
  const worldH = Math.max(1, bounds.y1 - bounds.y0) + PAD * 2;
  const scale = Math.min(2, MAX_EXPORT_DIM / Math.max(worldW, worldH));
  const outW = Math.max(1, Math.round(worldW * scale));
  const outH = Math.max(1, Math.round(worldH * scale));

  // Preload unique image files
  const uniqueFiles = [...new Set(items.flatMap((i) => (i.kind === "image" ? [i.fileId] : [])))];
  const loaded = new Map<string, HTMLImageElement>();
  await Promise.all(
    uniqueFiles.map(async (fid) => {
      const src = isImageFile(fid) ? `/api/file/${fid}` : thumbUrl(fid);
      const img = (await loadImage(src)) ?? (await loadImage(thumbUrl(fid)));
      if (img) loaded.set(fid, img);
    }),
  );

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d")!;
  const theme = readTheme();

  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, outW, outH);

  ctx.save();
  ctx.scale(scale, scale);
  ctx.translate(PAD - bounds.x0, PAD - bounds.y0);

  for (const it of items) {
    if (it.kind === "image") {
      const img = loaded.get(it.fileId);
      if (img) drawImageItem(ctx, it, boxOf(it), img, scale);
    } else if (it.kind === "text") {
      drawTextItem(ctx, it, theme);
    } else {
      drawPaletteItem(ctx, it, theme);
    }
  }

  for (const ar of arrows) {
    const r = resolveArrow(ar, boxLookup);
    if (r) drawArrow(ctx, ar, r.from, r.to, theme);
  }
  ctx.restore();

  const a = document.createElement("a");
  a.href = canvas.toDataURL("image/png");
  a.download = exportFileName(boardName, "png");
  a.click();
  return true;
}
