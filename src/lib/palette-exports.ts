/**
 * Art-app palette file exporters:
 *   - .gpl      (GIMP / Krita / Inkscape)
 *   - .ase      (Adobe Swatch Exchange — Photoshop / Illustrator / Clip Studio / Affinity)
 *   - .swatches (Procreate — ZIP archive containing Swatches.json)
 * Pure binary/text builders are exported so unit tests can inspect exact output.
 */
import { hexToRgb, rgbToHsb } from "./color";
import { exportFileName } from "./palette-colors";

/** GIMP / Krita .gpl text format. */
export function buildGpl(name: string, colors: string[]): string {
  const cleanName = name.replace(/[\r\n]+/g, " ").trim() || "Palette";
  const cols = Math.max(1, Math.min(8, colors.length));
  const lines = [
    "GIMP Palette",
    `Name: ${cleanName}`,
    `Columns: ${cols}`,
    "#",
  ];
  for (const hex of colors) {
    const rgb = hexToRgb(hex);
    if (!rgb) continue;
    const [r, g, b] = rgb;
    lines.push(
      `${String(r).padStart(3, " ")} ${String(g).padStart(3, " ")} ${String(b).padStart(3, " ")}\t${hex.toUpperCase()}`,
    );
  }
  return lines.join("\n") + "\n";
}

/** Adobe Swatch Exchange (.ase) v1.0 binary buffer (big-endian, RGB global swatches). */
export function buildAse(colors: string[]): Uint8Array {
  const entries = colors
    .map((hex) => {
      const rgb = hexToRgb(hex);
      return rgb ? { label: hex.toUpperCase(), rgb } : null;
    })
    .filter((x): x is { label: string; rgb: [number, number, number] } => x !== null);

  // Header: "ASEF" (4) + version 1.0 (4) + blockCount (4) = 12 bytes
  // Per block: type(2) + len(4) + [nameLen(2) + utf16be(2*(n+1)) + "RGB "(4) + 3*f32(12) + colorType(2)]
  const blockBodyLens = entries.map((e) => 2 + (e.label.length + 1) * 2 + 4 + 12 + 2);
  const totalBytes = 12 + blockBodyLens.reduce((s, n) => s + 6 + n, 0);

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  // Signature "ASEF"
  bytes.set([0x41, 0x53, 0x45, 0x46], 0);
  view.setUint16(4, 1, false); // major
  view.setUint16(6, 0, false); // minor
  view.setUint32(8, entries.length, false);

  let off = 12;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const bodyLen = blockBodyLens[i]!;
    view.setUint16(off, 0x0001, false); off += 2; // color entry block
    view.setUint32(off, bodyLen, false); off += 4;
    view.setUint16(off, e.label.length + 1, false); off += 2;
    for (let j = 0; j < e.label.length; j++) {
      view.setUint16(off, e.label.charCodeAt(j), false);
      off += 2;
    }
    view.setUint16(off, 0, false); off += 2; // null terminator
    bytes.set([0x52, 0x47, 0x42, 0x20], off); off += 4; // "RGB "
    view.setFloat32(off, e.rgb[0] / 255, false); off += 4;
    view.setFloat32(off, e.rgb[1] / 255, false); off += 4;
    view.setFloat32(off, e.rgb[2] / 255, false); off += 4;
    view.setUint16(off, 0, false); off += 2; // Global color
  }

  return bytes;
}

