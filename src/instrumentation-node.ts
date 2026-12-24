/** Node-only boot (migrations, background services). Loaded from instrumentation.ts. */
export async function registerNode() {
  const { initDataDir } = await import("./server/services/dataDir");
  initDataDir();

  // apply migrations (idempotent) — refr.db is created here on first boot
  const { execFile } = await import("node:child_process");
  const { paths } = await import("./server/services/dataDir");
  await new Promise<void>((resolve) => {
    execFile(
      "npx",
      ["prisma", "migrate", "deploy"],
      { env: { ...process.env, DATABASE_URL: `file:${paths.db}` } },
      (err, stdout, stderr) => {
        if (err) console.error("[migrate] failed:", err.message, stderr);
        else console.log("[migrate] ok:", stdout.trim());
        resolve();
      },
    );
  });

  // fallback: ensure SuggestionDenial table exists even if migration failed
  // (npx prisma can be absent in prod). Raw SQL via the already-connected client.
  const { db } = await import("./server/db");
  try {
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "SuggestionDenial" (
      "tagName" TEXT NOT NULL,
      "fileId" TEXT NOT NULL,
      CONSTRAINT "SuggestionDenial_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
    )`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SuggestionDenial_tagName_idx" ON "SuggestionDenial"("tagName")`);
    await db.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "SuggestionDenial_tagName_fileId_key" ON "SuggestionDenial"("tagName", "fileId")`);
  } catch (e) {
    console.error("[schema] SuggestionDenial fallback failed:", e instanceof Error ? e.message : e);
  }
  try {
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "TagClassifier" (
    "tagId" INTEGER NOT NULL,
    "variant" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "weights" BLOB,
    "bias" REAL,
    "positives" INTEGER NOT NULL,
    "negatives" INTEGER NOT NULL,

    PRIMARY KEY ("tagId", "variant", "model"),
    CONSTRAINT "TagClassifier_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "Tag" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "TagClassifier_variant_model_idx" ON "TagClassifier"("variant", "model")`);
  } catch (e) {
    console.error("[schema] TagClassifier fallback failed:", e instanceof Error ? e.message : e);
  }

  try {
    // mirrors prisma/migrations/20261124000000_file_meta
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "FileMeta" (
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
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileMeta_favorite_idx" ON "FileMeta"("favorite")`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileMeta_duplicateOf_idx" ON "FileMeta"("duplicateOf")`);
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "DuplicateDismissal" (
    "a" TEXT NOT NULL,
    "b" TEXT NOT NULL,
    PRIMARY KEY ("a", "b")
)`);
  } catch (e) {
    console.error("[schema] FileMeta/DuplicateDismissal fallback failed:", e instanceof Error ? e.message : e);
  }

  try {
    // mirrors prisma/migrations/20261013000000_embedding_stamp_index
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileEmbedding_model_updatedAt_idx" ON "FileEmbedding"("model", "updatedAt")`);
  } catch (e) {
    console.error("[schema] FileEmbedding index fallback failed:", e instanceof Error ? e.message : e);
  }

  try {
    // mirrors prisma/migrations/20261125000000_drop_tag_sweep
    await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "TagCandidate"`);
    await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "TagSweep"`);
    await db.$executeRawUnsafe(`DELETE FROM "Meta" WHERE key = 'tagSweep:lastFull'`);
  } catch (e) {
    console.error("[schema] drop_tag_sweep fallback failed:", e instanceof Error ? e.message : e);
  }

  try {
    // mirrors prisma/migrations/20261211000000_visual_clusters
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "VisualCluster" (
    "id" INTEGER NOT NULL PRIMARY KEY,
    "level" INTEGER NOT NULL,
    "parentId" INTEGER,
    "size" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "topTagsJson" TEXT NOT NULL,
    "previewJson" TEXT NOT NULL
)`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualCluster_level_size_idx" ON "VisualCluster"("level", "size")`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualCluster_parentId_idx" ON "VisualCluster"("parentId")`);
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "VisualClusterMember" (
    "clusterId" INTEGER NOT NULL,
    "fileId" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    PRIMARY KEY ("clusterId", "fileId"),
    CONSTRAINT "VisualClusterMember_clusterId_fkey" FOREIGN KEY ("clusterId") REFERENCES "VisualCluster" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VisualClusterMember_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualClusterMember_clusterId_rank_idx" ON "VisualClusterMember"("clusterId", "rank")`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualClusterMember_fileId_idx" ON "VisualClusterMember"("fileId")`);
  } catch (e) {
    console.error("[schema] VisualCluster fallback failed:", e instanceof Error ? e.message : e);
  }

  try {
    // mirrors prisma/migrations/20261215000000_file_colors
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "FileColor" (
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
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileColor_l_a_b_fileId_idx" ON "FileColor"("l", "a", "b", "fileId")`);
  } catch (e) {
    console.error("[schema] FileColor fallback failed:", e instanceof Error ? e.message : e);
  }

  try {
    // mirrors prisma/migrations/20261215120000_perf_indexes + 20261215130000_covering_indexes_2
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FilePath_fileId_path_idx" ON "FilePath"("fileId", "path")`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FilePath_path_fileId_idx" ON "FilePath"("path", "fileId")`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileMeta_favorite_fileId_idx" ON "FileMeta"("favorite", "fileId")`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileMeta_duplicateOf_dhash_fileId_idx" ON "FileMeta"("duplicateOf", "dhash", "fileId")`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "FileColor_fileId_l_a_b_weight_idx" ON "FileColor"("fileId", "l", "a", "b", "weight")`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualClusterMember_clusterId_rank_fileId_idx" ON "VisualClusterMember"("clusterId", "rank", "fileId")`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "File_mediaType_mtime_id_idx" ON "File"("mediaType", "mtime", "id")`);
    await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "FileMeta_duplicateOf_fileId_idx"`);
    await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "VisualClusterMember_clusterId_rank_idx"`);
    await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "File_mediaType_idx"`);
    // mirrors prisma/migrations/20261224110000_drop_redundant_scan_indexes
    await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "FilePath_fileId_idx"`);
    await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "FileMeta_favorite_idx"`);
    await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "FileMeta_duplicateOf_idx"`);
  } catch (e) {
    console.error("[schema] perf_indexes fallback failed:", e instanceof Error ? e.message : e);
  }

  const { watch } = await import("./server/services/config");
  watch();
  try {
    const { migrateTimelineHidden } = await import("./server/services/tagRules");
    migrateTimelineHidden();
  } catch (e) {
    console.error("[migrate] timeline-hidden tags:", e instanceof Error ? e.message : e);
  }

  // thumbnail catch-up for any files missing thumbs. Migrate the flat layout
  // first so hasThumb() sees existing files instead of re-encoding everything.
  const { catchUpMissingThumbs, migrateThumbLayout, registerOnThumbDrain, repairRotatedThumbs } = await import("./server/services/thumbs");
  const { bootMl, enqueueEmbeddings } = await import("./server/services/ml");
  const { catchUpDhash } = await import("./server/services/duplicates");
  const { catchUpColors, warmColorIndex } = await import("./server/services/colors");
  const { tree: warmTagTree } = await import("./server/services/tags");
  const { warmPathIndex } = await import("./server/services/pathComplete");
  const cfg = await import("./server/services/config");
  const nodePath = await import("node:path");
  registerOnThumbDrain("embeddings", () => {
    void enqueueEmbeddings();
  });
  registerOnThumbDrain("dhash", () => {
    void catchUpDhash().catch((e) => console.error("[dhash] catch-up failed:", e));
  });
  registerOnThumbDrain("colors", () => {
    void catchUpColors().catch((e) => console.error("[colors] catch-up failed:", e));
  });
  const moved = await migrateThumbLayout();
  if (moved > 0) console.log(`[thumbs] migrated ${moved} thumbnails into sharded subdirs`);
  void warmColorIndex().catch((e) => console.error("[colors] index warm failed:", e));
  void warmTagTree().catch((e) => console.error("[tags] tree warm failed:", e));
  void warmPathIndex(
    cfg.get().libraries.map((l) => ({ root: nodePath.resolve(l.path), ...(l.alias ? { alias: l.alias } : {}) })),
  ).catch((e) => console.error("[path] index warm failed:", e));
  void catchUpMissingThumbs().catch((e) => console.error("[thumbs] catch-up failed:", e));
  void repairRotatedThumbs().catch((e) => console.error("[thumbs] orientation repair failed:", e));

  const { startScheduler } = await import("./server/services/scheduler");
  startScheduler();

  await bootMl();
}
