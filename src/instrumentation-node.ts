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

  // Schema fallback (if npx prisma was unavailable), binary FileColor packing,
  // float32 -> float16 embedding conversion, 16KB page_size + incremental auto_vacuum,
  // and ANALYZE / PRAGMA optimize.
  const { ensureSchemaAndMigrate } = await import("./server/services/dbMigrate");
  try {
    await ensureSchemaAndMigrate();
  } catch (e) {
    console.error("[db-migrate] failed:", e instanceof Error ? e.message : e);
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
