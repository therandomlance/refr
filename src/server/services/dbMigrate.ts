import "server-only";
import { db } from "refr/server/db";
import { encodeSwatches, type PackedSwatch } from "refr/lib/color-blob";
import { decodeEmbeddingVector, encodeFloat16 } from "refr/lib/float16";

const TARGET_PAGE_SIZE = 16384;
const AUTO_VACUUM_INCREMENTAL = 2;

type TableInfoRow = { name: string; type: string };

type DbLike = typeof db;

async function tableExists(client: DbLike, name: string): Promise<boolean> {
  const rows = await client.$queryRawUnsafe<{ n: number }[]>(
    `SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = ?`,
    name,
  );
  return rows.length > 0;
}

async function columnNames(client: DbLike, table: string): Promise<Set<string>> {
  const rows = await client.$queryRawUnsafe<TableInfoRow[]>(`PRAGMA table_info("${table}")`);
  return new Set(rows.map((r) => r.name));
}

/**
 * Fallback schema bootstrap & migration when `npx prisma migrate deploy` could not
 * run in production. Idempotent: checks whether `File.hash` already exists before
 * rebuilding tables, ensures all post-migration tables/indexes exist, and drops
 * obsolete legacy indexes without ever recreating them.
 */
async function ensureNormalizedSchema(client: DbLike): Promise<boolean> {
  // Ensure base tables exist in case an older DB missed intermediate migrations
  // before the normalization rebuild runs.
  const fileCols = await columnNames(client, "File");
  let rebuilt = false;

  if (fileCols.size > 0 && !fileCols.has("hash")) {
    // Legacy TEXT-PK database where `prisma migrate deploy` did not run — ensure
    // any intermediate tables exist so the rebuild SQL can migrate all of them.
    await client.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "SuggestionDenial" (
      "tagName" TEXT NOT NULL,
      "fileId" TEXT NOT NULL,
      CONSTRAINT "SuggestionDenial_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
    )`);
    await client.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "FileMeta" (
      "fileId" TEXT NOT NULL PRIMARY KEY,
      "favorite" BOOLEAN NOT NULL DEFAULT false,
      "dhash" BIGINT,
      "duplicateOf" TEXT,
      "source" TEXT,
      "note" TEXT,
      "takenAt" DATETIME,
      "camera" TEXT,
      "exifChecked" BOOLEAN NOT NULL DEFAULT false,
      CONSTRAINT "FileMeta_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
    )`);
    await client.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "DuplicateDismissal" (
      "a" TEXT NOT NULL,
      "b" TEXT NOT NULL,
      PRIMARY KEY ("a", "b")
    )`);
    await client.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "VisualCluster" (
      "id" INTEGER NOT NULL PRIMARY KEY,
      "level" INTEGER NOT NULL,
      "parentId" INTEGER,
      "size" INTEGER NOT NULL,
      "label" TEXT NOT NULL,
      "topTagsJson" TEXT NOT NULL,
      "previewJson" TEXT NOT NULL
    )`);
    await client.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "VisualClusterMember" (
      "clusterId" INTEGER NOT NULL,
      "fileId" TEXT NOT NULL,
      "rank" INTEGER NOT NULL,
      PRIMARY KEY ("clusterId", "fileId"),
      CONSTRAINT "VisualClusterMember_clusterId_fkey" FOREIGN KEY ("clusterId") REFERENCES "VisualCluster" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "VisualClusterMember_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
    )`);
    await client.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "FileColor" (
      "fileId" TEXT NOT NULL,
      "rank" INTEGER NOT NULL,
      "hex" TEXT NOT NULL,
      "l" REAL NOT NULL,
      "a" REAL NOT NULL,
      "b" REAL NOT NULL,
      "weight" REAL NOT NULL,
      PRIMARY KEY ("fileId", "rank"),
      CONSTRAINT "FileColor_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
    )`);

    console.log("[db-migrate] running fallback schema normalization (TEXT PK -> INTEGER PK)...");
    await client.$queryRawUnsafe("PRAGMA foreign_keys = OFF");
    try {
      await client.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`CREATE TABLE "new_File" (
            "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
            "hash" TEXT NOT NULL,
            "size" BIGINT NOT NULL,
            "mtime" DATETIME NOT NULL,
            "width" INTEGER,
            "height" INTEGER,
            "duration" REAL,
            "mediaType" TEXT NOT NULL,
            "ext" TEXT,
            "addedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
          )`);
          await tx.$executeRawUnsafe(`
            WITH path_ext AS (
              SELECT
                "fileId",
                MAX(CASE WHEN lower("path") LIKE '%.gif' THEN 1 ELSE 0 END) AS has_gif,
                MIN("path") AS p
              FROM "FilePath"
              GROUP BY "fileId"
            )
            INSERT INTO "new_File" ("hash", "size", "mtime", "width", "height", "duration", "mediaType", "ext", "addedAt")
            SELECT
              f."id", f."size", f."mtime", f."width", f."height", f."duration", f."mediaType",
              CASE
                WHEN pe.has_gif = 1 THEN 'gif'
                WHEN lower(pe.p) LIKE '%.jpg' OR lower(pe.p) LIKE '%.jpeg' THEN 'jpg'
                WHEN lower(pe.p) LIKE '%.png' THEN 'png'
                WHEN lower(pe.p) LIKE '%.webp' THEN 'webp'
                WHEN lower(pe.p) LIKE '%.avif' THEN 'avif'
                WHEN lower(pe.p) LIKE '%.bmp' THEN 'bmp'
                WHEN lower(pe.p) LIKE '%.tiff' OR lower(pe.p) LIKE '%.tif' THEN 'tiff'
                WHEN lower(pe.p) LIKE '%.svg' THEN 'svg'
                WHEN lower(pe.p) LIKE '%.mp4' THEN 'mp4'
                WHEN lower(pe.p) LIKE '%.webm' THEN 'webm'
                WHEN lower(pe.p) LIKE '%.mkv' THEN 'mkv'
                WHEN lower(pe.p) LIKE '%.mov' THEN 'mov'
                WHEN lower(pe.p) LIKE '%.avi' THEN 'avi'
                ELSE NULL
              END,
              f."addedAt"
            FROM "File" f
            LEFT JOIN path_ext pe ON pe."fileId" = f."id"
            ORDER BY f.rowid
          `);
          await tx.$executeRawUnsafe(`CREATE UNIQUE INDEX "File_hash_key" ON "new_File"("hash")`);

          await tx.$executeRawUnsafe(`CREATE TABLE "new_FilePath" (
            "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
            "path" TEXT NOT NULL,
            "fileId" INTEGER NOT NULL,
            "size" BIGINT NOT NULL,
            "mtime" DATETIME NOT NULL,
            CONSTRAINT "FilePath_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
          )`);
          await tx.$executeRawUnsafe(`INSERT INTO "new_FilePath" ("id", "path", "fileId", "size", "mtime")
            SELECT fp."id", fp."path", f."id", fp."size", fp."mtime" FROM "FilePath" fp JOIN "new_File" f ON f."hash" = fp."fileId"`);

          await tx.$executeRawUnsafe(`CREATE TABLE "new_FileTag" (
            "fileId" INTEGER NOT NULL,
            "tagId" INTEGER NOT NULL,
            PRIMARY KEY ("fileId", "tagId"),
            CONSTRAINT "FileTag_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "FileTag_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "Tag" ("id") ON DELETE CASCADE ON UPDATE CASCADE
          )`);
          await tx.$executeRawUnsafe(`INSERT OR IGNORE INTO "new_FileTag" ("fileId", "tagId")
            SELECT f."id", ft."tagId" FROM "FileTag" ft JOIN "new_File" f ON f."hash" = ft."fileId"`);

          await tx.$executeRawUnsafe(`CREATE TABLE "new_FileEmbedding" (
            "fileId" INTEGER NOT NULL PRIMARY KEY,
            "vector" BLOB NOT NULL,
            "fmt" INTEGER NOT NULL DEFAULT 1,
            "model" TEXT NOT NULL,
            "updatedAt" DATETIME NOT NULL,
            CONSTRAINT "FileEmbedding_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
          )`);
          await tx.$executeRawUnsafe(`INSERT INTO "new_FileEmbedding" ("fileId", "vector", "fmt", "model", "updatedAt")
            SELECT f."id", fe."vector", 0, fe."model", fe."updatedAt" FROM "FileEmbedding" fe JOIN "new_File" f ON f."hash" = fe."fileId"`);

          await tx.$executeRawUnsafe(`CREATE TABLE "new_SuggestionDenial" (
            "tagName" TEXT NOT NULL,
            "fileId" INTEGER NOT NULL,
            PRIMARY KEY ("tagName", "fileId"),
            CONSTRAINT "SuggestionDenial_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
          )`);
          await tx.$executeRawUnsafe(`INSERT OR IGNORE INTO "new_SuggestionDenial" ("tagName", "fileId")
            SELECT sd."tagName", f."id" FROM "SuggestionDenial" sd JOIN "new_File" f ON f."hash" = sd."fileId"`);

          await tx.$executeRawUnsafe(`CREATE TABLE "new_FileMeta" (
            "fileId" INTEGER NOT NULL PRIMARY KEY,
            "favorite" BOOLEAN NOT NULL DEFAULT false,
            "dhash" BIGINT,
            "duplicateOf" INTEGER,
            "source" TEXT,
            "note" TEXT,
            "takenAt" DATETIME,
            "camera" TEXT,
            "exifChecked" BOOLEAN NOT NULL DEFAULT false,
            CONSTRAINT "FileMeta_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
          )`);
          await tx.$executeRawUnsafe(`INSERT INTO "new_FileMeta" ("fileId", "favorite", "dhash", "duplicateOf", "source", "note", "takenAt", "camera", "exifChecked")
            SELECT f."id", fm."favorite", fm."dhash", d."id", fm."source", fm."note", fm."takenAt", fm."camera", fm."exifChecked"
            FROM "FileMeta" fm JOIN "new_File" f ON f."hash" = fm."fileId" LEFT JOIN "new_File" d ON d."hash" = fm."duplicateOf"`);

          await tx.$executeRawUnsafe(`CREATE TABLE "new_DuplicateDismissal" (
            "a" INTEGER NOT NULL,
            "b" INTEGER NOT NULL,
            PRIMARY KEY ("a", "b")
          )`);
          await tx.$executeRawUnsafe(`INSERT OR IGNORE INTO "new_DuplicateDismissal" ("a", "b")
            SELECT MIN(ha."id", hb."id"), MAX(ha."id", hb."id")
            FROM "DuplicateDismissal" dd JOIN "new_File" ha ON ha."hash" = dd."a" JOIN "new_File" hb ON hb."hash" = dd."b"
            WHERE ha."id" != hb."id"`);

          await tx.$executeRawUnsafe(`CREATE TABLE "new_VisualClusterMember" (
            "clusterId" INTEGER NOT NULL,
            "fileId" INTEGER NOT NULL,
            "rank" INTEGER NOT NULL,
            PRIMARY KEY ("clusterId", "fileId"),
            CONSTRAINT "VisualClusterMember_clusterId_fkey" FOREIGN KEY ("clusterId") REFERENCES "VisualCluster" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "VisualClusterMember_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
          )`);
          await tx.$executeRawUnsafe(`INSERT OR IGNORE INTO "new_VisualClusterMember" ("clusterId", "fileId", "rank")
            SELECT vcm."clusterId", f."id", vcm."rank" FROM "VisualClusterMember" vcm JOIN "new_File" f ON f."hash" = vcm."fileId"`);

          await tx.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "_FileColor_v1_staging" (
            "fileId" INTEGER NOT NULL, "rank" INTEGER NOT NULL, "hex" TEXT NOT NULL,
            "l" REAL NOT NULL, "a" REAL NOT NULL, "b" REAL NOT NULL, "weight" REAL NOT NULL
          )`);
          await tx.$executeRawUnsafe(`INSERT INTO "_FileColor_v1_staging" ("fileId", "rank", "hex", "l", "a", "b", "weight")
            SELECT f."id", fc."rank", fc."hex", fc."l", fc."a", fc."b", fc."weight" FROM "FileColor" fc JOIN "new_File" f ON f."hash" = fc."fileId"`);

          await tx.$executeRawUnsafe(`CREATE TABLE "new_FileColor" (
            "fileId" INTEGER NOT NULL PRIMARY KEY,
            "swatches" BLOB NOT NULL,
            "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "FileColor_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
          )`);

          for (const t of [
            "FileColor", "VisualClusterMember", "DuplicateDismissal", "FileMeta",
            "SuggestionDenial", "FileEmbedding", "FileTag", "FilePath", "File",
          ]) {
            await tx.$executeRawUnsafe(`DROP TABLE "${t}"`);
          }
          for (const t of [
            "File", "FilePath", "FileTag", "FileEmbedding", "SuggestionDenial",
            "FileMeta", "DuplicateDismissal", "VisualClusterMember", "FileColor",
          ]) {
            await tx.$executeRawUnsafe(`ALTER TABLE "new_${t}" RENAME TO "${t}"`);
          }
        },
        { timeout: 300_000 },
      );
      rebuilt = true;
    } finally {
      await client.$queryRawUnsafe("PRAGMA foreign_keys = ON");
    }
  }

  // Ensure non-File tables and all canonical indexes exist (idempotent).
  await client.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "TagClassifier" (
    "tagId" INTEGER NOT NULL, "variant" TEXT NOT NULL, "model" TEXT NOT NULL,
    "weights" BLOB, "bias" REAL, "positives" INTEGER NOT NULL, "negatives" INTEGER NOT NULL,
    PRIMARY KEY ("tagId", "variant", "model"),
    CONSTRAINT "TagClassifier_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "Tag" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "TagClassifier_variant_model_idx" ON "TagClassifier"("variant", "model")`);
  await client.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "VisualCluster" (
    "id" INTEGER NOT NULL PRIMARY KEY, "level" INTEGER NOT NULL, "parentId" INTEGER,
    "size" INTEGER NOT NULL, "label" TEXT NOT NULL, "topTagsJson" TEXT NOT NULL, "previewJson" TEXT NOT NULL
  )`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualCluster_level_size_idx" ON "VisualCluster"("level", "size")`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualCluster_parentId_idx" ON "VisualCluster"("parentId")`);

  await client.$executeRawUnsafe(`DROP TABLE IF EXISTS "TagCandidate"`);
  await client.$executeRawUnsafe(`DROP TABLE IF EXISTS "TagSweep"`);
  await client.$executeRawUnsafe(`DELETE FROM "Meta" WHERE key = 'tagSweep:lastFull'`);

  // Ensure canonical indexes on all normalized tables
  await client.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "File_hash_key" ON "File"("hash")`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "File_mtime_id_idx" ON "File"("mtime", "id")`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "File_mediaType_mtime_id_idx" ON "File"("mediaType", "mtime", "id")`);
  await client.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "FilePath_path_key" ON "FilePath"("path")`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FilePath_fileId_path_idx" ON "FilePath"("fileId", "path")`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FilePath_path_fileId_idx" ON "FilePath"("path", "fileId")`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileTag_tagId_fileId_idx" ON "FileTag"("tagId", "fileId")`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileEmbedding_model_updatedAt_idx" ON "FileEmbedding"("model", "updatedAt")`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileMeta_favorite_partial_idx" ON "FileMeta"("fileId") WHERE "favorite" = 1`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileMeta_duplicateOf_partial_idx" ON "FileMeta"("fileId") WHERE "duplicateOf" IS NOT NULL`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualClusterMember_clusterId_rank_fileId_idx" ON "VisualClusterMember"("clusterId", "rank", "fileId")`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualClusterMember_fileId_idx" ON "VisualClusterMember"("fileId")`);
  await client.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileColor_updatedAt_idx" ON "FileColor"("updatedAt")`);

  // Drop obsolete / duplicate indexes permanently (never recreate them)
  for (const idx of [
    "File_mediaType_idx",
    "FilePath_fileId_idx",
    "FileMeta_favorite_idx",
    "FileMeta_duplicateOf_idx",
    "FileMeta_favorite_fileId_idx",
    "FileMeta_duplicateOf_fileId_idx",
    "FileMeta_duplicateOf_dhash_fileId_idx",
    "VisualClusterMember_clusterId_rank_idx",
    "FileColor_l_a_b_fileId_idx",
    "FileColor_fileId_l_a_b_weight_idx",
    "Tag_name_idx",
    "SuggestionDenial_tagName_idx",
  ]) {
    await client.$executeRawUnsafe(`DROP INDEX IF EXISTS "${idx}"`);
  }

  return rebuilt;
}

