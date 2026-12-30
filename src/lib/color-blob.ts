import { hexToRgb, rgbToHex } from "./color";

/**
 * Compact binary encoding for per-file dominant color swatches (stored 1 row/file in FileColor).
 * Layout per swatch (20 bytes, little-endian):
 *   0..3:  float32 L (OKLab)
 *   4..7:  float32 a (OKLab)
 *   8..11: float32 b (OKLab)
 *  12..15: float32 weight [0..1]
 *  16:     uint8 r [0..255]
 *  17:     uint8 g [0..255]
 *  18:     uint8 b [0..255]
 *  19:     uint8 pad (0)
 */
export const SWATCH_BYTES = 20;

export type PackedSwatch = {
  rank: number;
  hex: string;
  l: number;
  a: number;
  b: number;
  weight: number;
};

/** Pack swatches (sorted by rank ASC) into a compact Uint8Array<ArrayBuffer>. */
export function encodeSwatches(swatches: readonly PackedSwatch[]): Uint8Array<ArrayBuffer> {
  const ordered = swatches.length > 1 ? [...swatches].sort((x, y) => x.rank - y.rank) : swatches;
  const buf = new ArrayBuffer(ordered.length * SWATCH_BYTES);
  const dv = new DataView(buf);
  for (let i = 0; i < ordered.length; i++) {
    const s = ordered[i]!;
    const off = i * SWATCH_BYTES;
    dv.setFloat32(off, s.l, true);
    dv.setFloat32(off + 4, s.a, true);
    dv.setFloat32(off + 8, s.b, true);
    dv.setFloat32(off + 12, s.weight, true);
    const rgb = hexToRgb(s.hex) ?? [0, 0, 0];
    dv.setUint8(off + 16, rgb[0]);
    dv.setUint8(off + 17, rgb[1]);
    dv.setUint8(off + 18, rgb[2]);
    dv.setUint8(off + 19, 0);
  }
  return new Uint8Array(buf);
}

/** Decode packed swatch bytes back to ordered DominantSwatch records. */
export function decodeSwatches(bytes: Uint8Array): PackedSwatch[] {
  const n = Math.floor(bytes.byteLength / SWATCH_BYTES);
  if (n === 0) return [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Array<PackedSwatch>(n);
  for (let i = 0; i < n; i++) {
    const off = i * SWATCH_BYTES;
    out[i] = {
      rank: i,
      l: dv.getFloat32(off, true),
      a: dv.getFloat32(off + 4, true),
      b: dv.getFloat32(off + 8, true),
      weight: dv.getFloat32(off + 12, true),
      hex: rgbToHex(dv.getUint8(off + 16), dv.getUint8(off + 17), dv.getUint8(off + 18)),
    };
  }
  return out;
}
