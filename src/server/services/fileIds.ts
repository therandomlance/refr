import "server-only";
import path from "node:path";
import { db } from "refr/server/db";
import { canonicalFiletypeExt, FILETYPE_EXTENSIONS } from "refr/lib/keywords";

const KNOWN_EXTS = new Set<string>(FILETYPE_EXTENSIONS);
const CHUNK = 500;

/** Canonical lowercase extension for `File.ext` ('jpg', 'png', 'gif', 'mp4', ...), or null if unknown. */
export function canonicalExtFromPath(filePath: string): string | null {
  const raw = path.extname(filePath).slice(1).toLowerCase();
  if (!raw || !KNOWN_EXTS.has(raw)) return null;
  return canonicalFiletypeExt(raw);
}

/** Resolve one external SHA-256 hash to its internal integer File.id (or null). */
export async function resolveFileId(hash: string): Promise<number | null> {
  const row = await db.file.findUnique({ where: { hash }, select: { id: true } });
  return row?.id ?? null;
}

/** Batch-resolve external SHA-256 hashes → internal integer File.id map. */
export async function resolveFileIds(hashes: readonly string[]): Promise<Map<string, number>> {
  const unique = [...new Set(hashes)];
  const map = new Map<string, number>();
  if (unique.length === 0) return map;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const slice = unique.slice(i, i + CHUNK);
    const rows = await db.$queryRawUnsafe<{ id: number; hash: string }[]>(
      `SELECT id, hash FROM File WHERE hash IN (${slice.map(() => "?").join(",")})`,
      ...slice,
    );
    for (const r of rows) map.set(r.hash, Number(r.id));
  }
  return map;
}

/** Batch-resolve internal integer File.id → external SHA-256 hash map. */
export async function resolveHashes(ids: readonly number[]): Promise<Map<number, string>> {
  const unique = [...new Set(ids)];
  const map = new Map<number, string>();
  if (unique.length === 0) return map;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const slice = unique.slice(i, i + CHUNK);
    const rows = await db.$queryRawUnsafe<{ id: number; hash: string }[]>(
      `SELECT id, hash FROM File WHERE id IN (${slice.map(() => "?").join(",")})`,
      ...slice,
    );
    for (const r of rows) map.set(Number(r.id), r.hash);
  }
  return map;
}
