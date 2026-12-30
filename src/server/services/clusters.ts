import "server-only";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { db } from "refr/server/db";
import * as config from "./config";
import { initDataDir, paths } from "./dataDir";
import { currentModelId } from "./ml";
import { getRules } from "./tagRules";
import { setTags, undoTags, TagUndoConflict, type TagChange } from "./tags";
import * as boards from "./boards";
import * as queue from "./queue";
import { mainTimelineWhere, sourceWhere } from "./fileQuery";
import { resolveFileIds } from "./fileIds";
import { decodeEmbeddingVector } from "refr/lib/float16";
import {
  isVectorToken,
  resolvePathAliases,
  resolveTagAliases,
  tokensToWhere,
  withVisible,
  type Token,
} from "./search";
import {
  clusterStrictnessSchema,
  UNCLUSTERED_ID,
  visualClusterMetaSchema,
  type AdHocRegroupResult,
  type AdHocVisualGroup,
  type ClusterStrictness,
  type ClusterTagStat,
  type SimilarVisualGroup,
  type VisualGroupFacet,
  type VisualGroupJobStatus,
  type VisualGroupLabelSource,
  type VisualGroupNode,
  type VisualGroupSummary,
} from "refr/lib/clusters";

const ML_DIR = path.resolve(process.cwd(), "ml");
const ML_VENV = path.join(ML_DIR, ".venv");
const META_KEY = "visualClusters:meta";
const CUSTOM_LABELS_KEY = "visualClusters:customLabels";
const PROPAGATED_LABELS_KEY = "visualClusters:propagatedLabels";
const QUERY_CHUNK = 500;
const MIN_CLUSTER_FILES = 4;
const REGROUP_MAX_FILES = 25_000;
const REGROUP_TIMEOUT_MS = 120_000;
const CENTROID_SAMPLE_LIMIT = 32;
/** Semantic thresholds for propagating a manual group name to non-ancestor/non-descendant neighbors. */
const PROPAGATE_CENTERED_MIN = 0.65;
const PROPAGATE_RAW_MIN = 0.80;
const PROPAGATE_SMALL_RAW_MIN = 0.85;
/** Minimum centered cosine similarity to surface a group in the "Similar groups" browser strip. */
const SIMILAR_CENTERED_MIN = 0.40;
const SIMILAR_RAW_MIN = 0.60;

type ClusterRuntime = {
  running: boolean;
  child: ChildProcess | null;
  regroupChild: ChildProcess | null;
  stage: string | null;
  percent: number;
  message: string | null;
  startedAt: number | null;
  error: string | null;
  lastCompletedAt: number | null;
  cancelled: boolean;
  exitRegistered: boolean;
  waiters: (() => void)[];
};

type CentroidCache = {
  stamp: string;
  raw: Map<number, Float32Array>;
  centered: Map<number, Float32Array>;
  useCentered: boolean;
};

const globalForClusters = globalThis as typeof globalThis & {
  refrClusterJob?: ClusterRuntime;
  refrClusterSchemaReady?: boolean;
  refrClusterCentroids?: CentroidCache;
};

