import "server-only";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { db } from "refr/server/db";
import { forFiles, tree } from "./tags";
import { getRules } from "./tagRules";
import * as config from "./config";
import { paths } from "./dataDir";
import { thumbPath, hasThumb, thumbStatus } from "./thumbs";
import { resolveFileId, resolveFileIds } from "./fileIds";
import { decodeEmbeddingVector, encodeFloat16 } from "refr/lib/float16";
import { isUnder } from "refr/lib/tag-names";
import { conflictingExclusiveTags, exclusiveImplicationTriggers, resolveAlias } from "refr/lib/tag-rules";
import {
  isTagSuggestionBlacklisted,
  matchSuggestionBlacklist,
  resolveSuggestionBlacklist,
  type SuggestionBlacklistEntry,
} from "refr/lib/suggestion-blacklist";
import type { TagModelMode } from "refr/lib/ml-models";
import type { SuggestionScope } from "refr/lib/suggestion-scopes";

const execFileP = promisify(execFile);

const ML_DIR = path.resolve(process.cwd(), "ml");
const ML_VENV = path.join(ML_DIR, ".venv");
const QUERY_CHUNK = 500;

/** Float32Array → owned bytes for Prisma Bytes columns. */
function vecToBytes(v: Float32Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(v.byteLength);
  out.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  return out;
}

export type MlStatus = {
  enabled: boolean;
  state: "disabled" | "bootstrapping" | "starting" | "ready" | "error";
  device?: string;
  model?: string;
  embedded: number;
  total: number;
  embeddingRunning: boolean;
  log: string[];
  error?: string;
  /** Tag-vector & shared-model status, for the settings panel. */
  tags?: {
    total: number;
    vectors: number;
    shared?: {
      ready: boolean;
      training: boolean;
      trainedTags: number;
      graphLoaded: boolean;
      graphFileExists: boolean;
      graphFiles: number;
      error?: string | null;
    };
    warming: boolean;
  };
};

type MlRuntime = {
  state: MlStatus["state"];
  bootLog: string[];
  lastError?: string;
  child: ChildProcess | null;
  bootstrapChild?: ChildProcess | null;
  port?: number | null;
  healthInfo: { device?: string; model?: string; embedBatchSize?: number };
  healthCache: { ready: boolean; t: number; model: string } | null;
  restarts: number;
  stopping: boolean;
  starting: Promise<void> | null;
  restartTimer: NodeJS.Timeout | null;
  exitRegistered: boolean;
  tagRefresh: Promise<void> | null;
  tagRefreshRequested: boolean;
  tagRefreshTimer?: NodeJS.Timeout | null;
  tagGeneration: number;
  tagWarmCleanKey?: string | null;
  matrixCache?: {
    key: string;
    byTagId: Map<number, CachedTagEntry>;
    rows: MatrixRow[] | null;
  } | null;
};

type CachedTagEntry = {
  name: string;
  centroid?: Float32Array;
};

const globalForMl = globalThis as typeof globalThis & {
  refrMl?: MlRuntime;
  refrEmbedJob?: { running: boolean; rerun?: boolean; promise?: Promise<void> | null };
};
// Next's instrumentation and request graphs share the actual process owner.
const runtime = globalForMl.refrMl ??= {
  state: "disabled", bootLog: [], child: null, healthInfo: {}, healthCache: null,
  restarts: 0, stopping: false, starting: null, restartTimer: null, exitRegistered: false,
  tagRefresh: null, tagRefreshRequested: false, tagRefreshTimer: null, tagGeneration: 0,
  tagWarmCleanKey: null,
  matrixCache: null,
};

// Kill the sidecar when the Node process exits so it doesn't orphan and squat
// on the port (which would make the next server start think ML is "ready" from
// the stale /health response while POSTs silently fail).
if (!runtime.exitRegistered) {
  runtime.exitRegistered = true;
  process.on("exit", () => {
    if (runtime.child) {
      try {
        runtime.child.kill();
      } catch {
        // already gone
      }
    }
  });
}

function log(line: string) {
  runtime.bootLog.push(line);
  if (runtime.bootLog.length > 200) runtime.bootLog.shift();
}

export async function status(): Promise<MlStatus> {
  const cfg = config.get().ml;
  if (!cfg.enabled) {
    const [total, embedded] = await Promise.all([
      db.file.count(),
      db.fileEmbedding.count({ where: { model: currentModelId() } }),
    ]);
    return { enabled: false, state: "disabled", embedded, total, embeddingRunning: false, log: runtime.bootLog.slice(-50) };
  }
  // Run counts, health check, and tag stats concurrently instead of sequentially.
  const [total, embedded, h, tags] = await Promise.all([
    db.file.count(),
    db.fileEmbedding.count({ where: { model: currentModelId() } }),
    health(),
    tagStats(),
  ]);
  const embeddingRunning = cfg.enabled && embedJob.running;
  checkModel(h);
  const live: MlStatus["state"] = h
    ? h.status === "ready" && h.model === currentModelId()
      ? "ready"
      : "starting"
    : runtime.state === "disabled"
      ? "starting"
      : runtime.state;
  return {
    enabled: true,
    state: live,
    device: h?.device ?? runtime.healthInfo.device,
    model: h?.model ?? runtime.healthInfo.model,
    embedded,
    total,
    embeddingRunning,
    log: runtime.bootLog.slice(-50),
    error: live === "error" ? runtime.lastError : undefined,
    tags,
  };
}

/** Lightweight readiness check (0 DB queries, 3s positive health cache) for pages/menus
 *  that only need to know whether ML is enabled and ready. */
export async function readyState(): Promise<{ enabled: boolean; state: MlStatus["state"] }> {
  const cfg = config.get().ml;
  if (!cfg.enabled) return { enabled: false, state: "disabled" };
  if (await isReady()) return { enabled: true, state: "ready" };
  return { enabled: true, state: runtime.state === "disabled" ? "starting" : runtime.state };
}

async function tagStats(): Promise<MlStatus["tags"]> {
  const modelId = currentModelId();
  const [total, vectors, shared] = await Promise.all([
    db.tag.count(),
    db.tagVector.count({ where: { model: vectorParams(modelId).key } }),
    fetchSharedStatus(!embedJob.running),
  ]);
  return {
    total,
    vectors,
    shared,
    warming: runtime.tagRefresh !== null || !!shared?.training,
  };
}

async function pythonBin(): Promise<string> {
  return path.join(ML_VENV, "bin", "python");
}

async function validatePython(): Promise<string> {
  for (const cmd of ["python3", "python"]) {
    try {
      const { stdout } = await execFileP(cmd, ["-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')"]);
      const [maj, min] = stdout.trim().split(".").map(Number);
      if ((maj ?? 0) >= 3 && (min ?? 0) >= 10) return cmd;
    } catch {
      // try next
    }
  }
  throw new Error("python ≥ 3.10 not found on PATH");
}

const REQ_FILE = path.join(ML_DIR, "requirements.txt");
const REQ_STAMP = path.join(ML_VENV, ".requirements.sha256");

function requirementsHash(): string | null {
  if (!fs.existsSync(REQ_FILE)) return null;
  return crypto.createHash("sha256").update(fs.readFileSync(REQ_FILE)).digest("hex");
}

async function installRequirements(py: string, message: string): Promise<void> {
  log(message);
  // Invoke via `python -m pip` rather than `bin/pip` so relocated venvs
  // (whose bin/pip shebang still points at the pre-move path) keep working.
  const install = spawn(py, ["-m", "pip", "install", "-r", REQ_FILE]);
  runtime.bootstrapChild = install;
  install.stdout.on("data", (d: Buffer) => log(d.toString().trim()));
  install.stderr.on("data", (d: Buffer) => log(d.toString().trim()));
  try {
    await new Promise<void>((resolve, reject) => {
      install.on("error", reject);
      install.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`pip exited ${code}`))));
    });
  } finally {
    if (runtime.bootstrapChild === install) runtime.bootstrapChild = null;
  }
  const hash = requirementsHash();
  if (hash) {
    try {
      fs.writeFileSync(REQ_STAMP, hash + "\n", "utf8");
    } catch {
      // non-fatal: next boot will re-verify
    }
  }
  log("dependencies installed");
}

async function syncVenvRequirements(py: string): Promise<void> {
  const expected = requirementsHash();
  if (!expected) return;
  try {
    if (fs.existsSync(REQ_STAMP) && fs.readFileSync(REQ_STAMP, "utf8").trim() === expected) return;
  } catch {
    // unreadable stamp — re-sync
  }
  try {
    await installRequirements(py, "syncing Python dependencies (requirements.txt updated)…");
  } catch (e) {
    // Non-fatal on an already-existing venv: keep the CLIP sidecar bootable even
    // if PyPI is unreachable or a new optional dependency fails to install.
    log(`warning: dependency sync failed (${e instanceof Error ? e.message : String(e)}); continuing with existing venv`);
  }
}

