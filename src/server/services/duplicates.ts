import "server-only";
import fsp from "node:fs/promises";
import os from "node:os";
import type sharp from "sharp";
import { db } from "refr/server/db";
import { mapConcurrent } from "refr/lib/concurrency";
import { setTags } from "./tags";
import { thumbPath } from "./thumbs";
import { resolveFileId, resolveFileIds } from "./fileIds";

/**
 * Near-duplicate finder. Each image gets a 64-bit difference hash (dHash) of
 * its thumbnail; pairs within a small Hamming distance are candidates. Pairs
 * are found with LSH banding: the hash is split into 4 bands of 16 bits, and
 * by pigeonhole any two hashes ≤ 3 bits apart agree exactly on at least one
 * band, so only same-bucket hashes are compared.
 *
 * Resolving a pair never touches library files: the copy's tags (and favorite,
 * source, note) are merged onto the keeper and the copy is hidden via
 * FileMeta.duplicateOf (see VISIBLE_SQL in search.ts; `is:duplicate` lists them).
 */

export const MAX_DISTANCE = 3;
// near-flat images (popcount ≈ 0 or 64) all look alike to dHash: not duplicates
const MIN_BITS = 4;
// a bucket this large is texture/noise collapsing together, not real copies
const MAX_BUCKET = 400;

// ---------------------------------------------------------------- hashing

let sharpPromise: Promise<typeof sharp> | null = null;
function getSharp() {
  return (sharpPromise ??= import("sharp").then((m) => m.default));
}

const DHASH_CONCURRENCY = Math.max(2, Math.min(os.cpus().length, 8));

/** Compute a 64-bit signed dHash from a 9×8 grayscale pixel buffer. */
export function dhashFromGrayscale9x8(px: Uint8Array): bigint {
  let h = 0n;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      h = (h << 1n) | (px[r * 9 + c]! > px[r * 9 + c + 1]! ? 1n : 0n);
    }
  }
  return BigInt.asIntN(64, h); // stored as a signed SQLite INTEGER
}

/** dHash of an image file: 9×8 grayscale, each bit = left pixel brighter than its right neighbour. */
export async function dhashOf(file: string): Promise<bigint> {
  const sharp = await getSharp();
  // Pass bytes rather than a path so libvips's path cache never returns a
  // pre-regeneration thumbnail after an atomic rename.
  const px = await sharp(await fsp.readFile(file)).grayscale().resize(9, 8, { fit: "fill" }).raw().toBuffer();
  return dhashFromGrayscale9x8(px);
}

type HashWorker = { running: Promise<void> | null; done: number; total: number };
const globalForDup = globalThis as typeof globalThis & { refrDhash?: HashWorker };
const hashWorker = globalForDup.refrDhash ??= { running: null, done: 0, total: 0 };

export function hashStatus() {
  return { running: hashWorker.running !== null, done: hashWorker.done, total: hashWorker.total };
}

/** Single-flight background pass: hash every image whose thumbnail exists but
 *  has no dHash yet. Keyset-paged; files without a thumbnail are skipped and
 *  retried on a later pass (after thumbnail generation drains). */