// ---------------------------------------------------------------- minimal store-only ZIP for Procreate .swatches

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) {
    c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Package a single uncompressed (stored) file into a standard ZIP archive. */
function buildSingleFileZip(filename: string, content: Uint8Array): Uint8Array {
  const enc = new TextEncoder();
  const nameBytes = enc.encode(filename);
  const crc = crc32(content);
  const size = content.length;

  const localLen = 30 + nameBytes.length + size;
  const centralLen = 46 + nameBytes.length;
  const eocdLen = 22;
  const out = new Uint8Array(localLen + centralLen + eocdLen);
  const v = new DataView(out.buffer);

  // Local file header
  let o = 0;
  v.setUint32(o, 0x04034b50, true); o += 4;
  v.setUint16(o, 20, true); o += 2; // version needed
  v.setUint16(o, 0, true); o += 2; // flags
  v.setUint16(o, 0, true); o += 2; // method 0 = store
  v.setUint16(o, 0, true); o += 2; // mod time
  v.setUint16(o, 0, true); o += 2; // mod date
  v.setUint32(o, crc, true); o += 4;
  v.setUint32(o, size, true); o += 4;
  v.setUint32(o, size, true); o += 4;
  v.setUint16(o, nameBytes.length, true); o += 2;
  v.setUint16(o, 0, true); o += 2; // extra len
  out.set(nameBytes, o); o += nameBytes.length;
  out.set(content, o); o += size;

  // Central directory header
  const cdOffset = o;
  v.setUint32(o, 0x02014b50, true); o += 4;
  v.setUint16(o, 20, true); o += 2; // version made by
  v.setUint16(o, 20, true); o += 2; // version needed
  v.setUint16(o, 0, true); o += 2; // flags
  v.setUint16(o, 0, true); o += 2; // method
  v.setUint16(o, 0, true); o += 2; // time
  v.setUint16(o, 0, true); o += 2; // date
  v.setUint32(o, crc, true); o += 4;
  v.setUint32(o, size, true); o += 4;
  v.setUint32(o, size, true); o += 4;
  v.setUint16(o, nameBytes.length, true); o += 2;
  v.setUint16(o, 0, true); o += 2; // extra
  v.setUint16(o, 0, true); o += 2; // comment
  v.setUint16(o, 0, true); o += 2; // disk start
  v.setUint16(o, 0, true); o += 2; // int attr
  v.setUint32(o, 0, true); o += 4; // ext attr
  v.setUint32(o, 0, true); o += 4; // local header offset
  out.set(nameBytes, o); o += nameBytes.length;

  // End of central directory
  v.setUint32(o, 0x06054b50, true); o += 4;
  v.setUint16(o, 0, true); o += 2;
  v.setUint16(o, 0, true); o += 2;
  v.setUint16(o, 1, true); o += 2;
  v.setUint16(o, 1, true); o += 2;
  v.setUint32(o, centralLen, true); o += 4;
  v.setUint32(o, cdOffset, true); o += 4;
  v.setUint16(o, 0, true);

  return out;
}

/** Procreate .swatches binary (ZIP archive containing Swatches.json). */
export function buildProcreateSwatches(name: string, colors: string[]): Uint8Array {
  const swatches = colors
    .map((hex) => {
      const rgb = hexToRgb(hex);
      if (!rgb) return null;
      const { h, s, b } = rgbToHsb(rgb[0], rgb[1], rgb[2]);
      return { hue: h, saturation: s, brightness: b, alpha: 1, colorSpace: 0 };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  // Pad to 30 slots (Procreate displays a 30-swatch grid) with nulls
  const padded: (typeof swatches[number] | null)[] = [...swatches];
  while (padded.length < 30) padded.push(null);

  const payload = JSON.stringify([{ name: name.trim() || "Palette", swatches: padded }]);
  return buildSingleFileZip("Swatches.json", new TextEncoder().encode(payload));
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportGpl(name: string, colors: string[]) {
  downloadBlob(new Blob([buildGpl(name, colors)], { type: "text/plain;charset=utf-8" }), exportFileName(name, "gpl"));
}

export function exportAse(name: string, colors: string[]) {
  const bytes = buildAse(colors);
  downloadBlob(new Blob([bytes.buffer as ArrayBuffer], { type: "application/octet-stream" }), exportFileName(name, "ase"));
}

export function exportProcreateSwatches(name: string, colors: string[]) {
  const bytes = buildProcreateSwatches(name, colors);
  downloadBlob(new Blob([bytes.buffer as ArrayBuffer], { type: "application/zip" }), exportFileName(name, "swatches"));
}