/** Ensure VisualCluster tables exist even if `next dev` hot-reloaded without re-running boot migrations. */
async function ensureTables(): Promise<void> {
  if (globalForClusters.refrClusterSchemaReady) return;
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
    "fileId" INTEGER NOT NULL,
    "rank" INTEGER NOT NULL,
    PRIMARY KEY ("clusterId", "fileId"),
    CONSTRAINT "VisualClusterMember_clusterId_fkey" FOREIGN KEY ("clusterId") REFERENCES "VisualCluster" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VisualClusterMember_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`);
  await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualClusterMember_clusterId_rank_fileId_idx" ON "VisualClusterMember"("clusterId", "rank", "fileId")`);
  await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "VisualClusterMember_fileId_idx" ON "VisualClusterMember"("fileId")`);
  globalForClusters.refrClusterSchemaReady = true;
}

const runtime: ClusterRuntime = (globalForClusters.refrClusterJob ??= {
  running: false,
  child: null,
  regroupChild: null,
  stage: null,
  percent: 0,
  message: null,
  startedAt: null,
  error: null,
  lastCompletedAt: null,
  cancelled: false,
  exitRegistered: false,
  waiters: [],
});

if (!runtime.exitRegistered) {
  runtime.exitRegistered = true;
  process.on("exit", () => {
    for (const c of [runtime.child, runtime.regroupChild]) {
      if (c) {
        try {
          c.kill();
        } catch {
          // already gone
        }
      }
    }
  });
}

function resolveWaiters() {
  const list = runtime.waiters.splice(0);
  for (const fn of list) fn();
}

// ---------------------------------------------------------------- environment

export type ClusterReadiness = {
  pythonExists: boolean;
  evocInstalled: boolean;
  model: string;
  embeddedCount: number;
};

function findVenvSitePackages(): string | null {
  for (const libName of ["lib", "lib64"]) {
    const libDir = path.join(ML_VENV, libName);
    if (!fs.existsSync(libDir)) continue;
    for (const entry of fs.readdirSync(libDir)) {
      const sp = path.join(libDir, entry, "site-packages");
      if (fs.existsSync(sp)) return sp;
    }
  }
  return null;
}

async function countVisibleEmbedded(model: string): Promise<number> {
  // Subtract hidden duplicates via FileMeta_duplicateOf_idx so the large FileEmbedding
  // side stays a covering index scan on FileEmbedding_model_updatedAt_idx (never reading vector BLOBs).
  const rows = await db.$queryRawUnsafe<{ total: bigint | number; dups: bigint | number }[]>(
    `SELECT
       (SELECT COUNT(*) FROM FileEmbedding WHERE model = ?) AS total,
       (SELECT COUNT(*) FROM FileMeta m
        CROSS JOIN FileEmbedding fe ON fe.fileId = m.fileId
        WHERE m.duplicateOf IS NOT NULL AND fe.model = ?) AS dups`,
    model,
    model,
  );
  return Math.max(0, Number(rows[0]?.total ?? 0) - Number(rows[0]?.dups ?? 0));
}

async function countVisibleEmbeddedSince(model: string, sinceMs: number): Promise<number> {
  const rows = await db.$queryRawUnsafe<{ total: bigint | number; dups: bigint | number }[]>(
    `SELECT
       (SELECT COUNT(*) FROM FileEmbedding WHERE model = ? AND updatedAt > ?) AS total,
       (SELECT COUNT(*) FROM FileMeta m
        CROSS JOIN FileEmbedding fe ON fe.fileId = m.fileId
        WHERE m.duplicateOf IS NOT NULL AND fe.model = ? AND fe.updatedAt > ?) AS dups`,
    model,
    sinceMs,
    model,
    sinceMs,
  );
  return Math.max(0, Number(rows[0]?.total ?? 0) - Number(rows[0]?.dups ?? 0));
}

/** Fast check for ML venv, EVoC availability, and embedded image count for the configured model. */
export async function readiness(): Promise<ClusterReadiness> {
  const py = path.join(ML_VENV, "bin", "python");
  const pythonExists = fs.existsSync(py);
  const sp = pythonExists ? findVenvSitePackages() : null;
  const evocInstalled = sp ? fs.existsSync(path.join(sp, "evoc")) : false;
  const model = currentModelId();
  const embeddedCount = await countVisibleEmbedded(model);
  return { pythonExists, evocInstalled, model, embeddedCount };
}

export function jobStatus(): VisualGroupJobStatus {
  return {
    running: runtime.running,
    stage: runtime.stage,
    percent: runtime.percent,
    message: runtime.message,
    startedAt: runtime.startedAt,
    error: runtime.error,
    lastCompletedAt: runtime.lastCompletedAt,
  };
}

// ---------------------------------------------------------------- canonical tree reads

function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Lightweight 1-row check for context menus & viewer — avoids scanning FileEmbedding. */
export async function hasGroups(): Promise<boolean> {
  const row = await db.meta.findUnique({ where: { key: META_KEY } });
  if (!row) return false;
  const parsed = visualClusterMetaSchema.safeParse(safeParseJson(row.value, null));
  return Boolean(parsed.success && parsed.data.groupCount > 0);
}

export async function summary(): Promise<VisualGroupSummary> {
  const currentModel = currentModelId();
  const configuredStrictness = config.get().ml.clusterStrictness;
  const currentModelEmbedded = await countVisibleEmbedded(currentModel);
  const row = await db.meta.findUnique({ where: { key: META_KEY } });
  const parsed = row ? visualClusterMetaSchema.safeParse(safeParseJson(row.value, null)) : null;

  if (!parsed?.success) {
    return {
      built: false,
      model: null,
      strictness: configuredStrictness,
      builtAt: null,
      durationMs: 0,
      totalFiles: 0,
      clusteredFiles: 0,
      unclusteredCount: 0,
      unclusteredPreviewIds: [],
      groupCount: 0,
      rootCount: 0,
      levelCount: 0,
      currentModel,
      currentModelEmbedded,
      staleCount: currentModelEmbedded,
      staleModel: false,
      staleStrictness: false,
    };
  }

  const m = parsed.data;
  const staleModel = m.model !== currentModel;
  const staleStrictness = m.strictness !== configuredStrictness;
  let staleCount: number;
  if (staleModel) {
    staleCount = currentModelEmbedded;
  } else {
    const newSinceBuild = await countVisibleEmbeddedSince(currentModel, m.builtAt);
    const countDelta = Math.abs(currentModelEmbedded - m.totalFiles);
    staleCount = Math.max(newSinceBuild, countDelta);
  }

  return {
    built: true,
    model: m.model,
    strictness: m.strictness,
    builtAt: m.builtAt,
    durationMs: m.durationMs,
    totalFiles: m.totalFiles,
    clusteredFiles: m.clusteredFiles,
    unclusteredCount: m.unclusteredCount,
    unclusteredPreviewIds: m.unclusteredPreviewIds,
    groupCount: m.groupCount,
    rootCount: m.rootCount,
    levelCount: m.levelCount,
    currentModel,
    currentModelEmbedded,
    staleCount,
    staleModel,
    staleStrictness,
  };
}

type ClusterRow = {
  id: number;
  level: number;
  parentId: number | null;
  size: number;
  label: string;
  topTagsJson: string;
  previewJson: string;
};

type PropagatedEntry = { label: string; fromId: number; score: number };
type PropagatedStore = { entries: Record<string, PropagatedEntry>; blocked: number[] };

function resolveLabelMeta(
  id: number,
  label: string,
  customLabels: Record<string, string>,
  propagated: PropagatedStore,
): { labelSource: VisualGroupLabelSource; propagatedFrom?: { id: number; score: number } } {
  const key = String(id);
  if (customLabels[key]) return { labelSource: "manual" };
  const prop = propagated.entries[key];
  if (prop && label.trim()) {
    return { labelSource: "propagated", propagatedFrom: { id: prop.fromId, score: prop.score } };
  }
  if (label.trim()) return { labelSource: "auto" };
  return { labelSource: "none" };
}

export async function tree(): Promise<{ summary: VisualGroupSummary; nodes: VisualGroupNode[] }> {
  await ensureTables();
  const [sum, rows, customLabels, propagated] = await Promise.all([
    summary(),
    db.$queryRawUnsafe<ClusterRow[]>(
      `SELECT id, level, parentId, size, label, topTagsJson, previewJson
       FROM VisualCluster
       ORDER BY level ASC, size DESC, id ASC`,
    ),
    loadCustomLabels(),
    loadPropagatedStore(),
  ]);

  const byId = new Map<number, VisualGroupNode>();
  const nodes: VisualGroupNode[] = rows.map((r) => {
    const id = Number(r.id);
    const meta = resolveLabelMeta(id, r.label, customLabels, propagated);
    const node: VisualGroupNode = {
      id,
      level: Number(r.level),
      parentId: r.parentId === null ? null : Number(r.parentId),
      size: Number(r.size),
      label: r.label,
      ...meta,
      topTags: safeParseJson<ClusterTagStat[]>(r.topTagsJson, []),
      previewIds: safeParseJson<string[]>(r.previewJson, []),
      childIds: [],
    };
    byId.set(node.id, node);
    return node;
  });

  for (const n of nodes) {
    if (n.parentId !== null) {
      byId.get(n.parentId)?.childIds.push(n.id);
    }
  }

  return { summary: sum, nodes };
}

/** Visual groups containing `fileHash`, ordered tightest/finest -> broadest. */
export async function groupsForFile(fileHash: string): Promise<VisualGroupNode[]> {
  await ensureTables();
  const [rows, customLabels, propagated] = await Promise.all([
    db.$queryRawUnsafe<ClusterRow[]>(
      `SELECT vc.id, vc.level, vc.parentId, vc.size, vc.label, vc.topTagsJson, vc.previewJson
       FROM File f
       JOIN VisualClusterMember vcm ON vcm.fileId = f.id
       JOIN VisualCluster vc ON vc.id = vcm.clusterId
       WHERE f.hash = ?
       ORDER BY vc.level DESC, vc.size ASC`,
      fileHash,
    ),
    loadCustomLabels(),
    loadPropagatedStore(),
  ]);
  return rows.map((r) => {
    const id = Number(r.id);
    const meta = resolveLabelMeta(id, r.label, customLabels, propagated);
    return {
      id,
      level: Number(r.level),
      parentId: r.parentId === null ? null : Number(r.parentId),
      size: Number(r.size),
      label: r.label,
      ...meta,
      topTags: safeParseJson<ClusterTagStat[]>(r.topTagsJson, []),
      previewIds: safeParseJson<string[]>(r.previewJson, []),
      childIds: [],
    };
  });
}

// ---------------------------------------------------------------- facets for Search / Browse

type ScopeSpec = {
  tokens?: Token[];
  pathPrefix?: string;
  tag?: string;
  recursive?: boolean;
};

function isSuggestToken(t: Token): boolean {
  return t.kind === "tag" && !t.negate && !t.or && !t.exact && !t.wildcard && t.tag.startsWith("suggest:");
}

function scopeToWhere(scope: ScopeSpec): {
  text: string;
  params: unknown[];
  activeClusterId: number | null;
  includeDuplicates: boolean;
  unsupported: boolean;
} {
  if (scope.tokens !== undefined) {
    if (scope.tokens.some((t) => isVectorToken(t) || isSuggestToken(t))) {
      return { text: "1=0", params: [], activeClusterId: null, includeDuplicates: false, unsupported: true };
    }
    const resolved = resolveTagAliases(
      resolvePathAliases(scope.tokens, config.libraryAliases()),
      getRules(),
    );
    const clusterChip = resolved.find((t) => t.kind === "cluster" && !t.negate && !t.or);
    const activeClusterId =
      clusterChip && /^\d+$/.test(clusterChip.tag) && Number(clusterChip.tag) > 0
        ? Number(clusterChip.tag)
        : null;
    const includeDuplicates = resolved.some((t) => t.kind === "tag" && t.tag === "is:duplicate" && !t.negate);
    const where =
      resolved.length === 0
        ? withVisible(mainTimelineWhere())
        : tokensToWhere(resolved, { model: currentModelId() });
    return { ...where, activeClusterId, includeDuplicates, unsupported: false };
  }
  const where = withVisible(
    sourceWhere({
      pathPrefix: scope.pathPrefix,
      tag: scope.tag,
      recursive: scope.recursive,
    }) ?? mainTimelineWhere(),
  );
  return { ...where, activeClusterId: null, includeDuplicates: false, unsupported: false };
}

/**
 * Top visual groups intersecting a Search query or Browse folder/tag.
 * Picks the finest level with >= 2 meaningful groups (or direct children when a group is already active).
 */
export async function facets(input: ScopeSpec & { limit?: number }): Promise<{
  groups: VisualGroupFacet[];
}> {
  await ensureTables();
  const limit = Math.max(1, Math.min(input.limit ?? 18, 40));
  const { text: whereSql, params: whereParams, activeClusterId, unsupported } = scopeToWhere(input);
  if (unsupported) return { groups: [] };

  type CountRow = {
    id: number;
    level: number;
    label: string;
    size: number;
    topTagsJson: string;
    matchCount: bigint | number;
  };

  let chosen: CountRow[] = [];

  if (activeClusterId !== null) {
    // When already narrowed to a visual group, surface its direct child groups inside this query.
    chosen = await db.$queryRawUnsafe<CountRow[]>(
      `SELECT vc.id, vc.level, vc.label, vc.size, vc.topTagsJson, COUNT(*) AS matchCount
       FROM VisualCluster vc
       JOIN VisualClusterMember vcm ON vcm.clusterId = vc.id
       JOIN File f ON f.id = vcm.fileId
       WHERE vc.parentId = ? AND (${whereSql})
       GROUP BY vc.id
       HAVING COUNT(*) >= 2
       ORDER BY matchCount DESC, vc.size DESC
       LIMIT ?`,
      activeClusterId,
      ...whereParams,
      limit,
    );
  } else {
    // Single-pass aggregation across all levels, then pick the finest level with >= 2 groups in JS.
    const allRows = await db.$queryRawUnsafe<CountRow[]>(
      `SELECT vc.id, vc.level, vc.label, vc.size, vc.topTagsJson, COUNT(*) AS matchCount
       FROM VisualCluster vc
       JOIN VisualClusterMember vcm ON vcm.clusterId = vc.id
       JOIN File f ON f.id = vcm.fileId
       WHERE ${whereSql}
       GROUP BY vc.id
       HAVING COUNT(*) >= 2
       ORDER BY vc.level DESC, matchCount DESC, vc.size DESC`,
      ...whereParams,
    );
    const byLevel = new Map<number, CountRow[]>();
    for (const row of allRows) {
      const lv = Number(row.level);
      const list = byLevel.get(lv);
      if (list) list.push(row);
      else byLevel.set(lv, [row]);
    }
    for (const lv of [...byLevel.keys()].sort((a, b) => b - a)) {
      const list = byLevel.get(lv)!;
      if (list.length >= 2) {
        chosen = list.slice(0, limit);
        break;
      }
    }
  }

  if (chosen.length === 0) return { groups: [] };

  // Fetch up to 4 query-matching representative preview thumbnails per facet group in one query.
  const chosenIds = chosen.map((r) => r.id);
  const placeholders = chosenIds.map(() => "?").join(",");
  const previewRows = await db.$queryRawUnsafe<{ clusterId: number; fileId: string }[]>(
    `SELECT clusterId, fileId FROM (
       SELECT vcm.clusterId AS clusterId,
              f.hash AS fileId,
              ROW_NUMBER() OVER (PARTITION BY vcm.clusterId ORDER BY vcm.rank ASC) AS rn
       FROM VisualClusterMember vcm
       JOIN File f ON f.id = vcm.fileId
       WHERE vcm.clusterId IN (${placeholders}) AND (${whereSql})
     ) WHERE rn <= 4`,
    ...chosenIds,
    ...whereParams,
  );

  const previews = new Map<number, string[]>();
  for (const row of previewRows) {
    const arr = previews.get(row.clusterId);
    if (arr) arr.push(row.fileId);
    else previews.set(row.clusterId, [row.fileId]);
  }

  return {
    groups: chosen.map((r) => ({
      id: r.id,
      label: r.label,
      matchCount: Number(r.matchCount),
      totalSize: r.size,
      previewIds: previews.get(r.id) ?? [],
      topTags: safeParseJson<ClusterTagStat[]>(r.topTagsJson, []),
    })),
  };
}

// ---------------------------------------------------------------- canonical rebuild lifecycle

/** Start rebuilding the canonical library visual groups. */
export async function rebuild(opts?: { strictness?: ClusterStrictness }): Promise<VisualGroupJobStatus> {
  if (runtime.running) return jobStatus();

  // Acquire the single-flight lock synchronously before any await to prevent concurrent spawns.
  runtime.running = true;
  runtime.cancelled = false;
  runtime.stage = "starting";
  runtime.percent = 2;
  runtime.message = "Starting visual grouping…";
  runtime.startedAt = Date.now();
  runtime.error = null;

  let env: ClusterReadiness;
  let strictness: ClusterStrictness;
  try {
    initDataDir();
    await ensureTables();
    env = await readiness();
    if (!env.pythonExists) {
      throw new Error("ML Python environment (ml/.venv) is not set up. Enable Semantic Search in Settings first.");
    }
    if (!env.evocInstalled) {
      throw new Error("Missing Python clustering dependency (evoc). Run: ml/.venv/bin/python -m pip install -r ml/requirements.txt");
    }
    if (env.embeddedCount < MIN_CLUSTER_FILES) {
      throw new Error(`Need at least ${MIN_CLUSTER_FILES} embedded images to build visual groups (found ${env.embeddedCount}).`);
    }
    strictness = clusterStrictnessSchema.parse(opts?.strictness ?? config.get().ml.clusterStrictness);
  } catch (err) {
    runtime.running = false;
    runtime.stage = "error";
    runtime.error = err instanceof Error ? err.message : "Could not start visual grouping.";
    runtime.message = runtime.error;
    resolveWaiters();
    throw err;
  }

  const py = path.join(ML_VENV, "bin", "python");
  const script = path.join(ML_DIR, "cluster.py");
  const args = [
    "-u",
    script,
    "--db", paths.db,
    "--model", env.model,
    "--strictness", strictness,
    "--max-levels", "3",
    "--write-db",
    "--out-knn", paths.mlKnnGraph,
  ];

  const child = spawn(py, args, { stdio: ["ignore", "pipe", "pipe"] });
  runtime.child = child;

  let stdoutBuf = "";
  let reportedError: string | null = null;
  let completed = false;

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const ev = JSON.parse(trimmed) as {
        type?: string;
        stage?: string;
        percent?: number;
        message?: string;
        totalFiles?: number;
        groupCount?: number;
      };
      if (ev.type === "progress") {
        runtime.stage = ev.stage ?? runtime.stage;
        if (typeof ev.percent === "number") runtime.percent = ev.percent;
        if (ev.message) runtime.message = ev.message;
      } else if (ev.type === "done") {
        completed = true;
        runtime.percent = 100;
        runtime.stage = "done";
        runtime.message = `Grouped ${ev.totalFiles ?? 0} images into ${ev.groupCount ?? 0} visual groups.`;
      } else if (ev.type === "error") {
        reportedError = ev.message ?? "Visual grouping failed.";
      }
    } catch {
      // non-JSON stdout noise
    }
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString("utf8");
    const lines = stdoutBuf.split("\n");
    stdoutBuf = lines.pop() ?? "";
    for (const line of lines) processLine(line);
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim();
    if (text && !reportedError) {
      // keep last stderr line as fallback if process exits non-zero
      const last = text.split("\n").filter(Boolean).pop();
      if (last && /Error|Exception|Traceback/i.test(last)) reportedError = last;
    }
  });

  child.on("error", (err) => {
    if (runtime.child !== child) return;
    runtime.child = null;
    runtime.running = false;
    runtime.stage = "error";
    runtime.error = err.message;
    runtime.message = err.message;
    resolveWaiters();
  });

  // Listen on "close" (not "exit") so stdout/stderr streams have fully drained before checking `completed`.
  child.on("close", (code, signal) => {
    if (stdoutBuf.trim()) {
      processLine(stdoutBuf);
      stdoutBuf = "";
    }
    if (runtime.child !== child) return;
    runtime.child = null;

    if (runtime.cancelled) {
      runtime.running = false;
      runtime.stage = "cancelled";
      runtime.message = "Visual grouping cancelled.";
      runtime.error = null;
      resolveWaiters();
      return;
    }

    if (code === 0 && completed) {
      // Finish label propagation BEFORE marking the build complete so the UI's
      // immediate `clusters.tree` refetch already includes all `*` propagated labels.
      runtime.stage = "saving";
      runtime.percent = 96;
      runtime.message = "Updating group labels…";
      globalForClusters.refrClusterCentroids = undefined;
      void reconcilePropagatedLabels()
        .catch((e) => console.error("[clusters] post-build label propagation failed:", e))
        .finally(() => {
          runtime.running = false;
          runtime.stage = "done";
          runtime.percent = 100;
          runtime.error = null;
          runtime.lastCompletedAt = Date.now();
          resolveWaiters();
        });
      return;
    }

    runtime.running = false;
    runtime.stage = "error";
    runtime.error = reportedError ?? `Visual grouping exited (${code ?? signal ?? "unknown"})`;
    runtime.message = runtime.error;
    resolveWaiters();
  });

  return jobStatus();
}

/** Called after nightly scan when autoCluster is enabled. Rebuilds whenever visual groups are missing or stale. */
export async function rebuildIfStale(): Promise<boolean> {
  if (runtime.running) {
    console.log("[clusters] nightly visual groups rebuild skipped: build already running");
    return false;
  }
  const cfg = config.get().ml;
  if (!cfg.enabled || !cfg.autoCluster) return false;
  const env = await readiness();
  if (!env.pythonExists || !env.evocInstalled || env.embeddedCount < MIN_CLUSTER_FILES) {
    console.log(
      `[clusters] nightly visual groups rebuild skipped: not ready (python=${env.pythonExists}, evoc=${env.evocInstalled}, embedded=${env.embeddedCount})`,
    );
    return false;
  }
  const sum = await summary();
  const needsBuild = !sum.built || sum.staleModel || sum.staleStrictness || sum.staleCount > 0;
  if (!needsBuild) return false;

  console.log(
    `[clusters] nightly visual groups rebuild starting (built=${sum.built}, staleCount=${sum.staleCount}, staleModel=${sum.staleModel}, staleStrictness=${sum.staleStrictness})`,
  );
  await rebuild();
  if (runtime.running) {
    await new Promise<void>((resolve) => runtime.waiters.push(resolve));
  }
  if (runtime.error) {
    console.error("[clusters] nightly visual groups rebuild failed:", runtime.error);
    return false;
  }
  console.log("[clusters] nightly visual groups rebuild complete");
  return true;
}

export function cancelJob(): VisualGroupJobStatus {
  if (!runtime.running || !runtime.child) return jobStatus();
  runtime.cancelled = true;
  runtime.message = "Cancelling…";
  const child = runtime.child;
  try {
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    }, 2000).unref();
  } catch {
    // already exited
  }
  return jobStatus();
}

// ---------------------------------------------------------------- on-demand in-place regrouping

/**
 * Ephemeral, zero-config visual regrouping of a Search/Browse slice.
 * Never mutates the canonical SQLite visual groups or leaves persistent run files behind.
 * Cancels any prior in-flight regroup process and enforces a hard timeout.
 */
export async function regroupScope(scope: ScopeSpec): Promise<AdHocRegroupResult> {
  if (runtime.running) {
    throw new Error("Visual groups are currently rebuilding. Wait for the build to finish or cancel it first.");
  }
  const env = await readiness();
  if (!env.pythonExists || !env.evocInstalled) {
    throw new Error("Visual grouping requires the ML environment with EVoC installed.");
  }

  const { text: whereSql, params: whereParams, includeDuplicates, unsupported } = scopeToWhere(scope);
  if (unsupported) {
    throw new Error("Regrouping isn't available for text/similarity/suggestion searches.");
  }
  const rows = await db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT f.hash AS id
     FROM File f
     JOIN FileEmbedding fe ON fe.fileId = f.id AND fe.model = ?
     WHERE ${whereSql}
     ORDER BY f.mtime DESC, f.id ASC
     LIMIT ?`,
    env.model,
    ...whereParams,
    REGROUP_MAX_FILES + 1,
  );
  const truncated = rows.length > REGROUP_MAX_FILES;
  const fileIds = (truncated ? rows.slice(0, REGROUP_MAX_FILES) : rows).map((r) => r.id);
  if (fileIds.length < MIN_CLUSTER_FILES) {
    return { groups: [], unclusteredIds: fileIds, totalFiles: fileIds.length, truncated: false };
  }

  // Terminate any superseded in-flight regrouping subprocess (with SIGKILL fallback).
  if (runtime.regroupChild?.exitCode === null) {
    const prev = runtime.regroupChild;
    runtime.regroupChild = null;
    try {
      prev.kill("SIGTERM");
      setTimeout(() => {
        if (prev.exitCode === null) {
          try {
            prev.kill("SIGKILL");
          } catch {
            // already gone
          }
        }
      }, 2000).unref();
    } catch {
      // already gone
    }
  }

  const nonce = crypto.randomBytes(6).toString("hex");
  const idsFile = path.join(os.tmpdir(), `refr-regroup-ids-${nonce}.json`);
  const outFile = path.join(os.tmpdir(), `refr-regroup-out-${nonce}.json`);

  try {
    fs.writeFileSync(idsFile, JSON.stringify(fileIds));
    const py = path.join(ML_VENV, "bin", "python");
    const script = path.join(ML_DIR, "cluster.py");
    const strictness = config.get().ml.clusterStrictness;
    const args = [
      "-u",
      script,
      "--db", paths.db,
      "--model", env.model,
      "--strictness", strictness,
      "--max-levels", "2",
      "--file-ids", idsFile,
      "--out-json", outFile,
    ];
    if (includeDuplicates) args.push("--include-duplicates");

    await new Promise<void>((resolve, reject) => {
      const child = spawn(py, args, { stdio: ["ignore", "pipe", "pipe"] });
      runtime.regroupChild = child;

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
          setTimeout(() => {
            if (child.exitCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {
                // already gone
              }
            }
          }, 2000).unref();
        } catch {
          // already gone
        }
      }, REGROUP_TIMEOUT_MS);
      timer.unref?.();

      let errMsg: string | null = null;
      let buf = "";
      const parseLine = (line: string) => {
        try {
          const ev = JSON.parse(line.trim()) as { type?: string; message?: string };
          if (ev.type === "error" && ev.message) errMsg = ev.message;
        } catch {
          // ignore
        }
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) parseLine(line);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        const last = chunk.toString("utf8").trim().split("\n").filter(Boolean).pop();
        if (last && /Error|Exception/i.test(last) && !errMsg) errMsg = last;
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        if (runtime.regroupChild === child) runtime.regroupChild = null;
        reject(err);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (buf.trim()) {
          parseLine(buf);
          buf = "";
        }
        if (runtime.regroupChild === child) runtime.regroupChild = null;
        if (code === 0) resolve();
        else if (timedOut) reject(new Error("Regrouping timed out. Try narrowing your filter."));
        else if (signal === "SIGTERM") reject(new Error("Regrouping was superseded by a newer request."));
        else reject(new Error(errMsg ?? `Regrouping failed (exit ${code ?? signal ?? "unknown"})`));
      });
    });

    const parsed = JSON.parse(fs.readFileSync(outFile, "utf8")) as {
      groups?: AdHocVisualGroup[];
      unclusteredIds?: string[];
    };
    return {
      groups: parsed.groups ?? [],
      unclusteredIds: parsed.unclusteredIds ?? [],
      totalFiles: fileIds.length,
      truncated,
    };
  } finally {
    fs.rmSync(idsFile, { force: true });
    fs.rmSync(outFile, { force: true });
    fs.rmSync(outFile + ".tmp", { force: true });
  }
}

