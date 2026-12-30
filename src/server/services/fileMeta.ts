import "server-only";
import { db } from "refr/server/db";
import { resolveFileId, resolveFileIds } from "./fileIds";

/** Per-file user data in FileMeta (1:1 with File, rows created lazily). */

const CHUNK = 400;

/** Update a file's source URL and/or note. Empty strings clear them. */
export async function setMeta(fileHash: string, patch: { source?: string; note?: string }) {
  const fileId = await resolveFileId(fileHash);
  if (fileId === null) throw new Error(`File not found: ${fileHash}`);
  const data: { source?: string | null; note?: string | null } = {};
  if (patch.source !== undefined) data.source = patch.source.trim() ? patch.source.trim() : null;
  if (patch.note !== undefined) data.note = patch.note.trim() ? patch.note : null;
  await db.fileMeta.upsert({ where: { fileId }, create: { fileId, ...data }, update: data });
}

/** Set or clear the favorite flag on files. `favorite` omitted = toggle: clear
 *  when every file is already a favorite, otherwise set. Unknown ids are ignored. */
export async function setFavorite(fileIds: string[], favorite?: boolean): Promise<{ favorite: boolean; updated: number }> {
  const hashes = [...new Set(fileIds)];
  const idMap = await resolveFileIds(hashes);
  const intIds = hashes.map((h) => idMap.get(h)).filter((id): id is number => id !== undefined);
  if (favorite === undefined) {
    let favs = 0;
    for (let i = 0; i < intIds.length; i += CHUNK) {
      favs += await db.fileMeta.count({ where: { fileId: { in: intIds.slice(i, i + CHUNK) }, favorite: true } });
    }
    favorite = favs < hashes.length;
  }
  let updated = 0;
  for (let i = 0; i < intIds.length; i += CHUNK) {
    const batch = intIds.slice(i, i + CHUNK);
    updated += await db.$executeRawUnsafe(
      `INSERT INTO FileMeta (fileId, favorite)
       SELECT id, ? FROM File WHERE id IN (${batch.map(() => "?").join(",")})
       ON CONFLICT (fileId) DO UPDATE SET favorite = excluded.favorite`,
      favorite, ...batch,
    );
  }
  return { favorite, updated };
}