async function ensureVenv(onProgress?: () => void) {
  const py = await pythonBin();
  if (fs.existsSync(py)) {
    await syncVenvRequirements(py);
    return;
  }
  // one-time: relocate a legacy data-dir venv instead of re-downloading GBs.
  // bin/python is a symlink to the system interpreter, so it survives the move.
  const legacy = path.join(paths.root, "ml-venv");
  if (!fs.existsSync(ML_VENV) && fs.existsSync(legacy)) {
    try {
      fs.renameSync(legacy, ML_VENV);
      log("relocated legacy venv to ml/.venv");
      if (fs.existsSync(py)) {
        await syncVenvRequirements(py);
        return;
      }
    } catch {
      // cross-device or partial move — fall through and recreate
    }
  }
  const sysPython = await validatePython();
  log("creating venv…");
  await execFileP(sysPython, ["-m", "venv", ML_VENV]);
  await installRequirements(py, "installing dependencies (this downloads several GB on first run)…");
  onProgress?.();
}

function spawnSidecar() {
  const cfg = config.get().ml;
  const args = [
    path.join(ML_DIR, "server.py"),
    "--db", paths.db,
    "--thumbs", paths.thumbnails,
    "--port", String(cfg.port),
    "--model", cfg.model,
    "--pretrained", cfg.pretrained,
    "--shared-model", paths.mlSharedModel,
    "--knn-graph", paths.mlKnnGraph,
    "--tag-rules", paths.tagRules,
    ...(cfg.exclusivityTraining ? [] : ["--no-exclusivity-training"]),
  ];
  return new Promise<ChildProcess>((resolve, reject) => {
    void pythonBin().then((py) => {
      const c = spawn(py, args, { stdio: ["ignore", "pipe", "pipe"] });
      c.stdout?.on("data", (d: Buffer) => log(d.toString().trim()));
      c.stderr?.on("data", (d: Buffer) => log(d.toString().trim()));
      c.on("spawn", () => resolve(c));
      c.on("error", reject);
    }, reject);
  });
}

async function waitReady(timeoutMs = 600_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (runtime.stopping || !config.get().ml.enabled || runtime.child?.exitCode !== null) return false;
    const h = await health();
    if (runtime.stopping || !config.get().ml.enabled) return false;
    // model check: a dying predecessor (other model) can still answer /health
    if (h?.status === "ready" && h.model === currentModelId()) {
      runtime.healthInfo = { device: h.device, model: h.model, embedBatchSize: h.embedBatchSize };
      return true;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

async function health(): Promise<{ status: string; device?: string; model?: string; embedBatchSize?: number } | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${config.get().ml.port}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    return (await res.json()) as { status: string; device?: string; model?: string; embedBatchSize?: number };
  } catch {
    return null;
  }
}

// A short positive-only cache keeps embedding loops from hammering /health.
const HEALTH_TTL = 3000;

export async function isReady(): Promise<boolean> {
  if (!config.get().ml.enabled) return false;
  const now = Date.now();
  // Only cache positive results — caching "not ready" would stall
  // enqueueEmbeddings right after the sidecar comes up (waitReady polls
  // health() directly, bypassing this cache, so the cache can hold a stale
  // false from the loading phase).
  const modelId = currentModelId();
  if (runtime.healthCache?.ready && runtime.healthCache.model === modelId && now - runtime.healthCache.t < HEALTH_TTL) return true;
  const h = await health();
  checkModel(h);
  // A sidecar still serving another model is not ready: its vectors would be
  // stored under the configured model's id.
  const ready = h?.status === "ready" && h.model === modelId;
  runtime.healthCache = { ready, t: now, model: modelId };
  if (ready && h) {
    runtime.healthInfo = {
      device: h.device ?? runtime.healthInfo.device,
      model: h.model ?? runtime.healthInfo.model,
      embedBatchSize: h.embedBatchSize,
    };
  }
  if (ready && !runtime.stopping && config.get().ml.enabled) runtime.state = "ready";
  return ready;
}

/** config.yaml's ml.model/pretrained/port changed under a running sidecar → restart
 *  it with the new settings (the sidecar takes model/port as CLI args). */
function checkModel(h: { status: string; model?: string } | null) {
  if (runtime.starting || runtime.stopping || !config.get().ml.enabled) return;
  const portChanged = runtime.child !== null && runtime.port != null && runtime.port !== config.get().ml.port;
  const modelChanged = h?.status === "ready" && !!h.model && h.model !== currentModelId();
  if (!portChanged && !modelChanged) return;
  log(portChanged
    ? `port changed (${runtime.port} → ${config.get().ml.port}); restarting sidecar…`
    : `model changed (${h?.model} → ${currentModelId()}); restarting sidecar…`);
  const child = runtime.child;
  runtime.child = null; // detach first so its exit isn't treated as a crash
  runtime.port = null;
  runtime.healthCache = null;
  child?.kill();
  void start();
}

/** Quick POST to verify the sidecar is actually functional (not just /health). */
async function probeSidecar(): Promise<boolean> {
  try {
    await post("/embed/text", { texts: ["probe"] });
    return true;
  } catch {
    return false;
  }
}

/** Kill whatever process is listening on a port (stale sidecar from a crashed
 *  previous server). Linux-only; no-op if lsof isn't available. Uses
 *  `-sTCP:LISTEN` and excludes `process.pid` so keep-alive client sockets to
 *  the sidecar never cause us to kill the Next.js server itself. */