/** Pack staged relational FileColor rows into 1-row-per-file 20B/swatch binary BLOBs. */
export async function packStagedFileColors(client: DbLike = db): Promise<number> {
  if (!(await tableExists(client, "_FileColor_v1_staging"))) return 0;

  const [{ c }] = (await client.$queryRawUnsafe<{ c: bigint | number }[]>(
    `SELECT COUNT(*) AS c FROM "_FileColor_v1_staging"`,
  )) as [{ c: bigint | number }];
  const totalStagedRows = Number(c);
  if (totalStagedRows === 0) {
    await client.$executeRawUnsafe(`DROP TABLE "_FileColor_v1_staging"`);
    return 0;
  }

  console.log(`[db-migrate] packing ${totalStagedRows} staged FileColor rows into binary swatches...`);
  await client.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS "_FileColor_v1_staging_fid_idx" ON "_FileColor_v1_staging"("fileId", "rank")`,
  );

  const now = Date.now();
  let packedFiles = 0;
  let afterId = 0;
  const FILE_BATCH = 2000;

  for (;;) {
    const idRows = await client.$queryRawUnsafe<{ fileId: number | bigint }[]>(
      `SELECT DISTINCT "fileId" FROM "_FileColor_v1_staging" WHERE "fileId" > ? ORDER BY "fileId" ASC LIMIT ?`,
      afterId,
      FILE_BATCH,
    );
    if (idRows.length === 0) break;
    const minId = Number(idRows[0]!.fileId);
    const maxId = Number(idRows[idRows.length - 1]!.fileId);
    afterId = maxId;

    const swatchRows = await client.$queryRawUnsafe<{
      fileId: number | bigint;
      rank: number;
      hex: string;
      l: number;
      a: number;
      b: number;
      weight: number;
    }[]>(
      `SELECT "fileId", "rank", "hex", "l", "a", "b", "weight"
       FROM "_FileColor_v1_staging"
       WHERE "fileId" >= ? AND "fileId" <= ?
       ORDER BY "fileId" ASC, "rank" ASC`,
      minId,
      maxId,
    );

    const byFile = new Map<number, PackedSwatch[]>();
    for (const r of swatchRows) {
      const fid = Number(r.fileId);
      let list = byFile.get(fid);
      if (!list) {
        list = [];
        byFile.set(fid, list);
      }
      list.push({ rank: r.rank, hex: r.hex, l: r.l, a: r.a, b: r.b, weight: r.weight });
    }

    const entries = [...byFile.entries()].map(([fid, swatches]) => ({
      fileId: fid,
      blob: encodeSwatches(swatches),
    }));

    const INSERT_CHUNK = 250;
    await client.$transaction(
      async (tx) => {
        for (let i = 0; i < entries.length; i += INSERT_CHUNK) {
          const chunk = entries.slice(i, i + INSERT_CHUNK);
          const ph = chunk.map(() => "(?, ?, ?)").join(",");
          await tx.$executeRawUnsafe(
            `INSERT INTO "FileColor" ("fileId", "swatches", "updatedAt") VALUES ${ph}
             ON CONFLICT ("fileId") DO UPDATE SET "swatches" = excluded."swatches", "updatedAt" = excluded."updatedAt"`,
            ...chunk.flatMap((e) => [e.fileId, e.blob, now]),
          );
        }
      },
      { timeout: 60_000 },
    );
    packedFiles += entries.length;
  }

  // Verify every distinct fileId in staging now exists in FileColor before dropping staging
  const [{ missing }] = (await client.$queryRawUnsafe<{ missing: bigint | number }[]>(
    `SELECT COUNT(*) AS missing FROM (
       SELECT DISTINCT "fileId" FROM "_FileColor_v1_staging"
     ) s WHERE NOT EXISTS (SELECT 1 FROM "FileColor" fc WHERE fc."fileId" = s."fileId")`,
  )) as [{ missing: bigint | number }];
  if (Number(missing) > 0) {
    throw new Error(`[db-migrate] FileColor packing verification failed: ${missing} files missing`);
  }

  await client.$executeRawUnsafe(`DROP TABLE "_FileColor_v1_staging"`);
  console.log(`[db-migrate] packed FileColor for ${packedFiles} files`);
  return packedFiles;
}

/** Convert legacy float32 FileEmbedding vectors (fmt = 0) to float16 (fmt = 1) in batches. */
export async function convertEmbeddingsToFloat16(client: DbLike = db): Promise<number> {
  const [{ c }] = (await client.$queryRawUnsafe<{ c: bigint | number }[]>(
    `SELECT COUNT(*) AS c FROM "FileEmbedding" WHERE "fmt" = 0`,
  )) as [{ c: bigint | number }];
  const remaining = Number(c);
  if (remaining === 0) return 0;

  console.log(`[db-migrate] converting ${remaining} float32 embeddings to float16...`);
  let converted = 0;
  let afterId = 0;
  const BATCH = 500;

  for (;;) {
    const rows = await client.$queryRawUnsafe<{ fileId: number | bigint; vector: Uint8Array }[]>(
      `SELECT "fileId", "vector" FROM "FileEmbedding"
       WHERE "fmt" = 0 AND "fileId" > ?
       ORDER BY "fileId" ASC LIMIT ?`,
      afterId,
      BATCH,
    );
    if (rows.length === 0) break;
    afterId = Number(rows[rows.length - 1]!.fileId);

    const updates = rows.map((r) => ({
      fileId: Number(r.fileId),
      vec16: encodeFloat16(decodeEmbeddingVector(r.vector, 0)),
    }));

    await client.$transaction(
      async (tx) => {
        for (const u of updates) {
          await tx.$executeRawUnsafe(
            `UPDATE "FileEmbedding" SET "vector" = ?, "fmt" = 1 WHERE "fileId" = ?`,
            u.vec16,
            u.fileId,
          );
        }
      },
      { timeout: 60_000 },
    );
    converted += updates.length;
  }

  console.log(`[db-migrate] converted ${converted} embeddings to float16`);
  return converted;
}

/** Ensure 16 KB page size + incremental auto-vacuum (requires a one-time VACUUM out of WAL). */
export async function ensurePageSizeAndAutoVacuum(client: DbLike = db): Promise<boolean> {
  const [psRow] = await client.$queryRawUnsafe<{ page_size: number | bigint }[]>(`PRAGMA page_size`);
  const [avRow] = await client.$queryRawUnsafe<{ auto_vacuum: number | bigint }[]>(`PRAGMA auto_vacuum`);
  const pageSize = Number(psRow?.page_size ?? 4096);
  const autoVacuum = Number(avRow?.auto_vacuum ?? 0);

  if (pageSize === TARGET_PAGE_SIZE && autoVacuum === AUTO_VACUUM_INCREMENTAL) {
    return false;
  }

  console.log(
    `[db-migrate] repacking DB (page_size ${pageSize} -> ${TARGET_PAGE_SIZE}, auto_vacuum ${autoVacuum} -> INCREMENTAL)...`,
  );
  await client.$queryRawUnsafe(`PRAGMA journal_mode = DELETE`);
  try {
    await client.$executeRawUnsafe(`PRAGMA page_size = ${TARGET_PAGE_SIZE}`);
    await client.$executeRawUnsafe(`PRAGMA auto_vacuum = INCREMENTAL`);
    await client.$executeRawUnsafe(`VACUUM`);
  } finally {
    await client.$queryRawUnsafe(`PRAGMA journal_mode = WAL`);
  }
  console.log(`[db-migrate] DB repack complete`);
  return true;
}

/** Run ANALYZE once if sqlite_stat1 is absent, and PRAGMA optimize on every boot. */
export async function runAnalyzeAndOptimize(client: DbLike = db): Promise<void> {
  if (!(await tableExists(client, "sqlite_stat1"))) {
    await client.$executeRawUnsafe(`ANALYZE`);
  }
  await client.$queryRawUnsafe(`PRAGMA optimize`);
}

/**
 * Full idempotent post-migration pipeline called at server boot (and by tests/scripts):
 *   1. Schema fallback if prisma migrate deploy could not run
 *   2. Pack staged FileColor rows into 1-row-per-file binary blobs
 *   3. Convert float32 FileEmbedding vectors (fmt=0) to float16 (fmt=1)
 *   4. One-time repack to 16 KB page_size + auto_vacuum=INCREMENTAL via VACUUM
 *   5. ANALYZE (if needed) + PRAGMA optimize
 */
export async function ensureSchemaAndMigrate(client: DbLike = db): Promise<{
  rebuilt: boolean;
  packedColors: number;
  convertedEmbeddings: number;
  repacked: boolean;
}> {
  const rebuilt = await ensureNormalizedSchema(client);
  const packedColors = await packStagedFileColors(client);
  const convertedEmbeddings = await convertEmbeddingsToFloat16(client);
  const repacked = await ensurePageSizeAndAutoVacuum(client);
  await runAnalyzeAndOptimize(client);
  return { rebuilt, packedColors, convertedEmbeddings, repacked };
}

/** Lightweight nightly DB maintenance (called by scheduler.ts): updates planner stats & reclaims free pages. */
export async function maintainDb(client: DbLike = db): Promise<void> {
  await client.$queryRawUnsafe(`PRAGMA optimize`);
  await client.$queryRawUnsafe(`PRAGMA incremental_vacuum(2000)`);
}
