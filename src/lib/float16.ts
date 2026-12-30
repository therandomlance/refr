/**
 * Fast IEEE-754 binary16 (float16) ↔ float32 conversion for compact CLIP/PE-Core
 * embedding storage (2 bytes/dim instead of 4 bytes/dim; ~0.0003 cosine error on
 * L2-normalized unit vectors). Pure, dependency-free, client- and server-safe.
 */

const f32View = new Float32Array(1);
const u32View = new Uint32Array(f32View.buffer);

/** Convert one IEEE-754 float32 to a 16-bit unsigned integer holding IEEE-754 binary16 (round-to-nearest-even). */
export function float32ToFloat16Bits(val: number): number {
  f32View[0] = val;
  const x = u32View[0]!;
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  const mant = x & 0x007fffff;

  if (exp === 0xff) {
    // Inf or NaN
    return sign | 0x7c00 | (mant ? (mant >>> 13) || 1 : 0);
  }
  const newExp = exp - 112; // 127 - 15
  if (newExp <= 0) {
    // Subnormal or underflow to zero
    if (newExp < -10) return sign;
    const m = mant | 0x00800000;
    const shift = 14 - newExp;
    const roundBit = 1 << (shift - 1);
    const stickyMask = roundBit - 1;
    let res = m >>> shift;
    const rem = m & (roundBit | stickyMask);
    if (rem > roundBit || (rem === roundBit && (res & 1))) res++;
    return sign | res;
  }
  if (newExp >= 31) {
    // Overflow to Inf
    return sign | 0x7c00;
  }
  let res = (newExp << 10) | (mant >>> 13);
  const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (res & 1))) res++;
  return sign | res;
}

/** Convert a 16-bit IEEE-754 binary16 bit pattern back to a JS float32 number. */
export function float16BitsToFloat32(h: number): number {
  const sign = (h & 0x8000) << 16;
  const exp = (h >>> 10) & 0x1f;
  const mant = h & 0x03ff;

  if (exp === 0) {
    if (mant === 0) {
      u32View[0] = sign;
      return f32View[0]!;
    }
    // Subnormal float16 -> normalized float32
    let m = mant;
    let e = 113; // 127 - 14
    while ((m & 0x0400) === 0) {
      m <<= 1;
      e--;
    }
    m &= 0x03ff;
    u32View[0] = sign | (e << 23) | (m << 13);
    return f32View[0]!;
  }
  if (exp === 31) {
    u32View[0] = sign | 0x7f800000 | (mant << 13);
    return f32View[0]!;
  }
  u32View[0] = sign | ((exp + 112) << 23) | (mant << 13);
  return f32View[0]!;
}

/** Encode a Float32Array into little-endian float16 bytes (2 bytes per element). */
export function encodeFloat16(v: Float32Array): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(v.length * 2);
  const dv = new DataView(buf);
  for (let i = 0; i < v.length; i++) {
    dv.setUint16(i * 2, float32ToFloat16Bits(v[i]!), true);
  }
  return new Uint8Array(buf);
}

/** Decode little-endian float16 bytes into a Float32Array. */
export function decodeFloat16(bytes: Uint8Array): Float32Array {
  const n = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(n);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i++) {
    out[i] = float16BitsToFloat32(dv.getUint16(i * 2, true));
  }
  return out;
}

/** Decode a FileEmbedding vector blob given `fmt` (1 = float16 LE, 0 = float32 LE). */
export function decodeEmbeddingVector(bytes: Uint8Array, fmt: number): Float32Array {
  if (fmt === 1) return decodeFloat16(bytes);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}