async function killPort(port: number): Promise<void> {
  try {
    const { stdout } = await execFileP("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { timeout: 5000 });
    const pids = stdout
      .split(/\s+/)
      .map((s) => Number(s))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone or EPERM
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  } catch {
    // lsof missing or no listening process — not fatal
  }
}

function start(): Promise<void> {
  if (runtime.starting) return runtime.starting;
  if (runtime.restartTimer) clearTimeout(runtime.restartTimer);
  runtime.restartTimer = null;
  const pending = startSidecar().finally(() => { runtime.starting = null; });
  runtime.starting = pending;
  return pending;
}

async function startSidecar() {
  runtime.stopping = false;
  runtime.state = "bootstrapping";
  runtime.bootLog = [];
  runtime.lastError = undefined;
  try {
    // Reuse a healthy, functional sidecar from a previous session if one is
    // already on the port — avoids a multi-minute model reload on dev restarts.
    const h = await health();
    if (runtime.stopping || !config.get().ml.enabled) return;
    if (h?.status === "ready" && h.model === currentModelId()) {
      if (await probeSidecar()) {
        if (runtime.stopping || !config.get().ml.enabled) return;
        runtime.state = "ready";
        runtime.healthInfo = { device: h.device, model: h.model, embedBatchSize: h.embedBatchSize };
        runtime.restarts = 0;
        log("reusing existing sidecar");
        void enqueueEmbeddings();
        return;
      }
      if (runtime.stopping || !config.get().ml.enabled) return;
      // Stale sidecar responds to /health but POSTs fail (orphaned process from
      // a crashed/killed previous server). Evict it before spawning our own.
      log("evicting stale sidecar on port…");
      await killPort(config.get().ml.port);
    } else if (h?.model && h.model !== currentModelId()) {
      // a sidecar for another model (orphan, or ours mid-shutdown) holds the port
      log("evicting sidecar for a different model…");
      await killPort(config.get().ml.port);
    }

    await ensureVenv();
    if (runtime.stopping || !config.get().ml.enabled) return;
    runtime.state = "starting";
    log("starting sidecar…");
    const port = config.get().ml.port;
    const child = await spawnSidecar();
    runtime.child = child;
    runtime.port = port;
    child.on("exit", (code) => {
      if (runtime.child !== child) return;
      runtime.child = null;
      runtime.port = null;
      runtime.healthCache = null;
      if (runtime.stopping || !config.get().ml.enabled) return;
      runtime.state = "error";
      runtime.lastError = `sidecar exited (${code})`;
      if (runtime.restarts < 3) {
        runtime.restarts++;
        log(`restarting sidecar (attempt ${runtime.restarts}/3)…`);
        runtime.restartTimer = setTimeout(() => {
          runtime.restartTimer = null;
          void (runtime.starting ?? Promise.resolve()).then(() => {
            if (!runtime.stopping && config.get().ml.enabled && runtime.state === "error") void start();
          });
        }, 2000 * runtime.restarts);
      }
    });
    if (runtime.stopping || !config.get().ml.enabled) {
      child.kill();
      runtime.child = null;
      return;
    }
    const ok = await waitReady();
    // Verify OUR child is still alive AND functional — a stale sidecar on the
    // port can answer /health before the new child crashes on bind, making
    // waitReady return true for the wrong process. The POST probe catches this.
    const functional = ok && child.exitCode === null && (await probeSidecar());
    if (runtime.stopping || !config.get().ml.enabled) return;
    if (functional) {
      runtime.state = "ready";
      runtime.restarts = 0;
      log("sidecar ready");
      void enqueueEmbeddings();
    } else {
      runtime.state = "error";
      runtime.lastError = ok
        ? "sidecar health check passed but POST failed — port may be in use by a stale process"
        : "sidecar did not become ready";
      log(`error: ${runtime.lastError}`);
      child.kill();
    }
  } catch (e) {
    if (runtime.stopping || !config.get().ml.enabled) return;
    runtime.state = "error";
    runtime.lastError = e instanceof Error ? e.message : String(e);
    log(`error: ${runtime.lastError}`);
  }
}

function stop() {
  runtime.stopping = true;
  if (runtime.restartTimer) clearTimeout(runtime.restartTimer);
  runtime.restartTimer = null;
  runtime.bootstrapChild?.kill();
  runtime.bootstrapChild = null;
  runtime.child?.kill();
  runtime.child = null;
  runtime.port = null;
  runtime.state = "disabled";
  runtime.healthInfo = {};
  runtime.healthCache = null;
}

export async function setEnabled(enabled: boolean) {
  config.patch({ ml: { enabled } });
  if (enabled) {
    // Re-enabling during a cancelled bootstrap waits for its cleanup first.
    if (runtime.stopping && runtime.starting) {
      void runtime.starting.then(() => { if (config.get().ml.enabled) void start(); });
    } else void start(); // bootstrap is long; status() polls progress
  } else {
    stop();
  }
  return status();
}

/** Called at server boot. */
export async function bootMl() {
  if (config.get().ml.enabled) void start();
}

// ---------------------------------------------------------------- embeddings

// Instrumentation and route handlers have separate module graphs, but share
// this process-wide worker flag (including the single-flight guard).
const embedJob = globalForMl.refrEmbedJob ??= { running: false };

type EmbedBatch = {
  batchEnd: number;
  withThumbs: { intId: number; fileId: string }[];
};

async function fetchNextEmbedBatch(
  modelId: string,
  startCursor: number,
  batchSize: number,
): Promise<EmbedBatch | null> {
  let cursor = startCursor;
  const collected: { intId: number; fileId: string }[] = [];
  for (;;) {
    const need = batchSize - collected.length;
    const batch = await db.$queryRawUnsafe<{ intId: number | bigint; fileId: string }[]>(
      `SELECT f.id AS intId, f.hash AS fileId FROM File f
       LEFT JOIN FileEmbedding fe ON fe.fileId = f.id AND fe.model = ?
       WHERE fe.fileId IS NULL AND f.id > ?
       ORDER BY f.id LIMIT ?`,
      modelId,
      cursor,
      need,
    );
    if (batch.length === 0) {
      return collected.length > 0 ? { batchEnd: cursor, withThumbs: collected } : null;
    }
    cursor = Number(batch[batch.length - 1]!.intId);
    const checked = await Promise.all(
      batch.map(async (b) =>
        (await fsp.access(thumbPath(b.fileId)).then(() => true, () => false))
          ? { intId: Number(b.intId), fileId: b.fileId }
          : null,
      ),
    );
    for (const item of checked) {
      if (item !== null) collected.push(item);
    }
    if (collected.length >= batchSize || batch.length < need) {
      return collected.length > 0 ? { batchEnd: cursor, withThumbs: collected } : null;
    }
  }
}

const EMBED_UPSERT_CHUNK = 200;
// Cold first-time torch.compile on a slow CPU server can take ~40-90s on the first bulk batch.
const EMBED_BATCH_TIMEOUT_MS = 300_000;

async function writeEmbeddingBatch(
  withThumbs: { intId: number; fileId: string }[],
  vectors: Float32Array[],
  kept: number[],
  modelId: string,
): Promise<void> {
  if (kept.length === 0) return;
  const now = Date.now();
  for (let offset = 0; offset < kept.length; offset += EMBED_UPSERT_CHUNK) {
    const end = Math.min(kept.length, offset + EMBED_UPSERT_CHUNK);
    const placeholders: string[] = [];
    const params: unknown[] = [];
    for (let i = offset; i < end; i++) {
      const idx = kept[i]!;
      placeholders.push("(?, ?, 1, ?, ?)");
      params.push(withThumbs[idx]!.intId, encodeFloat16(vectors[i]!), modelId, now);
    }
    await db.$executeRawUnsafe(
      `INSERT INTO "FileEmbedding" ("fileId", "vector", "fmt", "model", "updatedAt")
       SELECT column1, column2, column3, column4, column5
       FROM (VALUES ${placeholders.join(",")})
       WHERE EXISTS (SELECT 1 FROM "File" f WHERE f.id = column1)
       ON CONFLICT("fileId") DO UPDATE SET
         "vector" = excluded."vector",
         "fmt" = excluded."fmt",
         "model" = excluded."model",
         "updatedAt" = excluded."updatedAt"`,
      ...params,
    );
  }
}

type InFlightEmbed = {
  batch: EmbedBatch;
  promise: Promise<{ vectors: Float32Array[]; kept: number[] }>;
};

function startEmbedBatch(batch: EmbedBatch): InFlightEmbed {
  const promise = embedImages(
    batch.withThumbs.map((b) => thumbPath(b.fileId)),
    EMBED_BATCH_TIMEOUT_MS,
  );
  // Prevent unhandled rejection if an earlier batch fails or cancels before we await this one.
  promise.catch(() => undefined);
  return { batch, promise };
}

/** Background: embed files lacking a current-model embedding in pipelined batches. */
export function enqueueEmbeddings(): Promise<void> {
  if (!config.get().ml.enabled || thumbStatus().running) return Promise.resolve();
  if (embedJob.running) {
    // the running pass's keyset cursor may already be past newly missing rows
    // (e.g. after reembedAll) — sweep again once it finishes
    embedJob.rerun = true;
    return Promise.resolve();
  }
  embedJob.running = true;
  embedJob.rerun = false;
  const run = (async () => {
    try {
      do {
        embedJob.rerun = false;
        if (!config.get().ml.enabled || thumbStatus().running) return;
        if (!(await isReady())) {
          if (runtime.starting) {
            await runtime.starting;
          }
          if (!config.get().ml.enabled || thumbStatus().running || !(await isReady())) {
            console.warn("[ml] embedding pass skipped: sidecar not ready");
            return;
          }
        }
        const modelId = currentModelId();
        const advertised = runtime.healthInfo.embedBatchSize;
        const batchSize =
          typeof advertised === "number" && Number.isInteger(advertised) && advertised >= 1 && advertised <= 256
            ? advertised
            : runtime.healthInfo.device === "cuda"
              ? 64
              : 16;
        // Keyset-page by f.id so thumbless files never stall the queue. Keep up to two
        // /embed/image requests in flight so the sidecar decodes & resizes batch N+1 on
        // decode_pool while batch N executes model inference, overlapped with batch N-1's
        // SQLite write and batch N+1's path prefetch.
        const first = await fetchNextEmbedBatch(modelId, 0, batchSize);
        if (!first) continue;
        let active: InFlightEmbed | null = startEmbedBatch(first);
        let next: InFlightEmbed | null = null;
        let exhausted = false;
        let pendingWrite: Promise<void> = Promise.resolve();
        let retries = 0;
        try {
          while (active) {
            const current = active;
            // Overlap prior batch's DB write + next batch's SQLite read + next batch's HTTP
            // dispatch (sidecar image decode) with `current.promise` inference.
            const nextPrep: Promise<InFlightEmbed | null> =
              next !== null
                ? Promise.resolve(next)
                : exhausted
                  ? Promise.resolve(null)
                  : pendingWrite.then(async () => {
                      if (!config.get().ml.enabled || thumbStatus().running) return null;
                      const nextBatch = await fetchNextEmbedBatch(modelId, current.batch.batchEnd, batchSize);
                      if (!nextBatch) {
                        exhausted = true;
                        return null;
                      }
                      if (!config.get().ml.enabled || thumbStatus().running) return null;
                      return startEmbedBatch(nextBatch);
                    });
            try {
              const { vectors, kept } = await current.promise;
              await pendingWrite;
              pendingWrite = writeEmbeddingBatch(current.batch.withThumbs, vectors, kept, modelId);
              const preparedNext = await nextPrep;
              retries = 0;
              if (!preparedNext) {
                active = null;
                next = null;
                break;
              }
              if (!config.get().ml.enabled || !(await isReady()) || thumbStatus().running) {
                next = preparedNext;
                active = null;
                return;
              }
              active = preparedNext;
              next = null;
            } catch (err) {
              const preparedNext = await nextPrep.catch(() => null);
              if (preparedNext) {
                await preparedNext.promise.catch(() => undefined);
              }
              await pendingWrite.catch(() => undefined);
              pendingWrite = Promise.resolve();
              next = null;
              exhausted = false;
              const msg = err instanceof Error ? err.message : String(err);
              if (retries < 1 && config.get().ml.enabled && !thumbStatus().running) {
                retries++;
                console.warn(`[ml] embedding batch failed (${msg}); retrying once…`);
                await new Promise((r) => setTimeout(r, 1000));
                if (!config.get().ml.enabled || !(await isReady()) || thumbStatus().running) return;
                active = startEmbedBatch(current.batch);
                continue;
              }
              console.error("[ml] embedding pass aborted:", msg);
              active = null;
              return; // sidecar/DB hiccup — next scan/boot retries
            }
          }
        } finally {
          if (next) {
            await next.promise.catch(() => undefined);
          }
          await pendingWrite.catch((err) => {
            console.error("[ml] embedding batch write failed:", err instanceof Error ? err.message : String(err));
          });
        }
      } while (embedJob.rerun);
    } finally {
      embedJob.running = false;
      embedJob.rerun = false;
      embedJob.promise = null;
      void enqueueTagVectors();
    }
  })();
  if (embedJob.running) embedJob.promise = run;
  return run;
}

/** Kick off embeddings (or schedule a rerun if one is in flight) and wait for completion. */
export async function waitForEmbeddings(): Promise<void> {
  if (!config.get().ml.enabled || thumbStatus().running) return;
  void enqueueEmbeddings();
  while (embedJob.running && embedJob.promise) {
    await embedJob.promise;
  }
}

export function currentModelId(): string {
  const cfg = config.get().ml;
  return `${cfg.model}__${cfg.pretrained}`;
}

/** ponytail: test hook — lets vitest fake "ready" without a real sidecar process. */
export function _setStateForTest(s: MlStatus["state"]) {
  runtime.state = s;
}

export class SidecarError extends Error {}

async function getJson<T>(endpoint: string, timeoutMs = 5_000): Promise<T> {
  try {
    const res = await fetch(`http://127.0.0.1:${config.get().ml.port}${endpoint}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`sidecar ${endpoint}: ${res.status}`);
    return (await res.json()) as T;
  } catch (cause) {
    throw new SidecarError("Semantic search is unavailable. Please try again.", { cause });
  }
}

async function post<T>(endpoint: string, body: unknown, timeoutMs = 120_000): Promise<T> {
  try {
    const res = await fetch(`http://127.0.0.1:${config.get().ml.port}${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`sidecar ${endpoint}: ${res.status}`);
    return (await res.json()) as T;
  } catch (cause) {
    throw new SidecarError("Semantic search is unavailable. Please try again.", { cause });
  }
}

export async function embedText(texts: string[]): Promise<Float32Array[]> {
  const r = await post<{ vectors: number[][] }>("/embed/text", { texts });
  return r.vectors.map((v) => Float32Array.from(v));
}

async function embedImages(
  imagePaths: string[],
  timeoutMs = 120_000,
): Promise<{ vectors: Float32Array[]; kept: number[] }> {
  const r = await post<{ vectors?: number[][]; vectorsB64?: string; dim?: number; kept: number[] }>(
    "/embed/image",
    { paths: imagePaths, encoding: "f32b64" },
    timeoutMs,
  );
  if (typeof r.vectorsB64 === "string" && typeof r.dim === "number") {
    if (r.dim <= 0 || r.kept.length === 0) return { vectors: [], kept: r.kept };
    const buf = Buffer.from(r.vectorsB64, "base64");
    const rowBytes = r.dim * 4;
    const vectors: Float32Array[] = [];
    for (let i = 0; i < r.kept.length; i++) {
      const start = i * rowBytes;
      const copy = new Uint8Array(rowBytes);
      copy.set(buf.subarray(start, start + rowBytes));
      vectors.push(new Float32Array(copy.buffer));
    }
    return { vectors, kept: r.kept };
  }
  return { vectors: (r.vectors ?? []).map((v) => Float32Array.from(v)), kept: r.kept };
}

export async function knn(
  vector: Float32Array,
  k: number,
  skip = 0,
  excludeTag?: string,
  excludeIds?: string[],
  includeIds?: string[],
): Promise<{ fileId: string; score: number }[]> {
  // near-duplicates hidden by the duplicate finder never surface as suggestions
  const hidden = await hiddenDuplicateIds();
  const exclude = hidden.length ? [...(excludeIds ?? []), ...hidden] : excludeIds;
  return post("/knn", {
    vector: Array.from(vector),
    k,
    skip,
    ...(excludeTag ? { excludeTag } : {}),
    ...(exclude?.length ? { excludeIds: exclude } : {}),
    ...(includeIds !== undefined ? { includeIds } : {}),
  });
}

/** Hashes hidden as duplicates (FileMeta.duplicateOf). Uses the partial duplicateOf index. */
async function hiddenDuplicateIds(): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<{ hash: string }[]>(
    `SELECT f.hash FROM FileMeta m JOIN File f ON f.id = m.fileId WHERE m.duplicateOf IS NOT NULL`,
  );
  return rows.map((r) => r.hash);
}

export async function embedImageFile(imagePath: string, timeoutMs = 120_000): Promise<Float32Array | null> {
  const { vectors } = await embedImages([imagePath], timeoutMs);
  return vectors[0] ?? null;
}

export async function existingFileVector(fileHash: string, modelId = currentModelId()): Promise<Float32Array | null> {
  const rows = await db.$queryRawUnsafe<{ vector: Uint8Array; fmt: number }[]>(
    `SELECT fe.vector, fe.fmt
     FROM File f
     JOIN FileEmbedding fe ON fe.fileId = f.id
     WHERE f.hash = ? AND fe.model = ?
     LIMIT 1`,
    fileHash,
    modelId,
  );
  return rows[0] ? decodeEmbeddingVector(rows[0].vector, Number(rows[0].fmt)) : null;
}

export async function fileVector(fileHash: string): Promise<Float32Array | null> {
  const modelId = currentModelId();
  const existing = await existingFileVector(fileHash, modelId);
  if (existing) return existing;
  // on-demand single embed for unembedded files (§13.6: allowed in request path)
  if (!(await isReady()) || !hasThumb(fileHash)) return null;
  const intId = await resolveFileId(fileHash);
  if (intId === null) return null;
  const v = await embedImageFile(thumbPath(fileHash));
  if (!v) return null;
  const vec16 = encodeFloat16(v);
  await db.fileEmbedding.upsert({
    where: { fileId: intId },
    create: { fileId: intId, vector: vec16, fmt: 1, model: modelId },
    update: { vector: vec16, fmt: 1, model: modelId },
  });
  return v;
}

export async function similar(fileId: string): Promise<{ fileId: string; score: number }[]> {
  const v = await fileVector(fileId);
  if (!v) return [];
  const r = await knn(v, 201);
  return r.filter((x) => x.fileId !== fileId).slice(0, 200);
}

/**
 * Images like a set of files (a moodboard): kNN on the normalised mean of their
 * embeddings, excluding the files themselves. Files without a current-model
 * embedding are skipped (no on-demand embedding — this runs on every board edit).
 * The caller filters its own hidden list, so hiding one doesn't refetch.
 */
async function loadEmbeddingsForFiles(fileHashes: string[], model: string): Promise<Float32Array[]> {
  const idMap = await resolveFileIds(fileHashes);
  const intIds = fileHashes.map((h) => idMap.get(h)).filter((id): id is number => id !== undefined);
  const vectors: Float32Array[] = [];
  for (let i = 0; i < intIds.length; i += QUERY_CHUNK) {
    const chunk = intIds.slice(i, i + QUERY_CHUNK);
    const part = await db.$queryRawUnsafe<{ vector: Uint8Array; fmt: number }[]>(
      `SELECT vector, fmt FROM FileEmbedding WHERE model = ? AND fileId IN (${chunk.map(() => "?").join(",")})`,
      model,
      ...chunk,
    );
    for (const r of part) vectors.push(decodeEmbeddingVector(r.vector, Number(r.fmt)));
  }
  return vectors;
}

export async function suggestForFiles(fileIds: string[], k = 100): Promise<{ fileId: string; score: number }[]> {
  if (fileIds.length === 0 || !(await isReady())) return [];
  const vectors = await loadEmbeddingsForFiles(fileIds, currentModelId());
  if (vectors.length === 0) return [];
  const dim = vectors[0]!.length;
  if (dim <= 0) return [];
  const mean = new Float32Array(dim);
  for (const v of vectors) {
    if (v.length !== dim) continue;
    for (let i = 0; i < dim; i++) mean[i]! += v[i]!;
  }
  const norm = Math.hypot(...mean);
  if (norm < 1e-9) return [];
  for (let i = 0; i < dim; i++) mean[i]! /= norm;
  return knn(mean, k, 0, undefined, fileIds);
}

// ---------------------------------------------------------------- suggestion exclusions

export async function getExclusions(tagName: string): Promise<Set<string>> {
  const rows = await db.$queryRawUnsafe<{ hash: string }[]>(
    `SELECT f.hash FROM SuggestionDenial sd JOIN File f ON f.id = sd.fileId WHERE sd.tagName = ?`,
    tagName,
  );
  return new Set(rows.map((r) => r.hash));
}

export async function excludeSuggestion(tagName: string, fileId: string) {
  const res = await excludeSuggestions(tagName, [fileId]);
  return { alreadyExcluded: res.newlyExcluded.length === 0 };
}

export async function excludeSuggestions(tagName: string, fileIds: string[]) {
  const unique = [...new Set(fileIds)];
  if (unique.length === 0) return { newlyExcluded: [] as string[] };
  const idMap = await resolveFileIds(unique);
  const intToHash = new Map<number, string>();
  const intIds: number[] = [];
  for (const h of unique) {
    const id = idMap.get(h);
    if (id !== undefined) {
      intIds.push(id);
      intToHash.set(id, h);
    }
  }
  if (intIds.length === 0) return { newlyExcluded: [] as string[] };
  return db.$transaction(async (tx) => {
    const existing = new Set<number>();
    for (let i = 0; i < intIds.length; i += QUERY_CHUNK) {
      const chunk = intIds.slice(i, i + QUERY_CHUNK);
      const rows = await tx.$queryRawUnsafe<{ fileId: number | bigint }[]>(
        `SELECT fileId FROM SuggestionDenial WHERE tagName = ? AND fileId IN (${chunk.map(() => "?").join(",")})`,
        tagName,
        ...chunk,
      );
      for (const r of rows) existing.add(Number(r.fileId));
    }
    const newlyExcludedInts = intIds.filter((id) => !existing.has(id));
    for (let i = 0; i < newlyExcludedInts.length; i += QUERY_CHUNK) {
      const chunk = newlyExcludedInts.slice(i, i + QUERY_CHUNK);
      await tx.$executeRawUnsafe(
        `INSERT OR IGNORE INTO SuggestionDenial (tagName, fileId) VALUES ${chunk.map(() => "(?, ?)").join(",")}`,
        ...chunk.flatMap((id) => [tagName, id]),
      );
    }
    return { newlyExcluded: newlyExcludedInts.map((id) => intToHash.get(id)!) };
  });
}

export async function restoreSuggestion(tagName: string, fileHash: string) {
  const fileId = await resolveFileId(fileHash);
  if (fileId === null) return;
  await db.suggestionDenial.deleteMany({ where: { tagName, fileId } });
}

export async function restoreSuggestions(tagName: string, fileIds: string[]) {
  const unique = [...new Set(fileIds)];
  const idMap = await resolveFileIds(unique);
  const intIds = unique.map((h) => idMap.get(h)).filter((id): id is number => id !== undefined);
  for (let i = 0; i < intIds.length; i += QUERY_CHUNK) {
    const chunk = intIds.slice(i, i + QUERY_CHUNK);
    await db.suggestionDenial.deleteMany({ where: { tagName, fileId: { in: chunk } } });
  }
}

// ---------------------------------------------------------------- tag vectors

/** Delete cached vectors and classifiers for `tagNames` inside an existing
 *  transaction (used by setTags/undoTags to avoid extra autocommit transactions).
 *  Caller must invoke `finishTagVectorInvalidation()` once the transaction commits. */
export async function invalidateTagVectorsInTx(
  tx: { $executeRawUnsafe: typeof db.$executeRawUnsafe },
  tagNames: string[],
) {
  if (tagNames.length === 0) return;
  for (let i = 0; i < tagNames.length; i += QUERY_CHUNK) {
    const chunk = tagNames.slice(i, i + QUERY_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    await tx.$executeRawUnsafe(
      `DELETE FROM TagVector WHERE tagId IN (SELECT id FROM Tag WHERE name IN (${placeholders}))`,
      ...chunk,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM TagClassifier WHERE tagId IN (SELECT id FROM Tag WHERE name IN (${placeholders}))`,
      ...chunk,
    );
  }
}

function evictMatrixTagNames(tagNames: readonly string[]) {
  const mc = runtime.matrixCache;
  if (!mc || tagNames.length === 0) return;
  const drop = new Set(tagNames);
  let removed = false;
  for (const [id, entry] of mc.byTagId) {
    if (drop.has(entry.name)) {
      mc.byTagId.delete(id);
      removed = true;
    }
  }
  if (removed) mc.rows = null;
}

function patchMatrixCentroid(tagId: number, tagName: string, paramsKey: string, v: Float32Array) {
  const mc = runtime.matrixCache;
  if (!mc?.key.includes(`|${paramsKey}|`)) return;
  const existing = mc.byTagId.get(tagId);
  if (existing) {
    existing.centroid = v;
  } else {
    mc.byTagId.set(tagId, { name: tagName, centroid: v });
  }
  mc.rows = null;
}

/** Bump in-memory generation, evict only the changed tags from the cached matrix
 *  (keeping untouched vectors hot in RAM), and schedule debounced background warming. */
export function finishTagVectorInvalidation(tagNames?: string[]) {
  runtime.tagGeneration++;
  runtime.tagWarmCleanKey = null;
  if (tagNames) evictMatrixTagNames(tagNames);
  else runtime.matrixCache = null;
  scheduleTagVectors();
}

/** Invalidate cached vectors and classifiers for the given tag names. Called
 *  standalone or from tests — only the touched tag + its ancestors need
 *  recompute, not the whole matrix. Unknown names (no Tag row) are skipped. */
export async function invalidateTagVectors(tagNames: string[]) {
  if (tagNames.length === 0) return;
  runtime.tagGeneration++;
  runtime.tagWarmCleanKey = null;
  evictMatrixTagNames(tagNames);
  await db.$transaction(async (tx) => {
    await invalidateTagVectorsInTx(tx, tagNames);
  });
  scheduleTagVectors();
}

/** Wipe every tag vector and classifier — for rare bulk admin ops (rename/merge/
 *  delete) where computing the precise affected set is more code than it's
 *  worth. Rebuild in the background; readers can use a partial matrix. */
export async function invalidateAllTagVectors() {
  runtime.tagGeneration++;
  runtime.tagWarmCleanKey = null;
  runtime.matrixCache = null;
  await db.tagVector.deleteMany({});
  await db.tagClassifier.deleteMany({});
  void enqueueTagVectors();
}

function normalize(v: Float32Array): Float32Array {
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return v.map((x) => x / norm);
}

function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

const toVec = (b: Uint8Array) => new Float32Array(b.buffer, b.byteOffset, b.length / 4);
/** Owned aligned Float32Array copy so cached rows never pin Buffer pool slabs or hit alignment faults. */
function toVecCopy(b: Uint8Array): Float32Array {
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  return new Float32Array(copy.buffer);
}

function prettify(tag: string): string {
  return tag.split("/").join(" ");
}

/** All path prefixes of a tag name, including itself. */
function ancestors(name: string): string[] {
  const parts = name.split("/");
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** Parent tag of a hierarchical name, or null for a top-level tag. */
export function parentOf(name: string): string | null {
  const i = name.lastIndexOf("/");
  return i <= 0 ? null : name.slice(0, i);
}

const TAG_VECTOR_TEXT_WEIGHT = 0.25;

/** Fixed knobs for cold-start fallback TagVector rows (`key` goes in TagVector.model). */
type VectorParams = { key: string; wText: number };
function vectorParams(modelId = currentModelId()): VectorParams {
  return { key: `${modelId}|norm:w=${TAG_VECTOR_TEXT_WEIGHT}`, wText: TAG_VECTOR_TEXT_WEIGHT };
}

const TAG_VECTOR_SAMPLE_LIMIT = 2000;
const TAG_VECTOR_FETCH_CHUNK = 200;

/** §13.4: v = normalize(w_text·textEmb(tag) + (1 − w_text)·unit(centroid(images))).
 *  The centroid is normalized first: a raw mean of unit vectors is shorter the
 *  more varied the tag, which silently shifted weight toward the name. (A text
 *  weight that fades with image count was tried and lost on franchise/character
 *  tags, where SigLIP knows the name.) Cold start (no images) = textEmb. */
async function computeTagVector(
  tagName: string,
  textEmb: Float32Array,
  modelId = currentModelId(),
  params = vectorParams(modelId),
  stale?: () => boolean,
): Promise<{ v: Float32Array; fileCount: number } | null> {
  // Fetch candidate fileIds via FileTag's covering index first (never scanning/sorting
  // the 650MB FileEmbedding table with ORDER BY RANDOM()), then pull embedding blobs in
  // small 200-ID chunks yielding between chunks so SQLite's single connection stays free
  // for interactive tag edits and searches.
  const idRows = await db.$queryRawUnsafe<{ fileId: number | bigint }[]>(
    `SELECT DISTINCT ft.fileId AS fileId
     FROM FileTag ft
     JOIN Tag t ON t.id = ft.tagId
     WHERE (t.name = ? OR t.name LIKE ? ESCAPE '\\')
       AND NOT EXISTS (SELECT 1 FROM FileMeta m WHERE m.fileId = ft.fileId AND m.duplicateOf IS NOT NULL)`,
    tagName,
    `${tagName.replace(/[%_\\]/g, (c) => "\\" + c)}/%`,
  );
  if (stale?.()) return null;
  const candidateIds = idRows.map((r) => Number(r.fileId));
  if (candidateIds.length === 0) return { v: textEmb, fileCount: 0 };

  // Fisher-Yates shuffle in RAM so sampling is unbiased without SQLite temp-B-tree sorting.
  for (let i = candidateIds.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = candidateIds[i]!;
    candidateIds[i] = candidateIds[j]!;
    candidateIds[j] = tmp;
  }

  const dim = textEmb.length;
  const sum = new Float32Array(dim);
  let matched = 0;
  for (let offset = 0; offset < candidateIds.length && matched < TAG_VECTOR_SAMPLE_LIMIT; offset += TAG_VECTOR_FETCH_CHUNK) {
    if (stale?.()) return null;
    const need = TAG_VECTOR_SAMPLE_LIMIT - matched;
    const chunk = candidateIds.slice(offset, offset + Math.min(TAG_VECTOR_FETCH_CHUNK, need));
    const rows = await db.$queryRawUnsafe<{ vector: Uint8Array; fmt: number }[]>(
      `SELECT vector, fmt FROM FileEmbedding WHERE model = ? AND fileId IN (${chunk.map(() => "?").join(",")})`,
      modelId,
      ...chunk,
    );
    for (const s of rows) {
      const sv = decodeEmbeddingVector(s.vector, Number(s.fmt));
      if (sv.length !== dim) continue;
      for (let i = 0; i < dim; i++) sum[i]! += sv[i]!;
      matched++;
    }
    if (offset + chunk.length < candidateIds.length && matched < TAG_VECTOR_SAMPLE_LIMIT) {
      // Yield the event loop so queued interactive requests can acquire the single Prisma connection.
      await new Promise<void>((r) => setImmediate(r));
    }
  }
  if (stale?.()) return null;
  if (matched === 0) return { v: textEmb, fileCount: 0 };
  const centroid = normalize(sum);
  const wText = params.wText;
  const combined = new Float32Array(dim);
  for (let i = 0; i < dim; i++) combined[i] = wText * textEmb[i]! + (1 - wText) * centroid[i]!;
  return { v: normalize(combined), fileCount: matched };
}

async function writeTagVector(tagId: number, params: VectorParams, v: Float32Array, fileCount: number, tagName?: string) {
  const vector = vecToBytes(v);
  await db.tagVector.upsert({
    where: { tagId },
    create: { tagId, vector, fileCount, linksVersion: 0, model: params.key },
    update: { vector, fileCount, model: params.key },
  });
  if (tagName) patchMatrixCentroid(tagId, tagName, params.key, v);
  else runtime.matrixCache = null;
}

/** Cached centroid tag vector keyed by tagId; invalidated by deletion
 *  (invalidateTagVectors) or a model/knob change. Recomputes lazily. */
export async function tagVector(tagId: number): Promise<Float32Array | null> {
  const tag = await db.tag.findUnique({ where: { id: tagId }, select: { name: true } });
  if (!tag) return null;
  const modelId = currentModelId();
  const params = vectorParams(modelId);
  const cached = await db.tagVector.findUnique({ where: { tagId } });
  if (cached?.model === params.key) return toVec(cached.vector);
  if (!(await isReady())) return null;
  const [textEmb] = await embedText([prettify(tag.name)]);
  if (!textEmb) return null;
  const computed = await computeTagVector(tag.name, textEmb, modelId, params);
  if (!computed) return null;
  const { v, fileCount } = computed;
  await writeTagVector(tagId, params, v, fileCount, tag.name);
  return v;
}

/** Uncached tag vector by name — for prefix tree nodes with no Tag row (§13.7). */
async function computeTagVectorByName(tagName: string): Promise<Float32Array | null> {
  if (!(await isReady())) return null;
  const [textEmb] = await embedText([prettify(tagName)]);
  if (!textEmb) return null;
  const computed = await computeTagVector(tagName, textEmb);
  return computed ? computed.v : null;
}

// ---------------------------------------------------------------- shared suggestion engine

export function suggestionMode(): TagModelMode {
  return config.get().ml.tagModel;
}

async function fetchSharedStatus(refresh = true): Promise<NonNullable<MlStatus["tags"]>["shared"]> {
  try {
    const suffix = refresh ? "" : "?refresh=0";
    return await getJson<NonNullable<NonNullable<MlStatus["tags"]>["shared"]>>(`/shared/status${suffix}`, 3_000);
  } catch {
    return undefined;
  }
}

async function warmSharedModel(debounceSeconds = 0): Promise<void> {
  try {
    const exclusivityTraining = config.get().ml.exclusivityTraining;
    await post("/shared/warm", {
      ...(debounceSeconds > 0 ? { debounceSeconds } : {}),
      exclusivityTraining,
    });
  } catch {
    // non-fatal: stub sidecars or booting sidecar can warm on next request
  }
}

/** Called when ml.model or ml.pretrained changes in Settings: invalidate caches,
 *  remove model-bound artifacts, and restart the sidecar immediately with the new model. */
export async function onModelConfigChange(): Promise<void> {
  runtime.tagGeneration++;
  runtime.tagWarmCleanKey = null;
  runtime.matrixCache = null;
  runtime.healthCache = null;
  fs.rmSync(paths.mlSharedModel, { force: true });
  fs.rmSync(paths.mlKnnGraph, { force: true });
  if (!config.get().ml.enabled || runtime.stopping) return;
  const h = await health();
  if (h?.model && h.model === currentModelId()) return;
  if (runtime.child || h?.model) {
    log(`model changed (${h?.model ?? "unknown"} → ${currentModelId()}); restarting sidecar…`);
    const child = runtime.child;
    runtime.child = null;
    runtime.port = null;
    child?.kill();
    void start();
  }
}

/** Cached centroid tag vector by name (used for fallback & prefix nodes with no Tag row). */
export async function tagVectorByName(tagName: string): Promise<Float32Array | null> {
  const tag = await db.tag.findUnique({ where: { name: tagName }, select: { id: true, name: true } });
  if (!tag) return computeTagVectorByName(tagName);
  return tagVector(tag.id);
}

// ---------------------------------------------------------------- background warming

/** One batch; invalidation prevents an old centroid from repopulating the cache. */
async function refreshTagVectors(tags: { id: number; name: string }[], modelId: string, params: VectorParams, stale: () => boolean) {
  const textEmbs = await embedText(tags.map((t) => prettify(t.name)));
  for (let i = 0; i < tags.length; i++) {
    if (stale() || !canWarm()) return false;
    const textEmb = textEmbs[i]!;
    if (!textEmb) continue;
    const computed = await computeTagVector(tags[i]!.name, textEmb, modelId, params, () => stale() || !canWarm());
    if (!computed || stale()) return false;
    const { v, fileCount } = computed;
    await writeTagVector(tags[i]!.id, params, v, fileCount, tags[i]!.name);
    if (stale()) {
      await db.tagVector.deleteMany({ where: { tagId: tags[i]!.id } });
      evictMatrixTagNames([tags[i]!.name]);
      return false;
    }
  }
  return true;
}

function canWarm() {
  return config.get().ml.enabled && !embedJob.running && !thumbStatus().running;
}

const TAG_WARM_DEBOUNCE_MS = 8000;
const SHARED_MTL_EDIT_DEBOUNCE_SECONDS = 20;

/** Debounced background warmup for per-file tag edits so rapid clicks don't
 *  fight SQLite's single connection or trigger premature Shared MTL retraining. */
function scheduleTagVectors() {
  if (!canWarm()) return;
  if (runtime.tagRefreshTimer) clearTimeout(runtime.tagRefreshTimer);
  const timer = setTimeout(() => {
    if (runtime.tagRefreshTimer === timer) runtime.tagRefreshTimer = null;
    void enqueueTagVectors({ debounceSharedSeconds: SHARED_MTL_EDIT_DEBOUNCE_SECONDS });
  }, TAG_WARM_DEBOUNCE_MS);
  timer.unref?.();
  runtime.tagRefreshTimer = timer;
}

/** Process-wide, best-effort warming: fallback TagVectors first, then trigger
 *  sidecar Shared MTL background training. Never await from a suggestion request. */
export function enqueueTagVectors(opts?: { debounceSharedSeconds?: number }): Promise<void> {
  const debounceSharedSeconds = opts?.debounceSharedSeconds ?? 0;
  if (runtime.tagRefreshTimer) {
    clearTimeout(runtime.tagRefreshTimer);
    runtime.tagRefreshTimer = null;
  }
  if (runtime.tagRefresh) {
    runtime.tagRefreshRequested = true;
    return runtime.tagRefresh;
  }
  if (!canWarm()) return Promise.resolve();
  runtime.tagRefreshRequested = false;
  const pending = (async () => {
    let vectorCursor = 0;
    while (canWarm()) {
      if (!(await isReady())) return;
      const modelId = currentModelId();
      const params = vectorParams(modelId);
      const generation = runtime.tagGeneration;
      const stale = () => generation !== runtime.tagGeneration || params.key !== vectorParams().key;
      const restart = () => { vectorCursor = 0; };

      const tags = await db.tag.findMany({
        where: { id: { gt: vectorCursor }, OR: [{ vector: { is: null } }, { vector: { is: { model: { not: params.key } } } }] },
        orderBy: { id: "asc" }, select: { id: true, name: true }, take: 500,
      });
      if (stale()) {
        if (runtime.tagRefreshTimer) return;
        restart();
        continue;
      }
      if (tags.length) {
        if (await refreshTagVectors(tags, modelId, params, stale)) vectorCursor = tags[tags.length - 1]!.id;
        else if (runtime.tagRefreshTimer) return;
        else restart();
        continue;
      }

      await warmSharedModel(debounceSharedSeconds);
      runtime.tagWarmCleanKey = `${generation}|${modelId}|${params.key}|${suggestionMode()}`;
      return;
    }
  })().catch((error) => {
    console.error("[ml] tag-vector warmup failed:", error);
  }).finally(() => {
    runtime.tagRefresh = null;
    if (runtime.tagRefreshRequested) {
      if (runtime.tagRefreshTimer) {
        runtime.tagRefreshRequested = false;
        return;
      }
      return enqueueTagVectors({ debounceSharedSeconds });
    }
  });
  runtime.tagRefresh = pending;
  return pending;
}

/** Return the suggestion-blacklist entry blocking `tagName` (following tag aliases),
 *  or null if suggestions are allowed for this tag. */
export function matchBlacklistedSuggestionTag(tagName: string): SuggestionBlacklistEntry | null {
  const rules = getRules();
  const blacklist = resolveSuggestionBlacklist(config.get().ml.suggestionBlacklist, rules);
  if (blacklist.length === 0) return null;
  return matchSuggestionBlacklist(resolveAlias(rules, tagName), blacklist);
}

/** Query the sidecar suggestion engine ('local' or 'graph' mode).
 *  Hidden duplicates, hierarchical scope masks (withinParent / siblings /
 *  excludeParent / excludeRoot), and mutual-exclusivity tag exclusions are
 *  resolved directly from the sidecar's in-RAM MembershipSnapshot to avoid
 *  full-table SQLite scans and large JSON payloads. */
export async function suggestImagesViaEngine(
  tagName: string,
  opts: {
    k?: number;
    skip?: number;
    scope?: SuggestionScope;
    excludeTag?: string;
    excludeIds?: string[];
    includeIds?: string[];
    ignoreExclusivity?: boolean;
  } = {},
): Promise<{ fileId: string; score: number }[]> {
  if (matchBlacklistedSuggestionTag(tagName)) return [];
  const mode = suggestionMode();
  const excluded = await getExclusions(tagName);
  const denyIds = [...excluded];
  const mergedExclude = [...(opts.excludeIds ?? []), ...denyIds];
  const exclusiveTags = opts.ignoreExclusivity
    ? []
    : conflictingExclusiveTags(getRules(), tagName, { includeImplications: true });
  return post("/suggest/images", {
    tag: tagName,
    mode,
    k: opts.k ?? 60,
    skip: opts.skip ?? 0,
    exclusivityTraining: config.get().ml.exclusivityTraining,
    ...(opts.scope ? { scope: opts.scope } : {}),
    ...(opts.excludeTag ? { excludeTag: opts.excludeTag } : {}),
    ...(exclusiveTags.length ? { excludeTags: exclusiveTags } : {}),
    ...(mergedExclude.length ? { excludeIds: mergedExclude } : {}),
    ...(denyIds.length ? { denyIds } : {}),
    ...(opts.includeIds ? { includeIds: opts.includeIds } : {}),
  });
}

/** Suggested images for a tag, excluding files already tagged or denied via ✕. */
export async function suggestImagesForTag(tagName: string, opts: { ignoreExclusivity?: boolean } = {}) {
  if (!(await isReady())) return [];
  return suggestImagesViaEngine(tagName, { k: 60, scope: "global", excludeTag: tagName, ...opts });
}

/** Suggested images for a tag, limited to files carrying the bare parent tag
 *  but no descendant of the parent (not yet sub-categorized under T or any sibling). */
export async function suggestImagesWithinParent(tagName: string, opts: { ignoreExclusivity?: boolean } = {}) {
  const parent = parentOf(tagName);
  if (!parent) return [];
  if (!(await isReady())) return [];
  return suggestImagesViaEngine(tagName, { k: 60, scope: "withinParent", ...opts });
}

/** Suggested images for a tag, excluding files tagged with the root ancestor
 *  or any descendant — images completely outside the root category. */
export async function suggestImagesOutsideRoot(tagName: string, opts: { ignoreExclusivity?: boolean } = {}) {
  const root = tagName.split("/")[0]!;
  if (root === tagName) return [];
  if (!(await isReady())) return [];
  return suggestImagesViaEngine(tagName, { k: 60, scope: "excludeRoot", excludeTag: root, ...opts });
}

/** Suggested images for a tag, excluding files tagged with the parent tag
 *  or any descendant of the parent. */
export async function suggestImagesOutsideParent(tagName: string, opts: { ignoreExclusivity?: boolean } = {}) {
  const parent = parentOf(tagName);
  if (!parent) return [];
  if (!(await isReady())) return [];
  return suggestImagesViaEngine(tagName, { k: 60, scope: "excludeParent", excludeTag: parent, ...opts });
}

/** Suggested images for a tag, limited to files carrying any sibling tag
 *  (a direct descendant of the parent tag, including its subtags), excluding
 *  files already carrying `tagName` or its descendants. */
export async function suggestImagesInSiblings(tagName: string, opts: { ignoreExclusivity?: boolean } = {}) {
  const parent = parentOf(tagName);
  if (!parent) return [];
  if (!(await isReady())) return [];
  return suggestImagesViaEngine(tagName, { k: 60, scope: "siblings", excludeTag: tagName, ...opts });
}

/** Dispatch image suggestions for a tag by scope. */
export async function suggestImagesByScope(
  tagName: string,
  scope: SuggestionScope,
  opts: { ignoreExclusivity?: boolean } = {},
) {
  switch (scope) {
    case "global":
      return suggestImagesForTag(tagName, opts);
    case "withinParent":
      return suggestImagesWithinParent(tagName, opts);
    case "siblings":
      return suggestImagesInSiblings(tagName, opts);
    case "excludeParent":
      return suggestImagesOutsideParent(tagName, opts);
    case "excludeRoot":
      return suggestImagesOutsideRoot(tagName, opts);
  }
}

/** Cold-start fallback matrix served immediately while the shared model warms. */
type MatrixRow = { name: string; vector: Float32Array };

function buildMatrixRows(byTagId: Map<number, CachedTagEntry>): MatrixRow[] {
  const out: MatrixRow[] = [];
  for (const entry of byTagId.values()) {
    if (entry.centroid) {
      out.push({ name: entry.name, vector: entry.centroid });
    }
  }
  return out;
}

async function tagMatrix(): Promise<MatrixRow[]> {
  const modelId = currentModelId();
  // Only suggest tags currently attached to at least one file (directly or via a
  // descendant) so orphaned Tag rows from removed typos / deleted files never surface.
  const active = new Set((await tree()).map((t) => t.name));
  if (active.size === 0) return [];
  const vpKey = vectorParams(modelId).key;
  const cacheKey = `${modelId}|${vpKey}|`;
  const warmKey = `${runtime.tagGeneration}|${modelId}|${vpKey}|${suggestionMode()}`;

  let mc = runtime.matrixCache;
  if (mc?.key !== cacheKey) {
    const byTagId = new Map<number, CachedTagEntry>();
    const vecRows = await db.$queryRawUnsafe<{ tagId: number; name: string; vector: Uint8Array }[]>(
      `SELECT tv.tagId AS tagId, t.name AS name, tv.vector AS vector
       FROM TagVector tv JOIN Tag t ON t.id = tv.tagId
       WHERE tv.model = ?`,
      vpKey,
    );
    for (const r of vecRows) {
      byTagId.set(Number(r.tagId), { name: r.name, centroid: toVecCopy(r.vector) });
    }
    mc = { key: cacheKey, byTagId, rows: buildMatrixRows(byTagId) };
    runtime.matrixCache = mc;
  }
  const rows = (mc.rows ??= buildMatrixRows(mc.byTagId));
  // Never cancel an active per-edit debounce timer (scheduleTagVectors), and skip
  // background warmup scans completely when every vector is already warm.
  if (!runtime.tagRefreshTimer && runtime.tagWarmCleanKey !== warmKey) {
    void enqueueTagVectors();
  }
  return rows.filter((r) => active.has(r.name));
}

/** Rank fallback TagVector rows by cosine similarity, minus excluded names. */
function scoreTags(v: Float32Array, matrix: MatrixRow[], excludeNames: Set<string>, limit = 5): { tag: string; score: number }[] {
  const scored: { tag: string; score: number }[] = [];
  for (const r of matrix) {
    if (excludeNames.has(r.name)) continue;
    scored.push({ tag: r.name, score: dot(v, r.vector) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

export type SuggestedTagGroup = {
  /** Top-level tag name, or null for standalone top-level tags with no children. */
  root: string | null;
  tags: { tag: string; score: number }[];
};

/** Score tags grouped into subsections by top-level tag (alphabetical, flat tags last). */
function scoreTagsByRoot(
  v: Float32Array,
  matrix: MatrixRow[],
  excludeNames: Set<string>,
  perGroup = 5,
): SuggestedTagGroup[] {
  const hierarchicalRoots = new Set<string>();
  for (const r of matrix) {
    const slash = r.name.indexOf("/");
    if (slash > 0) hierarchicalRoots.add(r.name.slice(0, slash));
  }

  const buckets = new Map<string | null, MatrixRow[]>();
  for (const r of matrix) {
    if (excludeNames.has(r.name)) continue;
    const slash = r.name.indexOf("/");
    const root = slash > 0
      ? r.name.slice(0, slash)
      : hierarchicalRoots.has(r.name)
        ? r.name
        : null;
    let bucket = buckets.get(root);
    if (!bucket) {
      bucket = [];
      buckets.set(root, bucket);
    }
    bucket.push(r);
  }

  const groups: SuggestedTagGroup[] = [];
  for (const [root, rows] of buckets) {
    const tags = scoreTags(v, rows, excludeNames, perGroup);
    if (tags.length > 0) groups.push({ root, tags });
  }
  groups.sort((a, b) => {
    if (a.root === null) return 1;
    if (b.root === null) return -1;
    return a.root.localeCompare(b.root);
  });
  return groups;
}

async function buildExcludedTagNames(existingTags: readonly string[]): Promise<Set<string>> {
  // exclude existing tags AND their ancestors — a specific tag implies its parents
  const excludeNames = new Set<string>();
  for (const name of existingTags) {
    for (const a of ancestors(name)) excludeNames.add(a);
  }
  const rules = getRules();
  const prefixes = new Set<string>();
  const forbidden = conflictingExclusiveTags(rules, existingTags, { includeImplications: true });
  if (forbidden.length > 0) {
    const triggers = exclusiveImplicationTriggers(rules, forbidden);
    for (const p of [...forbidden, ...triggers]) {
      excludeNames.add(p);
      prefixes.add(p);
    }
  }
  const blacklist = resolveSuggestionBlacklist(config.get().ml.suggestionBlacklist, rules);
  for (const entry of blacklist) {
    excludeNames.add(entry.tag);
    if (entry.includeChildren) prefixes.add(entry.tag);
  }
  if (prefixes.size > 0) {
    const prefixList = [...prefixes];
    const active = await tree();
    for (const node of active) {
      if (prefixList.some((p) => isUnder(node.name, p))) {
        excludeNames.add(node.name);
      }
    }
  }
  return excludeNames;
}

async function excludedTagsForFile(fileHash: string): Promise<Set<string>> {
  const existing = await db.$queryRawUnsafe<{ name: string }[]>(
    `SELECT t.name AS name
     FROM File f
     JOIN FileTag ft ON ft.fileId = f.id
     JOIN Tag t ON t.id = ft.tagId
     WHERE f.hash = ?`,
    fileHash,
  );
  return buildExcludedTagNames(existing.map((e) => e.name));
}

async function trySuggestTagsShared(
  input: Float32Array | Float32Array[],
  excludeNames: Set<string>,
  limit: number,
): Promise<{ tag: string; score: number }[] | null> {
  if (!(await isReady())) return null;
  try {
    const vecPayload = Array.isArray(input)
      ? (input.length === 1 ? { vector: Array.from(input[0]!) } : { vectors: input.map((v) => Array.from(v)) })
      : { vector: Array.from(input) };
    const r = await post<{ ready: boolean; tags?: { tag: string; score: number }[] }>("/suggest/tags", {
      ...vecPayload,
      excludeNames: [...excludeNames],
      limit,
      exclusivityTraining: config.get().ml.exclusivityTraining,
    });
    if (!r.ready || !r.tags) return null;
    const blacklist = resolveSuggestionBlacklist(config.get().ml.suggestionBlacklist, getRules());
    if (blacklist.length === 0) return r.tags;
    return r.tags.filter((item) => !isTagSuggestionBlacklisted(item.tag, blacklist));
  } catch {
    return null;
  }
}

async function trySuggestTagGroupsShared(
  input: Float32Array | Float32Array[],
  excludeNames: Set<string>,
  perGroup: number,
): Promise<SuggestedTagGroup[] | null> {
  if (!(await isReady())) return null;
  try {
    const vecPayload = Array.isArray(input)
      ? (input.length === 1 ? { vector: Array.from(input[0]!) } : { vectors: input.map((v) => Array.from(v)) })
      : { vector: Array.from(input) };
    const r = await post<{ ready: boolean; groups?: SuggestedTagGroup[] }>("/suggest/tags", {
      ...vecPayload,
      excludeNames: [...excludeNames],
      perGroup,
      exclusivityTraining: config.get().ml.exclusivityTraining,
    });
    if (!r.ready || !r.groups) return null;
    const blacklist = resolveSuggestionBlacklist(config.get().ml.suggestionBlacklist, getRules());
    if (blacklist.length === 0) return r.groups;
    return r.groups
      .map((group) => ({
        root: group.root,
        tags: group.tags.filter((item) => !isTagSuggestionBlacklisted(item.tag, blacklist)),
      }))
      .filter((group) => group.tags.length > 0);
  } catch {
    return null;
  }
}

/** Suggested tags for a file: Shared MTL when active & ready, else file vector vs TagVector matrix, top 5. */
export async function suggestTagsForFile(fileId: string): Promise<{ tag: string; score: number }[]> {
  if (!config.get().ml.enabled) return [];
  const v = await fileVector(fileId);
  if (!v) return [];
  const excludeNames = await excludedTagsForFile(fileId);
  const shared = await trySuggestTagsShared(v, excludeNames, 5);
  if (shared) return shared;
  return scoreTags(v, await tagMatrix(), excludeNames);
}

/** Suggested tags for a file split into subsections by top-level tag. */
export async function suggestTagGroupsForFile(fileId: string, perGroup = 5): Promise<SuggestedTagGroup[]> {
  if (!config.get().ml.enabled) return [];
  const v = await fileVector(fileId);
  if (!v) return [];
  const excludeNames = await excludedTagsForFile(fileId);
  const shared = await trySuggestTagGroupsShared(v, excludeNames, perGroup);
  if (shared) return shared;
  return scoreTagsByRoot(v, await tagMatrix(), excludeNames, perGroup);
}

const MAX_CENTROID_EMBEDDINGS = 64;

function sampleIds(ids: string[], max: number): string[] {
  if (ids.length <= max) return ids;
  const out: string[] = [];
  const step = ids.length / max;
  for (let i = 0; i < max; i++) out.push(ids[Math.floor(i * step)]!);
  return out;
}

async function selectionEmbeddingsAndExclusions(
  fileIds: string[],
): Promise<{ vectors: Float32Array[]; centroid: Float32Array; excludeNames: Set<string> } | null> {
  if (!config.get().ml.enabled || fileIds.length === 0) return null;
  const unique = [...new Set(fileIds)];
  if (unique.length === 1) {
    const v = await fileVector(unique[0]!);
    if (!v) return null;
    return { vectors: [v], centroid: v, excludeNames: await excludedTagsForFile(unique[0]!) };
  }
  const embedIds = sampleIds(unique, MAX_CENTROID_EMBEDDINGS);
  const loaded = await loadEmbeddingsForFiles(embedIds, currentModelId());
  if (loaded.length === 0) return null;
  const dim = loaded[0]!.length;
  if (dim <= 0) return null;
  const vectors: Float32Array[] = [];
  const sum = new Float32Array(dim);
  for (const sv of loaded) {
    if (sv.length !== dim) continue;
    vectors.push(sv);
    for (let i = 0; i < dim; i++) sum[i]! += sv[i]!;
  }
  if (vectors.length === 0) return null;
  for (let i = 0; i < dim; i++) sum[i]! /= vectors.length;
  // forFiles = intersection of tags across the selection — those are no-ops to add
  const existing = await forFiles(unique);
  const excludeNames = await buildExcludedTagNames(existing);
  return { vectors, centroid: normalize(sum), excludeNames };
}

/** Suggested tags for a multi-selection: averages predicted tag probabilities
 *  across up to 64 sampled files through the shared model (falling back to the
 *  centroid against TagVector while warming). Excludes tags already on every file. */
export async function suggestTagsForFiles(fileIds: string[]): Promise<{ tag: string; score: number }[]> {
  const ctx = await selectionEmbeddingsAndExclusions(fileIds);
  if (!ctx) return [];
  const shared = await trySuggestTagsShared(ctx.vectors, ctx.excludeNames, 5);
  if (shared) return shared;
  return scoreTags(ctx.centroid, await tagMatrix(), ctx.excludeNames);
}

/** Suggested tags for a multi-selection split into subsections by top-level tag. */
export async function suggestTagGroupsForFiles(
  fileIds: string[],
  perGroup = 5,
): Promise<SuggestedTagGroup[]> {
  const ctx = await selectionEmbeddingsAndExclusions(fileIds);
  if (!ctx) return [];
  const shared = await trySuggestTagGroupsShared(ctx.vectors, ctx.excludeNames, perGroup);
  if (shared) return shared;
  return scoreTagsByRoot(ctx.centroid, await tagMatrix(), ctx.excludeNames, perGroup);
}

export async function reembedAll() {
  runtime.tagGeneration++;
  runtime.tagWarmCleanKey = null;
  runtime.matrixCache = null;
  fs.rmSync(paths.mlSharedModel, { force: true });
  fs.rmSync(paths.mlKnnGraph, { force: true });
  const { cancelJob } = await import("./clusters");
  cancelJob();
  await db.fileEmbedding.deleteMany({});
  await db.tagVector.deleteMany({});
  await db.tagClassifier.deleteMany({});
  await db.visualClusterMember.deleteMany({});
  await db.visualCluster.deleteMany({});
  await db.meta.deleteMany({
    where: { key: { in: ["visualClusters:meta", "visualClusters:customLabels", "visualClusters:propagatedLabels"] } },
  });
  // Run in the background so the tRPC mutation doesn't block for the entire catalog.
  void enqueueEmbeddings();
}
