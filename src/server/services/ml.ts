import "server-only";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { db } from "refr/server/db";
import { forFiles, tree } from "./tags";
import * as config from "./config";
import { paths } from "./dataDir";
import { thumbPath, hasThumb, thumbStatus } from "./thumbs";
import { isSharedTagModel } from "refr/lib/ml-models";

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
  /** Tag-vector / classifier cache coverage, for the settings panel. */
  tags?: {
    total: number;
    vectors: number;
    /** present when ml.tagModel is "auto" */
    classifiers?: { trained: number; tooSmall: number };
    /** present when ml.tagModel is "local" or "graph" */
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
  healthInfo: { device?: string; model?: string };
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
  classifier?: { weights: Float32Array; bias: number };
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
  const [total, vectors] = await Promise.all([
    db.tag.count(),
    db.tagVector.count({ where: { model: vectorParams(modelId).key } }),
  ]);
  let classifiers: { trained: number; tooSmall: number } | undefined;
  if (classifierEnabled()) {
    const where = { variant: classifierVariant(), model: modelId };
    const [trained, tooSmall] = await Promise.all([
      db.tagClassifier.count({ where: { ...where, weights: { not: null } } }),
      db.tagClassifier.count({ where: { ...where, weights: null } }),
    ]);
    classifiers = { trained, tooSmall };
  }
  let shared: NonNullable<MlStatus["tags"]>["shared"];
  if (sharedTagModelMode() !== null) {
    shared = await fetchSharedStatus();
  }
  return {
    total,
    vectors,
    classifiers,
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
      runtime.healthInfo = { device: h.device, model: h.model };
      return true;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

async function health(): Promise<{ status: string; device?: string; model?: string } | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${config.get().ml.port}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    return (await res.json()) as { status: string; device?: string; model?: string };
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
  if (ready && h?.device) runtime.healthInfo = { device: h.device, model: h.model };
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
        runtime.healthInfo = { device: h.device, model: h.model };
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
  batchEnd: string;
  withThumbs: { fileId: string }[];
};

async function fetchNextEmbedBatch(
  modelId: string,
  startCursor: string,
  batchSize: number,
): Promise<EmbedBatch | null> {
  let cursor = startCursor;
  for (;;) {
    const batch = await db.$queryRawUnsafe<{ fileId: string }[]>(
      `SELECT f.id AS fileId FROM File f
       LEFT JOIN FileEmbedding fe ON fe.fileId = f.id AND fe.model = ?
       WHERE fe.fileId IS NULL AND f.id > ?
       ORDER BY f.id LIMIT ?`,
      modelId,
      cursor,
      batchSize,
    );
    if (batch.length === 0) return null;
    const batchEnd = batch[batch.length - 1]!.fileId;
    const checked = await Promise.all(
      batch.map(async (b) =>
        (await fsp.access(thumbPath(b.fileId)).then(() => true, () => false)) ? b : null,
      ),
    );
    const withThumbs = checked.filter((x): x is { fileId: string } => x !== null);
    if (withThumbs.length > 0) return { batchEnd, withThumbs };
    cursor = batchEnd;
  }
}

async function writeEmbeddingBatch(
  withThumbs: { fileId: string }[],
  vectors: Float32Array[],
  kept: number[],
  modelId: string,
): Promise<void> {
  if (kept.length === 0) return;
  await db.$transaction(
    kept.map((idx, i) => {
      const fileId = withThumbs[idx]!.fileId;
      const bytes = vecToBytes(vectors[i]!);
      return db.fileEmbedding.upsert({
        where: { fileId },
        create: { fileId, vector: bytes, model: modelId },
        update: { vector: bytes, model: modelId },
      });
    }),
  );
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
        const batchSize = runtime.healthInfo.device === "cuda" ? 64 : 16;
        // Keyset-page by f.id so thumbless files never stall the queue. Double-buffer:
        // commit batch N and prefetch batch N+1 while the sidecar encodes batch N+1/N.
        let current = await fetchNextEmbedBatch(modelId, "", batchSize);
        let pendingWrite: Promise<void> = Promise.resolve();
        let retries = 0;
        try {
          while (current) {
            if (!config.get().ml.enabled || !(await isReady()) || thumbStatus().running) return;
            const batch = current;
            const embedPromise = embedImages(batch.withThumbs.map((b) => thumbPath(b.fileId)));
            // Wait for the prior batch's DB write before issuing the next SQLite read
            // (Prisma uses connection_limit=1), overlapping both with sidecar inference.
            const prefetchPromise = pendingWrite.then(() =>
              fetchNextEmbedBatch(modelId, batch.batchEnd, batchSize),
            );
            try {
              const { vectors, kept } = await embedPromise;
              await pendingWrite;
              pendingWrite = writeEmbeddingBatch(batch.withThumbs, vectors, kept, modelId);
              current = await prefetchPromise;
              retries = 0;
            } catch (err) {
              // Drain prefetch errors quietly so nothing triggers an unhandled rejection.
              await prefetchPromise.catch(() => undefined);
              await pendingWrite.catch(() => undefined);
              pendingWrite = Promise.resolve();
              const msg = err instanceof Error ? err.message : String(err);
              if (retries < 1 && config.get().ml.enabled && !thumbStatus().running) {
                retries++;
                console.warn(`[ml] embedding batch failed (${msg}); retrying once…`);
                await new Promise((r) => setTimeout(r, 1000));
                continue;
              }
              console.error("[ml] embedding pass aborted:", msg);
              return; // sidecar/DB hiccup — next scan/boot retries
            }
          }
        } finally {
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

async function post<T>(endpoint: string, body: unknown): Promise<T> {
  try {
    const res = await fetch(`http://127.0.0.1:${config.get().ml.port}${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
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
): Promise<{ vectors: Float32Array[]; kept: number[] }> {
  const r = await post<{ vectors?: number[][]; vectorsB64?: string; dim?: number; kept: number[] }>(
    "/embed/image",
    { paths: imagePaths, encoding: "f32b64" },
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
  });
}

/** Ids hidden as duplicates (FileMeta.duplicateOf). Uses the duplicateOf index
 *  directly so net-zero swaps (unhide one + hide another) or cross-module
 *  writes can never serve stale exclusions. */
async function hiddenDuplicateIds(): Promise<string[]> {
  const rows = await db.fileMeta.findMany({ where: { duplicateOf: { not: null } }, select: { fileId: true } });
  return rows.map((r) => r.fileId);
}

export async function fileVector(fileId: string): Promise<Float32Array | null> {
  const modelId = currentModelId();
  const rows = await db.$queryRawUnsafe<{ vector: Uint8Array }[]>(
    `SELECT vector FROM FileEmbedding WHERE fileId = ? AND model = ? LIMIT 1`,
    fileId,
    modelId,
  );
  if (rows[0]) {
    return toVecCopy(rows[0].vector);
  }
  // on-demand single embed for unembedded files (§13.6: allowed in request path)
  if (!(await isReady()) || !hasThumb(fileId)) return null;
  const { vectors } = await embedImages([thumbPath(fileId)]);
  const v = vectors[0];
  if (!v) return null;
  await db.fileEmbedding.upsert({
    where: { fileId },
    create: { fileId, vector: vecToBytes(v), model: modelId },
    update: { vector: vecToBytes(v), model: modelId },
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
async function loadEmbeddingsForFiles(fileIds: string[], model: string): Promise<{ vector: Uint8Array }[]> {
  const rows: { vector: Uint8Array }[] = [];
  for (let i = 0; i < fileIds.length; i += QUERY_CHUNK) {
    const chunk = fileIds.slice(i, i + QUERY_CHUNK);
    const part = await db.$queryRawUnsafe<{ vector: Uint8Array }[]>(
      `SELECT vector FROM FileEmbedding WHERE model = ? AND fileId IN (${chunk.map(() => "?").join(",")})`,
      model,
      ...chunk,
    );
    rows.push(...part);
  }
  return rows;
}

export async function suggestForFiles(fileIds: string[], k = 100): Promise<{ fileId: string; score: number }[]> {
  if (fileIds.length === 0 || !(await isReady())) return [];
  const rows = await loadEmbeddingsForFiles(fileIds, currentModelId());
  if (rows.length === 0) return [];
  const dim = rows[0]!.vector.length / 4;
  if (dim <= 0) return [];
  const mean = new Float32Array(dim);
  for (const r of rows) {
    const v = toVec(r.vector);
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
  const rows = await db.suggestionDenial.findMany({ where: { tagName }, select: { fileId: true } });
  return new Set(rows.map((r) => r.fileId));
}

export async function excludeSuggestion(tagName: string, fileId: string) {
  const result = await db.$transaction(async (tx) => {
    const previous = await tx.suggestionDenial.findUnique({ where: { tagName_fileId: { tagName, fileId } } });
    await tx.suggestionDenial.upsert({
      where: { tagName_fileId: { tagName, fileId } },
      create: { tagName, fileId },
      update: {},
    });
    return { alreadyExcluded: !!previous };
  });
  if (!result.alreadyExcluded) await invalidateClassifier(tagName); // a new negative
  return result;
}

export async function restoreSuggestion(tagName: string, fileId: string) {
  const { count } = await db.suggestionDenial.deleteMany({ where: { tagName, fileId } });
  if (count > 0) await invalidateClassifier(tagName);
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

function patchMatrixClassifier(
  tagId: number,
  tagName: string,
  modelId: string,
  variant: string,
  c: Classifier,
) {
  const mc = runtime.matrixCache;
  if (!mc || !mc.key.startsWith(`${modelId}|`) || !mc.key.endsWith(`|${variant}`)) return;
  const existing = mc.byTagId.get(tagId);
  if (c) {
    if (existing) {
      existing.classifier = c;
    } else {
      mc.byTagId.set(tagId, { name: tagName, classifier: c });
    }
    mc.rows = null;
  } else if (existing?.classifier) {
    delete existing.classifier;
    mc.rows = null;
  }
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

/** A denial changes only that tag's classifier negatives (not its centroid). */
async function invalidateClassifier(tagName: string) {
  runtime.tagGeneration++;
  runtime.tagWarmCleanKey = null;
  const mc = runtime.matrixCache;
  if (mc) {
    for (const entry of mc.byTagId.values()) {
      if (entry.name === tagName && entry.classifier) {
        delete entry.classifier;
        mc.rows = null;
      }
    }
  }
  await db.tagClassifier.deleteMany({ where: { tag: { name: tagName } } });
  scheduleTagVectors();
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

/** The knobs a tag vector was built with. `key` goes in TagVector.model, so rows
 *  built under another text weight — or the original unnormalized mix, which
 *  stored the bare model id — read as stale and rebuild in the background. */
type VectorParams = { key: string; wText: number };
function vectorParams(modelId = currentModelId()): VectorParams {
  const wText = config.get().ml.tagSuggestionTextWeight;
  return { key: `${modelId}|norm:w=${wText}`, wText };
}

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
): Promise<{ v: Float32Array; fileCount: number }> {
  // Sample up to 2,000 small fileIds first so SQLite sorts 64-byte IDs instead
  // of 3KB float32 embedding blobs on broad/root tags.
  const samples = await db.$queryRawUnsafe<{ vector: Buffer }[]>(
    `SELECT fe.vector FROM FileEmbedding fe
     WHERE fe.fileId IN (
       SELECT fe2.fileId FROM FileEmbedding fe2
       WHERE fe2.model = ?
         AND NOT EXISTS (SELECT 1 FROM FileMeta m WHERE m.fileId = fe2.fileId AND m.duplicateOf IS NOT NULL)
         AND fe2.fileId IN (
           SELECT ft.fileId FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
           WHERE t.name = ? OR t.name LIKE ? ESCAPE '\\'
         )
       ORDER BY RANDOM() LIMIT 2000
     )`,
    modelId,
    tagName,
    `${tagName.replace(/[%_\\]/g, (c) => "\\" + c)}/%`,
  );

  const dim = textEmb.length;
  const sum = new Float32Array(dim);
  let matched = 0;
  for (const s of samples) {
    const sv = toVec(s.vector);
    if (sv.length !== dim) continue;
    for (let i = 0; i < dim; i++) sum[i]! += sv[i]!;
    matched++;
  }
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
  const { v, fileCount } = await computeTagVector(tag.name, textEmb, modelId, params);
  await writeTagVector(tagId, params, v, fileCount, tag.name);
  return v;
}

/** Uncached tag vector by name — for prefix tree nodes with no Tag row (§13.7). */
async function computeTagVectorByName(tagName: string): Promise<Float32Array | null> {
  if (!(await isReady())) return null;
  const [textEmb] = await embedText([prettify(tagName)]);
  if (!textEmb) return null;
  const { v } = await computeTagVector(tagName, textEmb);
  return v;
}

// ---------------------------------------------------------------- per-tag classifiers

/** ml.tagModel = "auto": a logistic regression per tag, trained in the sidecar on
 *  tagged files (positives) vs ✕ denials (dedicated weight budget) + files under
 *  sibling tags + other disjoint tagged files (avoiding untagged files, which
 *  may be unlabeled positives; falls back to untagged only in tiny libraries),
 *  anchored to priorScale·tagVector by an L2 pull of strength l2 — it learns
 *  corrections to the tag vector rather than starting from zero. Rows live in
 *  TagClassifier only — TagVector is untouched, so turning the setting off is
 *  instant. Bump `version` when changing the rules: old rows stay in the table
 *  but are ignored. */
const CLASSIFIER = {
  version: "anchored-v3",
  minPositives: 10, // fewer → no classifier, the tag keeps its centroid vector
  maxPositives: 2000,
  taggedNegatives: 3000, // files carrying other disjoint tags (excludes untagged backlog)
  minTaggedNegatives: 50, // below this (e.g. brand-new library), top up from untagged pool
  fallbackNegatives: 500,
  denyWeightPer: 0.025, // dedicated negative-loss budget per ✕ denial, capped at denyWeightCap
  denyWeightCap: 0.20,
  siblingNegatives: 1000, // files under other children of the tag's parent
  siblingShare: 0.45, // share of non-denial negative loss given to siblings vs other tagged
  l2: 1.5e-2,
  priorScale: 20,
} as const;

/** Classifiers depend on the tag vector they're anchored to, so its knobs are part of the key. */
function classifierVariant(): string {
  return `${CLASSIFIER.version}|w=${config.get().ml.tagSuggestionTextWeight}`;
}

/** null = trained, but too few positives (use the centroid). */
type Classifier = { weights: Float32Array; bias: number } | null;

function classifierEnabled() {
  return config.get().ml.tagModel === "auto";
}

export function sharedTagModelMode(): "local" | "graph" | null {
  const mode = config.get().ml.tagModel;
  return isSharedTagModel(mode) ? mode : null;
}

async function fetchSharedStatus(): Promise<NonNullable<MlStatus["tags"]>["shared"]> {
  try {
    return await getJson<NonNullable<NonNullable<MlStatus["tags"]>["shared"]>>("/shared/status", 3_000);
  } catch {
    return undefined;
  }
}

async function warmSharedModel(): Promise<void> {
  try {
    await post("/shared/warm", {});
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

async function trainClassifier(
  tag: { id: number; name: string },
  modelId: string,
  variant = classifierVariant(),
): Promise<{ c: Classifier; write: () => Promise<void> }> {
  const prior = await tagVector(tag.id);
  if (!prior) throw new SidecarError("Tag vector unavailable.");
  const {
    minPositives, maxPositives, taggedNegatives, minTaggedNegatives, fallbackNegatives,
    denyWeightPer, denyWeightCap, siblingNegatives, siblingShare, l2, priorScale,
  } = CLASSIFIER;
  const denyIds = [...(await getExclusions(tag.name))];
  const r = await post<{ weights: number[] | null; bias: number | null; positives: number; negatives: number }>(
    "/train",
    {
      tag: tag.name, denyIds, prior: Array.from(prior), minPositives, maxPositives,
      taggedNegatives, minTaggedNegatives, fallbackNegatives,
      denyWeightPer, denyWeightCap, siblingNegatives, siblingShare, l2, priorScale,
    },
  );
  const c = r.weights && r.bias !== null ? { weights: Float32Array.from(r.weights), bias: r.bias } : null;
  const key = { tagId: tag.id, variant, model: modelId };
  const data = { weights: c ? vecToBytes(c.weights) : null, bias: c?.bias ?? null, positives: r.positives, negatives: r.negatives };
  return {
    c,
    write: async () => {
      await db.tagClassifier.upsert({ where: { tagId_variant_model: key }, create: { ...key, ...data }, update: data });
      patchMatrixClassifier(tag.id, tag.name, modelId, variant, c);
    },
  };
}

/** Cached or freshly trained classifier; undefined if the sidecar can't train. */
async function classifierFor(tag: { id: number; name: string }): Promise<Classifier | undefined> {
  const modelId = currentModelId();
  const row = await db.tagClassifier.findUnique({
    where: { tagId_variant_model: { tagId: tag.id, variant: classifierVariant(), model: modelId } },
  });
  if (row) return row.weights && row.bias !== null ? { weights: toVec(row.weights), bias: row.bias } : null;
  if (!(await isReady())) return undefined;
  const generation = runtime.tagGeneration;
  try {
    const { c, write } = await trainClassifier(tag, modelId);
    if (generation === runtime.tagGeneration) await write();
    return c;
  } catch (error) {
    if (error instanceof SidecarError) return undefined;
    throw error;
  }
}

/** Query vector for "images for this tag": the tag's classifier direction when
 *  enabled and trained (bias doesn't change a ranking), else the centroid vector.
 *  Prefix tree nodes with no Tag row use the uncached centroid path. */
export async function tagVectorByName(tagName: string): Promise<Float32Array | null> {
  const tag = await db.tag.findUnique({ where: { name: tagName }, select: { id: true, name: true } });
  if (!tag) return computeTagVectorByName(tagName);
  if (classifierEnabled()) {
    const c = await classifierFor(tag);
    if (c) return normalize(c.weights);
  }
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
    const { v, fileCount } = await computeTagVector(tags[i]!.name, textEmb, modelId, params);
    if (stale()) return false;
    await writeTagVector(tags[i]!.id, params, v, fileCount, tags[i]!.name);
    if (stale()) {
      await db.tagVector.deleteMany({ where: { tagId: tags[i]!.id } });
      evictMatrixTagNames([tags[i]!.name]);
      return false;
    }
  }
  return true;
}

async function refreshClassifiers(tags: { id: number; name: string }[], modelId: string, variant: string, stale: () => boolean) {
  for (const tag of tags) {
    if (stale() || !canWarm() || !classifierEnabled()) return false;
    const { write } = await trainClassifier(tag, modelId, variant);
    if (stale()) return false;
    await write();
    if (stale()) {
      await db.tagClassifier.deleteMany({ where: { tagId: tag.id, variant, model: modelId } });
      return false;
    }
  }
  return true;
}

function canWarm() {
  return config.get().ml.enabled && !embedJob.running && !thumbStatus().running;
}

const TAG_WARM_DEBOUNCE_MS = 2500;

/** Debounced background warmup for per-file tag edits and suggestion denials so
 *  rapid clicks don't fight SQLite's single connection and Python /train. */
function scheduleTagVectors() {
  if (!canWarm()) return;
  if (runtime.tagRefreshTimer) clearTimeout(runtime.tagRefreshTimer);
  const timer = setTimeout(() => {
    if (runtime.tagRefreshTimer === timer) runtime.tagRefreshTimer = null;
    void enqueueTagVectors();
  }, TAG_WARM_DEBOUNCE_MS);
  timer.unref?.();
  runtime.tagRefreshTimer = timer;
}

/** Process-wide, best-effort warming: centroid vectors first, then (when enabled)
 *  classifiers. Never await this from a suggestion request. */
export function enqueueTagVectors(): Promise<void> {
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
    let classifierCursor = 0;
    while (canWarm()) {
      if (!(await isReady())) return;
      const modelId = currentModelId();
      const params = vectorParams(modelId);
      const generation = runtime.tagGeneration;
      const stale = () => generation !== runtime.tagGeneration || params.key !== vectorParams().key;
      const restart = () => { vectorCursor = 0; classifierCursor = 0; };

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

      if (!classifierEnabled()) {
        if (sharedTagModelMode() !== null) {
          await warmSharedModel();
        }
        runtime.tagWarmCleanKey = `${generation}|${modelId}|${params.key}|${sharedTagModelMode() ?? ""}`;
        return;
      }
      const variant = classifierVariant();
      const untrained = await db.tag.findMany({
        where: { id: { gt: classifierCursor }, classifiers: { none: { variant, model: modelId } } },
        orderBy: { id: "asc" }, select: { id: true, name: true }, take: 100,
      });
      if (stale()) {
        if (runtime.tagRefreshTimer) return;
        restart();
        continue;
      }
      if (!untrained.length) {
        runtime.tagWarmCleanKey = `${generation}|${modelId}|${params.key}|${variant}`;
        return;
      }
      if (await refreshClassifiers(untrained, modelId, variant, stale)) classifierCursor = untrained[untrained.length - 1]!.id;
      else if (runtime.tagRefreshTimer) return;
      else restart();
    }
  })().catch((error) => {
    console.error("[ml] tag-vector warmup failed:", error);
  }).finally(() => {
    runtime.tagRefresh = null;
    if (runtime.tagRefreshRequested) return enqueueTagVectors();
  });
  runtime.tagRefresh = pending;
  return pending;
}

/** Query the sidecar's Option 2b ('local') or Option 3 ('graph') suggestion engine. */
export async function suggestImagesViaEngine(
  tagName: string,
  opts: {
    k?: number;
    skip?: number;
    excludeTag?: string;
    excludeIds?: string[];
    includeIds?: string[];
  } = {},
): Promise<{ fileId: string; score: number }[]> {
  const mode = sharedTagModelMode();
  if (!mode) return [];
  const [excluded, hidden] = await Promise.all([getExclusions(tagName), hiddenDuplicateIds()]);
  const denyIds = [...excluded];
  const mergedExclude = [...(opts.excludeIds ?? []), ...denyIds, ...hidden];
  return post("/suggest/images", {
    tag: tagName,
    mode,
    k: opts.k ?? 60,
    skip: opts.skip ?? 0,
    ...(opts.excludeTag ? { excludeTag: opts.excludeTag } : {}),
    ...(mergedExclude.length ? { excludeIds: mergedExclude } : {}),
    ...(denyIds.length ? { denyIds } : {}),
    ...(opts.includeIds ? { includeIds: opts.includeIds } : {}),
  });
}

/** Suggested images for a tag: uses Option 2b/3 engine when enabled, else kNN on the
 *  tag vector, excluding files already tagged or manually excluded via the ✕ button. */
export async function suggestImagesForTag(tagName: string) {
  if (!(await isReady())) return [];
  if (sharedTagModelMode() !== null) {
    return suggestImagesViaEngine(tagName, { k: 60, excludeTag: tagName });
  }
  const v = await tagVectorByName(tagName);
  if (!v) return [];
  const excluded = await getExclusions(tagName);
  return knn(v, 60, 0, tagName, excluded.size ? [...excluded] : undefined);
}

/** Suggested images for a tag, limited to files carrying the bare parent tag
 *  but no descendant of the parent (images sitting at the parent level, not
 *  yet sub-categorized under T or any sibling). Ranked by similarity to T's
 *  vector. Same ✕ exclusion set as the main strip.
 *  ponytail: Node-side dot-product over the bare-parent candidate set. Fine
 *  up to ~10k such files; at scale, push an includeIds filter into the sidecar
 *  /knn (which currently only supports excludeIds). */
export async function suggestImagesWithinParent(tagName: string) {
  const parent = parentOf(tagName);
  if (!parent) return [];
  if (!(await isReady())) return [];
  const esc = parent.replace(/[\\%_]/g, (c) => "\\" + c);
  if (sharedTagModelMode() !== null) {
    const idRows = await db.$queryRawUnsafe<{ fileId: string }[]>(
      `SELECT fe.fileId AS fileId
       FROM FileEmbedding fe
       WHERE fe.model = ?
         AND NOT EXISTS (SELECT 1 FROM FileMeta m WHERE m.fileId = fe.fileId AND m.duplicateOf IS NOT NULL)
         AND fe.fileId IN (
         SELECT ft.fileId FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
         WHERE t.name = ?
           AND NOT EXISTS (
             SELECT 1 FROM FileTag ft2 JOIN Tag t2 ON t2.id = ft2.tagId
             WHERE ft2.fileId = ft.fileId AND t2.name LIKE ? ESCAPE '\\'
           )
       )`,
      currentModelId(),
      parent,
      esc + "/%",
    );
    if (idRows.length === 0) return [];
    return suggestImagesViaEngine(tagName, {
      k: 60,
      includeIds: idRows.map((r) => r.fileId),
    });
  }
  const v = await tagVectorByName(tagName);
  if (!v) return [];
  const rows = await db.$queryRawUnsafe<{ fileId: string; vector: Buffer }[]>(
    `SELECT fe.fileId AS fileId, fe.vector
     FROM FileEmbedding fe
     WHERE fe.model = ?
       AND NOT EXISTS (SELECT 1 FROM FileMeta m WHERE m.fileId = fe.fileId AND m.duplicateOf IS NOT NULL)
       AND fe.fileId IN (
       SELECT ft.fileId FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
       WHERE t.name = ?
         AND NOT EXISTS (
           SELECT 1 FROM FileTag ft2 JOIN Tag t2 ON t2.id = ft2.tagId
           WHERE ft2.fileId = ft.fileId AND t2.name LIKE ? ESCAPE '\\'
         )
     )`,
    currentModelId(),
    parent,
    esc + "/%",
  );
  if (rows.length === 0) return [];
  const excluded = await getExclusions(tagName);
  const scored = rows
    .filter((r) => !excluded.has(r.fileId))
    .map((r) => ({ fileId: r.fileId, score: dot(v, toVec(r.vector)) }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 60);
}

/** Suggested images for a tag, excluding files tagged with the root ancestor
 *  or any descendant — images completely outside the root category, ranked by
 *  similarity to the selected tag's vector. Only meaningful for nested tags
 *  (top-level would duplicate suggestImagesForTag). Same ✕ exclusion set. */
export async function suggestImagesOutsideRoot(tagName: string) {
  const root = tagName.split("/")[0]!;
  if (root === tagName) return [];
  if (!(await isReady())) return [];
  if (sharedTagModelMode() !== null) {
    return suggestImagesViaEngine(tagName, { k: 60, excludeTag: root });
  }
  const v = await tagVectorByName(tagName);
  if (!v) return [];
  const excluded = await getExclusions(tagName);
  return knn(v, 60, 0, root, excluded.size ? [...excluded] : undefined);
}

/** Serve the available cache immediately; missing vectors warm off the request path. */
type MatrixRow = { name: string; vector: Float32Array; bias?: number };

function buildMatrixRows(byTagId: Map<number, CachedTagEntry>): MatrixRow[] {
  const out: MatrixRow[] = [];
  for (const entry of byTagId.values()) {
    if (entry.classifier) {
      out.push({ name: entry.name, vector: entry.classifier.weights, bias: entry.classifier.bias });
    } else if (entry.centroid) {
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
  const clsOn = classifierEnabled();
  const clsVariant = clsOn ? classifierVariant() : "";
  const cacheKey = `${modelId}|${vpKey}|${clsVariant}`;
  const warmKey = `${runtime.tagGeneration}|${cacheKey}`;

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
    if (clsOn) {
      const clsRows = await db.$queryRawUnsafe<{ tagId: number; name: string; weights: Uint8Array; bias: number }[]>(
        `SELECT tc.tagId AS tagId, t.name AS name, tc.weights AS weights, tc.bias AS bias
         FROM TagClassifier tc JOIN Tag t ON t.id = tc.tagId
         WHERE tc.variant = ? AND tc.model = ? AND tc.weights IS NOT NULL AND tc.bias IS NOT NULL`,
        clsVariant,
        modelId,
      );
      for (const r of clsRows) {
        const id = Number(r.tagId);
        const cls = { weights: toVecCopy(r.weights), bias: Number(r.bias) };
        const existing = byTagId.get(id);
        if (existing) existing.classifier = cls;
        else byTagId.set(id, { name: r.name, classifier: cls });
      }
    }
    mc = { key: cacheKey, byTagId, rows: buildMatrixRows(byTagId) };
    runtime.matrixCache = mc;
  }
  const rows = (mc.rows ??= buildMatrixRows(mc.byTagId));
  // Never cancel an active per-edit debounce timer (scheduleTagVectors), and skip
  // background warmup scans completely when every vector/classifier is already warm.
  if (!runtime.tagRefreshTimer && runtime.tagWarmCleanKey !== warmKey) {
    void enqueueTagVectors();
  }
  return rows.filter((r) => active.has(r.name));
}

/** Rank tag matrix rows for image vector `v`, minus excluded names. Centroid rows
 *  score by cosine; classifier rows by probability, which isn't on the same scale
 *  — so classifier "yes" (p ≥ 0.5) ranks first, then centroid-only tags (too few
 *  images for a classifier), then classifier "no". Scores are per-kind. */
function scoreTags(v: Float32Array, matrix: MatrixRow[], excludeNames: Set<string>, limit = 5): { tag: string; score: number }[] {
  const yes: { tag: string; score: number }[] = [];
  const centroid: { tag: string; score: number }[] = [];
  const no: { tag: string; score: number }[] = [];
  for (const r of matrix) {
    if (excludeNames.has(r.name)) continue;
    const d = dot(v, r.vector);
    if (r.bias === undefined) centroid.push({ tag: r.name, score: d });
    else {
      const p = 1 / (1 + Math.exp(-(d + r.bias)));
      (p >= 0.5 ? yes : no).push({ tag: r.name, score: p });
    }
  }
  const desc = (a: { score: number }, b: { score: number }) => b.score - a.score;
  return [...yes.sort(desc), ...centroid.sort(desc), ...no.sort(desc)].slice(0, limit);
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

async function excludedTagsForFile(fileId: string): Promise<Set<string>> {
  const existing = await db.$queryRawUnsafe<{ name: string }[]>(
    `SELECT t.name AS name FROM FileTag ft JOIN Tag t ON t.id = ft.tagId WHERE ft.fileId = ?`,
    fileId,
  );
  // exclude existing tags AND their ancestors — a specific tag implies its parents
  const excludeNames = new Set<string>();
  for (const e of existing) {
    for (const a of ancestors(e.name)) excludeNames.add(a);
  }
  return excludeNames;
}

async function trySuggestTagsShared(
  v: Float32Array,
  excludeNames: Set<string>,
  limit: number,
): Promise<{ tag: string; score: number }[] | null> {
  if (sharedTagModelMode() === null || !(await isReady())) return null;
  try {
    const r = await post<{ ready: boolean; tags?: { tag: string; score: number }[] }>("/suggest/tags", {
      vector: Array.from(v),
      excludeNames: [...excludeNames],
      limit,
    });
    return r.ready && r.tags ? r.tags : null;
  } catch {
    return null;
  }
}

async function trySuggestTagGroupsShared(
  v: Float32Array,
  excludeNames: Set<string>,
  perGroup: number,
): Promise<SuggestedTagGroup[] | null> {
  if (sharedTagModelMode() === null || !(await isReady())) return null;
  try {
    const r = await post<{ ready: boolean; groups?: SuggestedTagGroup[] }>("/suggest/tags", {
      vector: Array.from(v),
      excludeNames: [...excludeNames],
      perGroup,
    });
    return r.ready && r.groups ? r.groups : null;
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

async function selectionCentroidAndExclusions(
  fileIds: string[],
): Promise<{ v: Float32Array; excludeNames: Set<string> } | null> {
  if (!config.get().ml.enabled || fileIds.length === 0) return null;
  const unique = [...new Set(fileIds)];
  if (unique.length === 1) {
    const v = await fileVector(unique[0]!);
    if (!v) return null;
    return { v, excludeNames: await excludedTagsForFile(unique[0]!) };
  }
  const embedIds = sampleIds(unique, MAX_CENTROID_EMBEDDINGS);
  const rows = await loadEmbeddingsForFiles(embedIds, currentModelId());
  if (rows.length === 0) return null;
  const dim = rows[0]!.vector.length / 4;
  if (dim <= 0) return null;
  const v = new Float32Array(dim);
  let matched = 0;
  for (const r of rows) {
    const sv = toVec(r.vector);
    if (sv.length !== dim) continue;
    for (let i = 0; i < dim; i++) v[i]! += sv[i]!;
    matched++;
  }
  if (matched === 0) return null;
  for (let i = 0; i < dim; i++) v[i]! /= matched;
  // forFiles = intersection of tags across the selection — those are no-ops to add
  const existing = await forFiles(unique);
  const excludeNames = new Set<string>();
  for (const name of existing) {
    for (const a of ancestors(name)) excludeNames.add(a);
  }
  return { v: normalize(v), excludeNames };
}

/** Suggested tags for a multi-selection: centroid of the selected files'
 *  embeddings vs the tag matrix (§13.7, single-file logic reused). Excludes
 *  tags the WHOLE selection already carries + their ancestors. */
export async function suggestTagsForFiles(fileIds: string[]): Promise<{ tag: string; score: number }[]> {
  const ctx = await selectionCentroidAndExclusions(fileIds);
  if (!ctx) return [];
  const shared = await trySuggestTagsShared(ctx.v, ctx.excludeNames, 5);
  if (shared) return shared;
  return scoreTags(ctx.v, await tagMatrix(), ctx.excludeNames);
}

/** Suggested tags for a multi-selection split into subsections by top-level tag. */
export async function suggestTagGroupsForFiles(
  fileIds: string[],
  perGroup = 5,
): Promise<SuggestedTagGroup[]> {
  const ctx = await selectionCentroidAndExclusions(fileIds);
  if (!ctx) return [];
  const shared = await trySuggestTagGroupsShared(ctx.v, ctx.excludeNames, perGroup);
  if (shared) return shared;
  return scoreTagsByRoot(ctx.v, await tagMatrix(), ctx.excludeNames, perGroup);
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