// ---------------------------------------------------------------- one-click group actions

async function getGroupFileIds(clusterId: number, untaggedOnly = false): Promise<string[]> {
  const where = withVisible(sourceWhere({ clusterId, untaggedOnly }));
  if (clusterId > 0) {
    const rows = await db.$queryRawUnsafe<{ id: string }[]>(
      `SELECT f.hash AS id
       FROM File f
       JOIN VisualClusterMember vcm ON vcm.fileId = f.id AND vcm.clusterId = ?
       WHERE ${where.text}
       ORDER BY vcm.rank ASC, f.id ASC`,
      clusterId,
      ...where.params,
    );
    return rows.map((r) => r.id);
  }
  const rows = await db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT f.hash AS id FROM File f WHERE ${where.text} ORDER BY f.mtime DESC, f.id DESC`,
    ...where.params,
  );
  return rows.map((r) => r.id);
}

/** Tag all matching images in a visual group (or only its untagged images), refreshing affected group labels. */
export async function tagGroup(input: {
  clusterId: number;
  untaggedOnly?: boolean;
  add: string[];
  remove: string[];
}): Promise<{ count: number; fileIds: string[]; changes: TagChange[] }> {
  if (input.add.length === 0 && input.remove.length === 0) {
    return { count: 0, fileIds: [], changes: [] };
  }
  const fileIds = await getGroupFileIds(input.clusterId, input.untaggedOnly);
  if (fileIds.length === 0) return { count: 0, fileIds: [], changes: [] };
  const changes: TagChange[] = [];
  for (let i = 0; i < fileIds.length; i += QUERY_CHUNK) {
    const res = await setTags(fileIds.slice(i, i + QUERY_CHUNK), input.add, input.remove);
    changes.push(...res.changes);
  }
  const changedIds = changes.map((c) => c.fileId);
  if (changedIds.length > 0) {
    await refreshClustersForFiles(changedIds, input.clusterId !== UNCLUSTERED_ID && input.clusterId > 0 ? [input.clusterId] : []);
  }
  return { count: changedIds.length, fileIds: changedIds, changes };
}

/** Undo exact per-file tag changes produced by `tagGroup`, preserving pre-existing tags and refreshing cluster labels. */
export async function undoGroupTags(changes: TagChange[]): Promise<{ count: number }> {
  if (changes.length === 0) return { count: 0 };
  for (let i = 0; i < changes.length; i += QUERY_CHUNK) {
    await undoTags(changes.slice(i, i + QUERY_CHUNK));
  }
  const fileIds = [...new Set(changes.map((c) => c.fileId))];
  await refreshClustersForFiles(fileIds);
  return { count: fileIds.length };
}

export { TagUndoConflict };

async function loadCustomLabels(): Promise<Record<string, string>> {
  const row = await db.meta.findUnique({ where: { key: CUSTOM_LABELS_KEY } });
  if (!row) return {};
  const parsed = safeParseJson<unknown>(row.value, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (/^\d+$/.test(k) && typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return out;
}

async function saveCustomLabels(labels: Record<string, string>): Promise<void> {
  if (Object.keys(labels).length === 0) {
    await db.meta.deleteMany({ where: { key: CUSTOM_LABELS_KEY } });
    return;
  }
  const value = JSON.stringify(labels);
  await db.meta.upsert({
    where: { key: CUSTOM_LABELS_KEY },
    create: { key: CUSTOM_LABELS_KEY, value },
    update: { value },
  });
}

async function loadPropagatedStore(): Promise<PropagatedStore> {
  const row = await db.meta.findUnique({ where: { key: PROPAGATED_LABELS_KEY } });
  if (!row) return { entries: {}, blocked: [] };
  const parsed = safeParseJson<unknown>(row.value, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { entries: {}, blocked: [] };
  const obj = parsed as { entries?: unknown; blocked?: unknown };
  const entries: Record<string, PropagatedEntry> = {};
  if (obj.entries && typeof obj.entries === "object" && !Array.isArray(obj.entries)) {
    for (const [k, v] of Object.entries(obj.entries as Record<string, unknown>)) {
      if (!/^\d+$/.test(k) || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const e = v as { label?: unknown; fromId?: unknown; score?: unknown };
      if (typeof e.label === "string" && e.label.trim() && typeof e.fromId === "number" && typeof e.score === "number") {
        entries[k] = { label: e.label.trim(), fromId: e.fromId, score: e.score };
      }
    }
  }
  const blocked = Array.isArray(obj.blocked)
    ? [...new Set(obj.blocked.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0))]
    : [];
  return { entries, blocked };
}

async function savePropagatedStore(store: PropagatedStore): Promise<void> {
  if (Object.keys(store.entries).length === 0 && store.blocked.length === 0) {
    await db.meta.deleteMany({ where: { key: PROPAGATED_LABELS_KEY } });
    return;
  }
  const value = JSON.stringify(store);
  await db.meta.upsert({
    where: { key: PROPAGATED_LABELS_KEY },
    create: { key: PROPAGATED_LABELS_KEY, value },
    update: { value },
  });
}

function normalizeVec(v: Float32Array): Float32Array {
  let normSq = 0;
  for (const x of v) normSq += x * x;
  const norm = Math.sqrt(normSq);
  if (norm > 1e-12) {
    for (let i = 0; i < v.length; i++) v[i]! /= norm;
  }
  return v;
}

function dotVec(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i]! * b[i]!;
  return sum;
}

function areClusterRelatives(a: number, b: number, parentOf: Map<number, number | null>): boolean {
  if (a === b) return true;
  let cur: number | null = a;
  const seen = new Set<number>();
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (cur === b) return true;
    cur = parentOf.get(cur) ?? null;
  }
  cur = b;
  seen.clear();
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (cur === a) return true;
    cur = parentOf.get(cur) ?? null;
  }
  return false;
}

async function getClusterCentroids(): Promise<CentroidCache> {
  await ensureTables();
  const metaRow = await db.meta.findUnique({ where: { key: META_KEY } });
  const parsedMeta = metaRow ? visualClusterMetaSchema.safeParse(safeParseJson(metaRow.value, null)) : null;
  const model = parsedMeta?.success ? parsedMeta.data.model : currentModelId();
  const countRow = await db.$queryRawUnsafe<{ c: bigint | number }[]>(`SELECT COUNT(*) AS c FROM VisualCluster`);
  const groupCount = Number(countRow[0]?.c ?? 0);
  const stamp = `${model}|${parsedMeta?.success ? parsedMeta.data.builtAt : 0}|${groupCount}`;

  if (globalForClusters.refrClusterCentroids?.stamp === stamp) {
    return globalForClusters.refrClusterCentroids;
  }

  const rows = await db.$queryRawUnsafe<{ clusterId: number; vector: Uint8Array; fmt: number }[]>(
    `SELECT vc.id AS clusterId, fe.vector AS vector, fe.fmt AS fmt
     FROM VisualCluster vc
     CROSS JOIN VisualClusterMember vcm ON vcm.clusterId = vc.id AND vcm.rank < ?
     CROSS JOIN FileEmbedding fe ON fe.fileId = vcm.fileId
     WHERE fe.model = ?`,
    CENTROID_SAMPLE_LIMIT,
    model,
  );

  const sums = new Map<number, Float32Array>();
  let dim = 0;
  for (const row of rows) {
    const vec = decodeEmbeddingVector(row.vector, Number(row.fmt));
    if (vec.length === 0) continue;
    if (dim === 0) dim = vec.length;
    if (vec.length !== dim) continue;
    const cid = Number(row.clusterId);
    let acc = sums.get(cid);
    if (!acc) {
      acc = new Float32Array(dim);
      sums.set(cid, acc);
    }
    for (let i = 0; i < dim; i++) acc[i]! += vec[i]!;
  }

  const raw = new Map<number, Float32Array>();
  for (const [cid, acc] of sums) {
    raw.set(cid, normalizeVec(acc));
  }

  const centered = new Map<number, Float32Array>();
  const useCentered = raw.size >= 4 && dim > 0;
  if (useCentered) {
    const mean = new Float32Array(dim);
    for (const v of raw.values()) {
      for (let i = 0; i < dim; i++) mean[i]! += v[i]!;
    }
    for (let i = 0; i < dim; i++) mean[i]! /= raw.size;
    for (const [cid, v] of raw) {
      const shifted = new Float32Array(dim);
      for (let i = 0; i < dim; i++) shifted[i] = v[i]! - mean[i]!;
      centered.set(cid, normalizeVec(shifted));
    }
  } else {
    for (const [cid, v] of raw) centered.set(cid, v);
  }

  const cache: CentroidCache = { stamp, raw, centered, useCentered };
  globalForClusters.refrClusterCentroids = cache;
  return cache;
}

/** Find non-ancestor, non-descendant visual groups semantically close to `clusterId`. */
export async function similarGroups(clusterId: number, limit = 8): Promise<SimilarVisualGroup[]> {
  await ensureTables();
  const capped = Math.max(1, Math.min(limit, 24));
  const [centroids, rows, customLabels, propagated] = await Promise.all([
    getClusterCentroids(),
    db.$queryRawUnsafe<ClusterRow[]>(
      `SELECT id, level, parentId, size, label, topTagsJson, previewJson FROM VisualCluster`,
    ),
    loadCustomLabels(),
    loadPropagatedStore(),
  ]);

  const targetRaw = centroids.raw.get(clusterId);
  const targetCentered = centroids.centered.get(clusterId);
  if (!targetRaw || !targetCentered) return [];

  const parentOf = new Map<number, number | null>();
  const byId = new Map<number, ClusterRow>();
  for (const r of rows) {
    const id = Number(r.id);
    parentOf.set(id, r.parentId === null ? null : Number(r.parentId));
    byId.set(id, r);
  }

  const scored: { id: number; score: number }[] = [];
  for (const [otherId, otherRaw] of centroids.raw) {
    if (areClusterRelatives(clusterId, otherId, parentOf)) continue;
    const rawSim = dotVec(targetRaw, otherRaw);
    const centeredSim = dotVec(targetCentered, centroids.centered.get(otherId)!);
    const passes = centroids.useCentered
      ? centeredSim >= SIMILAR_CENTERED_MIN && rawSim >= SIMILAR_RAW_MIN
      : rawSim >= SIMILAR_RAW_MIN;
    if (!passes) continue;
    scored.push({ id: otherId, score: centroids.useCentered ? centeredSim : rawSim });
  }

  scored.sort((a, b) => b.score - a.score || a.id - b.id);
  const out: SimilarVisualGroup[] = [];
  for (const item of scored.slice(0, capped)) {
    const r = byId.get(item.id);
    if (!r) continue;
    const meta = resolveLabelMeta(item.id, r.label, customLabels, propagated);
    out.push({
      id: item.id,
      label: r.label,
      labelSource: meta.labelSource,
      size: Number(r.size),
      previewIds: safeParseJson<string[]>(r.previewJson, []),
      score: Math.round(item.score * 1000) / 1000,
    });
  }
  return out;
}

/**
 * Recompute all propagated group labels from the current set of manual (`customLabels`) groups.
 * Manual labels are never overwritten; blocked groups stay on their automatic tag label;
 * groups that previously had a propagated label and no longer match any manual neighbor
 * are restored to their automatic tag label.
 */
async function reconcilePropagatedLabels(
  customLabelsArg?: Record<string, string>,
  propagatedArg?: PropagatedStore,
): Promise<{ nextEntries: Record<string, PropagatedEntry>; updatedIds: number[] }> {
  await ensureTables();
  const [customLabels, prevStore, centroids, rows] = await Promise.all([
    customLabelsArg ? Promise.resolve(customLabelsArg) : loadCustomLabels(),
    propagatedArg ? Promise.resolve(propagatedArg) : loadPropagatedStore(),
    getClusterCentroids(),
    db.$queryRawUnsafe<{ id: number; parentId: number | null; label: string }[]>(
      `SELECT id, parentId, label FROM VisualCluster`,
    ),
  ]);

  const parentOf = new Map<number, number | null>();
  const currentLabelById = new Map<number, string>();
  for (const r of rows) {
    const id = Number(r.id);
    parentOf.set(id, r.parentId === null ? null : Number(r.parentId));
    currentLabelById.set(id, r.label);
  }

  const manualIds = Object.keys(customLabels)
    .map(Number)
    .filter((id) => parentOf.has(id) && centroids.raw.has(id));
  const blockedSet = new Set(prevStore.blocked.filter((id) => parentOf.has(id) && !customLabels[String(id)]));
  const nextEntries: Record<string, PropagatedEntry> = {};

  if (manualIds.length > 0) {
    for (const targetId of parentOf.keys()) {
      const targetKey = String(targetId);
      if (customLabels[targetKey] || blockedSet.has(targetId)) continue;
      const targetRaw = centroids.raw.get(targetId);
      const targetCentered = centroids.centered.get(targetId);
      if (!targetRaw || !targetCentered) continue;

      let best: PropagatedEntry | null = null;
      for (const srcId of manualIds) {
        if (areClusterRelatives(srcId, targetId, parentOf)) continue;
        const rawSim = dotVec(centroids.raw.get(srcId)!, targetRaw);
        const centeredSim = dotVec(centroids.centered.get(srcId)!, targetCentered);
        const qualifies = centroids.useCentered
          ? centeredSim >= PROPAGATE_CENTERED_MIN && rawSim >= PROPAGATE_RAW_MIN
          : rawSim >= PROPAGATE_SMALL_RAW_MIN;
        if (!qualifies) continue;
        const score = Math.round((centroids.useCentered ? centeredSim : rawSim) * 1000) / 1000;
        if (!best || score > best.score || (score === best.score && srcId < best.fromId)) {
          best = { label: customLabels[String(srcId)]!, fromId: srcId, score };
        }
      }
      if (best) nextEntries[targetKey] = best;
    }
  }

  const nextStore: PropagatedStore = { entries: nextEntries, blocked: [...blockedSet] };
  await savePropagatedStore(nextStore);

  const updatedIds: number[] = [];
  for (const [key, entry] of Object.entries(nextEntries)) {
    const cid = Number(key);
    if (currentLabelById.get(cid) !== entry.label) {
      await db.$executeRawUnsafe(`UPDATE VisualCluster SET label = ? WHERE id = ?`, entry.label, cid);
      updatedIds.push(cid);
    }
  }

  // Any group that used to have a propagated label and no longer does (and isn't manual)
  // reverts to its automatic tag-derived label.
  for (const key of Object.keys(prevStore.entries)) {
    const cid = Number(key);
    if (!parentOf.has(cid) || customLabels[key] || nextEntries[key]) continue;
    await refreshGroupTagSummary(cid, parentOf.get(cid) ?? null);
    updatedIds.push(cid);
  }

  return { nextEntries, updatedIds };
}

/** Manually rename any visual group (or pass empty string to restore auto-labeling),
 *  automatically propagating manual names to semantically close non-manual neighbors. */
export async function renameGroup(input: {
  clusterId: number;
  name: string;
}): Promise<{ clusterId: number; label: string; custom: boolean; propagatedCount: number }> {
  await ensureTables();
  const exists = await db.$queryRawUnsafe<{ id: number }[]>(
    `SELECT id FROM VisualCluster WHERE id = ?`,
    input.clusterId,
  );
  if (exists.length === 0) {
    throw new Error("Visual group not found.");
  }

  const trimmed = input.name.trim();
  const [labels, propagated] = await Promise.all([loadCustomLabels(), loadPropagatedStore()]);
  const key = String(input.clusterId);
  const wasManual = Boolean(labels[key]);
  const wasPropagated = Boolean(propagated.entries[key]);

  if (trimmed.length > 0) {
    labels[key] = trimmed;
    const nextPropagated: PropagatedStore = {
      entries: propagated.entries,
      blocked: propagated.blocked.filter((id) => id !== input.clusterId),
    };
    await saveCustomLabels(labels);
    await db.$executeRawUnsafe(
      `UPDATE VisualCluster SET label = ? WHERE id = ?`,
      trimmed,
      input.clusterId,
    );
    const { nextEntries } = await reconcilePropagatedLabels(labels, nextPropagated);
    const propagatedCount = Object.values(nextEntries).filter((e) => e.fromId === input.clusterId).length;
    return { clusterId: input.clusterId, label: trimmed, custom: true, propagatedCount };
  }

  delete labels[key];
  await saveCustomLabels(labels);
  const blocked = !wasManual && wasPropagated
    ? [...new Set([...propagated.blocked, input.clusterId])]
    : propagated.blocked;
  await reconcilePropagatedLabels(labels, { entries: propagated.entries, blocked });
  await refreshGroupTagSummary(input.clusterId);
  const rows = await db.$queryRawUnsafe<{ label: string }[]>(
    `SELECT label FROM VisualCluster WHERE id = ?`,
    input.clusterId,
  );
  return { clusterId: input.clusterId, label: rows[0]?.label ?? "", custom: false, propagatedCount: 0 };
}

/** Add/remove tags on an explicit list of files and refresh affected cluster labels. */
export async function tagGroupFiles(input: {
  fileIds: string[];
  add: string[];
  remove: string[];
}): Promise<{ count: number; changes: TagChange[] }> {
  if (input.add.length === 0 && input.remove.length === 0) return { count: 0, changes: [] };
  const uniqueIds = [...new Set(input.fileIds)];
  if (uniqueIds.length === 0) return { count: 0, changes: [] };
  const changes: TagChange[] = [];
  for (let i = 0; i < uniqueIds.length; i += QUERY_CHUNK) {
    const res = await setTags(uniqueIds.slice(i, i + QUERY_CHUNK), input.add, input.remove);
    changes.push(...res.changes);
  }
  const changedIds = changes.map((c) => c.fileId);
  if (changedIds.length > 0) await refreshClustersForFiles(changedIds);
  return { count: changedIds.length, changes };
}

function isTagRelated(a: string, b: string): boolean {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

/** Refresh `label` and `topTagsJson` for every cluster containing any of `fileIds` (parents before children). */
async function refreshClustersForFiles(fileIds: string[], extraClusterIds: number[] = []) {
  await ensureTables();
  const idMap = await resolveFileIds(fileIds);
  const intIds = fileIds.map((h) => idMap.get(h)).filter((id): id is number => id !== undefined);
  const clusterIds = new Set<number>(extraClusterIds.filter((id) => id > 0));
  for (let i = 0; i < intIds.length; i += QUERY_CHUNK) {
    const chunk = intIds.slice(i, i + QUERY_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await db.$queryRawUnsafe<{ clusterId: number }[]>(
      `SELECT DISTINCT clusterId FROM VisualClusterMember WHERE fileId IN (${placeholders})`,
      ...chunk,
    );
    for (const r of rows) clusterIds.add(Number(r.clusterId));
  }
  if (clusterIds.size === 0) return;

  const idList = [...clusterIds];
  const metaRows: { id: number; level: number; parentId: number | null }[] = [];
  for (let i = 0; i < idList.length; i += QUERY_CHUNK) {
    const chunk = idList.slice(i, i + QUERY_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await db.$queryRawUnsafe<{ id: number; level: number; parentId: number | null }[]>(
      `SELECT id, level, parentId FROM VisualCluster WHERE id IN (${placeholders})`,
      ...chunk,
    );
    metaRows.push(...rows);
  }
  metaRows.sort((a, b) => Number(a.level) - Number(b.level) || Number(a.id) - Number(b.id));
  for (const row of metaRows) {
    await refreshGroupTagSummary(Number(row.id), row.parentId === null ? null : Number(row.parentId));
  }
}

async function refreshGroupTagSummary(clusterId: number, parentId: number | null = null) {
  await ensureTables();
  const exists = await db.$queryRawUnsafe<{ id: number; parentId: number | null }[]>(
    `SELECT id, parentId FROM VisualCluster WHERE id = ?`,
    clusterId,
  );
  if (exists.length === 0) return;
  const resolvedParentId = parentId ?? (exists[0]!.parentId === null ? null : Number(exists[0]!.parentId));

  const sizeRows = await db.$queryRawUnsafe<{ c: bigint | number }[]>(
    `SELECT COUNT(*) AS c
     FROM VisualClusterMember vcm
     WHERE vcm.clusterId = ?
       AND NOT EXISTS (SELECT 1 FROM FileMeta m WHERE m.fileId = vcm.fileId AND m.duplicateOf IS NOT NULL)`,
    clusterId,
  );
  const memberCount = Number(sizeRows[0]?.c ?? 0);
  if (memberCount === 0) return;

  const tagRows = await db.$queryRawUnsafe<{ name: string; c: bigint | number }[]>(
    `SELECT t.name AS name, COUNT(*) AS c
     FROM VisualClusterMember vcm
     JOIN FileTag ft ON ft.fileId = vcm.fileId
     JOIN Tag t ON t.id = ft.tagId
     WHERE vcm.clusterId = ?
       AND NOT EXISTS (SELECT 1 FROM FileMeta m WHERE m.fileId = vcm.fileId AND m.duplicateOf IS NOT NULL)
     GROUP BY t.id`,
    clusterId,
  );
  const counts = new Map<string, number>();
  for (const row of tagRows) {
    counts.set(row.name, Number(row.c));
  }

  const ranked = [...counts.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    const depthDiff = b[0].split("/").length - a[0].split("/").length;
    if (depthDiff !== 0) return depthDiff;
    return a[0].localeCompare(b[0]);
  });

  const chosen: [string, number][] = [];
  for (const [tag, cnt] of ranked) {
    const prefix = tag + "/";
    let redundant = false;
    for (const [other, otherCnt] of counts) {
      if (other.startsWith(prefix) && otherCnt >= 0.65 * cnt) {
        redundant = true;
        break;
      }
    }
    if (redundant) continue;
    chosen.push([tag, cnt]);
    if (chosen.length >= 5) break;
  }

  const size = Math.max(1, memberCount);
  const topTags: ClusterTagStat[] = chosen.map(([tag, count]) => ({
    tag,
    count,
    share: Math.round((count / size) * 10000) / 10000,
  }));

  let parentDominant: Set<string> | null = null;
  if (resolvedParentId !== null) {
    const parentRows = await db.$queryRawUnsafe<{ label: string; topTagsJson: string }[]>(
      `SELECT label, topTagsJson FROM VisualCluster WHERE id = ?`,
      resolvedParentId,
    );
    const parent = parentRows[0];
    if (parent) {
      parentDominant = new Set<string>();
      for (const t of safeParseJson<ClusterTagStat[]>(parent.topTagsJson, [])) {
        if (t.share >= 0.5) parentDominant.add(t.tag);
      }
      if (parent.label) {
        for (const part of parent.label.split(" · ")) {
          if (part.trim()) parentDominant.add(part.trim());
        }
      }
    }
  }

  const minCount = size >= 3 ? 2 : 1;
  const qualifying = topTags.filter((item) => item.count >= minCount && item.share >= 0.25);
  const pickParts = (candidates: ClusterTagStat[]): string[] => {
    const parts: string[] = [];
    for (const item of candidates) {
      if (parts.some((p) => isTagRelated(p, item.tag))) continue;
      parts.push(item.tag);
      if (parts.length >= 2) break;
    }
    return parts;
  };

  let labelParts: string[] = [];
  if (parentDominant && parentDominant.size > 0) {
    const parentSet = parentDominant;
    const distinct = qualifying.filter(
      (item) => ![...parentSet].some((pt) => isTagRelated(item.tag, pt)),
    );
    labelParts = pickParts(distinct);
  }
  if (labelParts.length === 0) {
    labelParts = pickParts(qualifying);
  }

  const [customLabels, propagated] = await Promise.all([loadCustomLabels(), loadPropagatedStore()]);
  const overrideLabel = customLabels[String(clusterId)] ?? propagated.entries[String(clusterId)]?.label;

  await db.$executeRawUnsafe(
    `UPDATE VisualCluster SET label = ?, topTagsJson = ? WHERE id = ?`,
    overrideLabel ?? labelParts.join(" · "),
    JSON.stringify(topTags),
    clusterId,
  );
}

/** Create a new board from all matching files in a visual group. */
export async function createBoardFromGroup(input: {
  clusterId: number;
  untaggedOnly?: boolean;
  boardName: string;
}): Promise<{ name: string; added: number; skipped: number }> {
  const fileIds = await getGroupFileIds(input.clusterId, input.untaggedOnly);
  if (fileIds.length === 0) {
    throw new Error(input.untaggedOnly ? "No untagged images in this group." : "No matching images in this group.");
  }
  const stored = boards.create(input.boardName);
  let added = 0;
  let skipped = 0;
  for (let i = 0; i < fileIds.length; i += QUERY_CHUNK) {
    const r = await boards.addFiles(stored, fileIds.slice(i, i + QUERY_CHUNK));
    added += r.added;
    skipped += r.skipped;
  }
  return { name: stored, added, skipped };
}

/** Add all matching files in a visual group to the active queue. */
export async function addGroupToQueue(input: {
  clusterId: number;
  untaggedOnly?: boolean;
  replace?: boolean;
}): Promise<{ added: number; total: number; matched: number }> {
  const fileIds = await getGroupFileIds(input.clusterId, input.untaggedOnly);
  if (fileIds.length === 0) {
    return { added: 0, total: queue.getQueue().length, matched: 0 };
  }
  const existing = input.replace ? [] : queue.getQueue();
  const seen = new Set(existing);
  const next = [...existing];
  let added = 0;
  for (const id of fileIds) {
    if (!seen.has(id)) {
      seen.add(id);
      next.push(id);
      added++;
    }
  }
  queue.setQueue(next);
  return { added, total: next.length, matched: fileIds.length };
}