export function catchUpDhash(): Promise<void> {
  if (hashWorker.running) return hashWorker.running;
  hashWorker.running = (async () => {
    const [{ n }] = await db.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT COUNT(*) AS n FROM File f LEFT JOIN FileMeta m ON m.fileId = f.id
       WHERE f.mediaType = 'image' AND m.dhash IS NULL`,
    ) as [{ n: bigint }];
    hashWorker.total = Number(n);
    hashWorker.done = 0;
    let after = 0;
    for (;;) {
      const rows = await db.$queryRawUnsafe<{ id: number | bigint; hash: string }[]>(
        `SELECT f.id, f.hash FROM File f LEFT JOIN FileMeta m ON m.fileId = f.id
         WHERE f.mediaType = 'image' AND m.dhash IS NULL AND f.id > ?
         ORDER BY f.id LIMIT 200`,
        after,
      );
      if (rows.length === 0) break;
      after = Number(rows[rows.length - 1]!.id);
      const computed = await mapConcurrent(rows, DHASH_CONCURRENCY, async ({ hash }) => {
        const thumb = thumbPath(hash);
        let res: { fileId: string; hash: bigint } | null = null;
        if (await fsp.access(thumb).then(() => true, () => false)) {
          try {
            res = { fileId: hash, hash: await dhashOf(thumb) };
          } catch {
            // unreadable thumbnail — leave unhashed
          }
        }
        hashWorker.done++;
        return res;
      });
      const valid = computed.filter((x): x is { fileId: string; hash: bigint } => x !== null);
      if (valid.length > 0) await storeHashes(valid);
    }
  })().finally(() => {
    hashWorker.running = null;
  });
  return hashWorker.running;
}

export async function storeHashes(entries: readonly { fileId: string; hash: bigint }[]) {
  if (entries.length === 0) return;
  const idMap = await resolveFileIds(entries.map((e) => e.fileId));
  const resolved: { intId: number; dhash: bigint }[] = [];
  for (const e of entries) {
    const intId = idMap.get(e.fileId);
    if (intId !== undefined) resolved.push({ intId, dhash: e.hash });
  }
  const CHUNK = 250;
  for (let i = 0; i < resolved.length; i += CHUNK) {
    const batch = resolved.slice(i, i + CHUNK);
    const placeholders = batch.map(() => "(?, ?)").join(",");
    await db.$executeRawUnsafe(
      `INSERT INTO FileMeta (fileId, dhash) VALUES ${placeholders}
       ON CONFLICT (fileId) DO UPDATE SET dhash = excluded.dhash`,
      ...batch.flatMap((e) => [e.intId, e.dhash]),
    );
  }
}

export async function storeHash(fileId: string, hash: bigint) {
  await storeHashes([{ fileId, hash }]);
}

// ---------------------------------------------------------------- pairs

export type DuplicatePair = { a: string; b: string; distance: number };

function popcount32(x: number): number {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * Every pair of hashes within `maxDistance` bits (≤ 3 guaranteed by the
 * 4×16-bit banding), skipping `dismissed` keys ("a|b", a < b). Pure; exported
 * for tests. Sorted by distance, then ids.
 */
export function findPairs(
  entries: { id: string; hash: bigint }[],
  dismissed = new Set<string>(),
  maxDistance = MAX_DISTANCE,
): DuplicatePair[] {
  const n = entries.length;
  const hi = new Uint32Array(n);
  const lo = new Uint32Array(n);
  const keep: number[] = [];
  for (let i = 0; i < n; i++) {
    const u = BigInt.asUintN(64, entries[i]!.hash);
    hi[i] = Number(u >> 32n);
    lo[i] = Number(u & 0xffffffffn);
    const bits = popcount32(hi[i]!) + popcount32(lo[i]!);
    if (bits >= MIN_BITS && bits <= 64 - MIN_BITS) keep.push(i);
  }
  const seen = new Set<string>();
  const out: DuplicatePair[] = [];
  const bands = [(i: number) => lo[i]! & 0xffff, (i: number) => lo[i]! >>> 16, (i: number) => hi[i]! & 0xffff, (i: number) => hi[i]! >>> 16];
  for (const band of bands) {
    const buckets = new Map<number, number[]>();
    for (const i of keep) {
      const k = band(i);
      const list = buckets.get(k);
      if (list) list.push(i);
      else buckets.set(k, [i]);
    }
    for (const list of buckets.values()) {
      if (list.length < 2 || list.length > MAX_BUCKET) continue;
      for (let x = 0; x < list.length; x++) {
        for (let y = x + 1; y < list.length; y++) {
          const i = list[x]!;
          const j = list[y]!;
          const d = popcount32(hi[i]! ^ hi[j]!) + popcount32(lo[i]! ^ lo[j]!);
          if (d > maxDistance) continue;
          const [a, b] = [entries[i]!.id, entries[j]!.id].sort() as [string, string];
          const key = `${a}|${b}`;
          if (seen.has(key) || dismissed.has(key)) continue;
          seen.add(key);
          out.push({ a, b, distance: d });
        }
      }
    }
  }
  return out.sort((p, q) => p.distance - q.distance || p.a.localeCompare(q.a) || p.b.localeCompare(q.b));
}

type PairCacheState = {
  cache: { stamp: string; pairs: DuplicatePair[] } | null;
  pending: { stamp: string; promise: Promise<DuplicatePair[]> } | null;
};
const globalForDupPairs = globalThis as typeof globalThis & { refrDupPairs?: PairCacheState };
const pairState = (globalForDupPairs.refrDupPairs ??= { cache: null, pending: null });

async function cacheStamp(): Promise<string> {
  const [s] = await db.$queryRawUnsafe<{ hashed: bigint; hidden: bigint; dismissed: bigint; files: bigint }[]>(
    `SELECT (SELECT COUNT(dhash) FROM FileMeta) AS hashed, (SELECT COUNT(duplicateOf) FROM FileMeta) AS hidden,
            (SELECT COUNT(*) FROM DuplicateDismissal) AS dismissed, (SELECT COUNT(*) FROM File) AS files`,
  );
  return `${s!.hashed}|${s!.hidden}|${s!.dismissed}|${s!.files}`;
}

/** Apply a review action to the cached pair list in place instead of letting
 *  the stamp change force a full reload + rescan on the next list call. Only
 *  patches when the cache was current before the write (`before`); otherwise
 *  the next call rebuilds as usual. */
async function patchCache(before: string, drop: (p: DuplicatePair) => boolean) {
  const cache = pairState.cache;
  if (cache?.stamp !== before) return;
  const pairs = cache.pairs.filter((p) => !drop(p));
  const stamp = await cacheStamp();
  if (pairState.cache === cache) pairState.cache = { stamp, pairs };
}

/** All current candidate pairs among visible files. Cached process-wide (with
 *  single-flight deduplication) until hashes, hidden copies or dismissals change. */
async function allPairs(): Promise<DuplicatePair[]> {
  const stamp = await cacheStamp();
  if (pairState.cache?.stamp === stamp) return pairState.cache.pairs;
  if (pairState.pending?.stamp === stamp) return pairState.pending.promise;
  const promise = (async () => {
    const rows = await db.$queryRawUnsafe<{ id: string; dhash: bigint }[]>(
      `SELECT f.hash AS id, m.dhash FROM FileMeta m JOIN File f ON f.id = m.fileId
       WHERE m.dhash IS NOT NULL AND m.duplicateOf IS NULL`,
    );
    const dismissedRows = await db.$queryRawUnsafe<{ a: string; b: string }[]>(
      `SELECT fa.hash AS a, fb.hash AS b
       FROM DuplicateDismissal dd
       JOIN File fa ON fa.id = dd.a
       JOIN File fb ON fb.id = dd.b`,
    );
    const dismissedSet = new Set(
      dismissedRows.map((d) => {
        const [lo, hi] = d.a < d.b ? [d.a, d.b] : [d.b, d.a];
        return `${lo}|${hi}`;
      }),
    );
    const pairs = findPairs(
      rows.map((r) => ({ id: r.id, hash: BigInt(r.dhash) })),
      dismissedSet,
    );
    pairState.cache = { stamp, pairs };
    return pairs;
  })().finally(() => {
    if (pairState.pending?.promise === promise) pairState.pending = null;
  });
  pairState.pending = { stamp, promise };
  return promise;
}

export type PairFile = { id: string; width: number | null; height: number | null; size: number; path: string | null; mediaType: string; tags: number };

/** A page of pairs (optionally only those involving `fileId`), with the file
 *  details the review UI compares. */
export async function listPairs(input: { fileId?: string; offset: number; limit: number }) {
  let pairs = await allPairs();
  if (input.fileId) pairs = pairs.filter((p) => p.a === input.fileId || p.b === input.fileId);
  const page = pairs.slice(input.offset, input.offset + input.limit);
  const ids = [...new Set(page.flatMap((p) => [p.a, p.b]))];
  const files = await db.file.findMany({
    where: { hash: { in: ids } },
    select: {
      hash: true, width: true, height: true, size: true, mediaType: true,
      paths: { select: { path: true }, orderBy: { path: "asc" }, take: 1 },
      _count: { select: { tags: true } },
    },
  });
  const byId = new Map<string, PairFile>(files.map((f) => [f.hash, {
    id: f.hash, width: f.width, height: f.height, size: Number(f.size), mediaType: f.mediaType,
    path: f.paths[0]?.path ?? null, tags: f._count.tags,
  }]));
  return {
    total: pairs.length,
    pairs: page.flatMap((p) => {
      const a = byId.get(p.a);
      const b = byId.get(p.b);
      return a && b ? [{ a, b, distance: p.distance }] : [];
    }),
    hashing: hashStatus(),
  };
}

const filled = (s: string | null | undefined) => (s?.trim() ? s : null);

// review actions run one at a time so each cache patch sees only its own write
let reviewChain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = reviewChain.then(fn, fn);
  reviewChain = run.catch(() => undefined);
  return run;
}

/** Merge `copy` into `keeper` and hide `copy`. Library files are untouched. */
export function resolvePair(keeper: string, copy: string) {
  return serial(() => resolveNow(keeper, copy));
}

async function resolveNow(keeper: string, copy: string) {
  if (keeper === copy) throw new Error("keeper and copy are the same file");
  const idMap = await resolveFileIds([keeper, copy]);
  const keeperId = idMap.get(keeper);
  const copyId = idMap.get(copy);
  if (keeperId === undefined || copyId === undefined) throw new Error("file not found");
  const before = await cacheStamp();
  // a hidden keeper becomes visible again below and may gain pairs: rebuild then
  const keeperHidden = (await db.fileMeta.findUnique({ where: { fileId: keeperId }, select: { duplicateOf: true } }))?.duplicateOf != null;
  const links = await db.fileTag.findMany({ where: { fileId: copyId }, include: { tag: true } });
  if (links.length) await setTags([keeper], links.map((l) => l.tag.name), []);
  await db.$transaction(async (tx) => {
    const [k, c] = await Promise.all([
      tx.fileMeta.findUnique({ where: { fileId: keeperId } }),
      tx.fileMeta.findUnique({ where: { fileId: copyId } }),
    ]);
    await tx.fileMeta.upsert({
      where: { fileId: keeperId },
      create: { fileId: keeperId, favorite: c?.favorite ?? false, source: c?.source ?? null, note: c?.note ?? null },
      update: {
        favorite: (k?.favorite ?? false) || (c?.favorite ?? false),
        source: filled(k?.source) ?? filled(c?.source),
        note: filled(k?.note) ?? filled(c?.note),
        duplicateOf: null,
      },
    });
    await tx.fileMeta.upsert({
      where: { fileId: copyId },
      create: { fileId: copyId, duplicateOf: keeperId },
      update: { duplicateOf: keeperId },
    });
    // copies previously hidden under `copy` now point at the surviving keeper
    await tx.fileMeta.updateMany({ where: { duplicateOf: copyId }, data: { duplicateOf: keeperId } });
  });
  if (!keeperHidden) await patchCache(before, (p) => p.a === copy || p.b === copy);
}

export function dismissPair(x: string, y: string) {
  const [ha, hb] = [x, y].sort() as [string, string];
  return serial(async () => {
    const idMap = await resolveFileIds([ha, hb]);
    const ix = idMap.get(ha);
    const iy = idMap.get(hb);
    if (ix === undefined || iy === undefined) return;
    const [a, b] = ix < iy ? [ix, iy] : [iy, ix];
    const before = await cacheStamp();
    await db.duplicateDismissal.upsert({ where: { a_b: { a, b } }, create: { a, b }, update: {} });
    await patchCache(before, (p) => p.a === ha && p.b === hb);
  });
}

export async function unhide(fileHash: string) {
  const fileId = await resolveFileId(fileHash);
  if (fileId === null) return;
  await db.fileMeta.updateMany({ where: { fileId }, data: { duplicateOf: null } });
}
