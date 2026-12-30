import "server-only";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type sharp from "sharp";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { paths } from "./dataDir";
import { db } from "refr/server/db";
import type { DominantSwatch } from "./colors";
import { resolveFileId } from "./fileIds";

const execFileP = promisify(execFile);

let sharpPromise: Promise<typeof sharp> | null = null;
function getSharp() {
  return (sharpPromise ??= import("sharp").then((m) => m.default));
}

export type ThumbJob = {
  fileId: string;
  mediaType: string;
  path: string;
  /** Pre-probed video duration in seconds (avoids spawning ffprobe a second time). */
  duration?: number | null;
  /** Regenerate even when a cached thumbnail already exists (and clear derived hashes/embeddings). */
  force?: boolean;
  onDone?: (ok: boolean) => void;
};

type DerivedMeta = {
  fileId: string;
  dhash?: bigint;
  swatches?: DominantSwatch[];
};

type InFlightJob = {
  job: ThumbJob;
  done?: boolean;
  followUp?: ThumbJob;
};

type ThumbWorker = {
  queue: ThumbJob[];
  active: Set<string>;
  inFlight?: Map<string, InFlightJob>;
  failed?: Set<string>;
  workers: number;
  catchup: Promise<void> | null;
  catchupRerun?: boolean;
  orientationRepair?: Promise<void> | null;
  rebuild?: Promise<void> | null;
  producers: number;
  capacityWaiters: (() => void)[];
  total: number;
  processed: number;
  onDrain: (() => void) | null;
  drainHooks?: Map<string, () => void>;
  pendingDerived?: DerivedMeta[];
  flushing?: Promise<void> | null;
  createdDirs?: Set<string>;
};
const globalForThumbs = globalThis as typeof globalThis & { refrThumbs?: ThumbWorker };
const worker = globalForThumbs.refrThumbs ??= {
  queue: [], active: new Set<string>(), inFlight: new Map<string, InFlightJob>(), failed: new Set<string>(),
  workers: 0, catchup: null, orientationRepair: null, rebuild: null,
  producers: 0, capacityWaiters: [], total: 0, processed: 0, onDrain: null,
  drainHooks: new Map<string, () => void>(),
  pendingDerived: [],
  flushing: null,
  createdDirs: new Set<string>(),
};
const drainHooks: Map<string, () => void> = (worker.drainHooks ??= new Map<string, () => void>());
const inFlight: Map<string, InFlightJob> = (worker.inFlight ??= new Map<string, InFlightJob>());
const failedThumbs: Set<string> = (worker.failed ??= new Set<string>());
const pendingDerived: DerivedMeta[] = (worker.pendingDerived ??= []);
const createdDirs: Set<string> = (worker.createdDirs ??= new Set<string>());
const { queue, active, capacityWaiters } = worker;
const CONCURRENCY = Math.max(2, Math.min(Math.max(2, os.cpus().length - 1), 6));
const DERIVED_FLUSH_BATCH = 64;
const PROBE_CONCURRENCY = 8;
const MAX_PENDING = 256;
const PAGE_SIZE = 100;
const FFPROBE_TIMEOUT_MS = 30_000;
const FFMPEG_TIMEOUT_MS = 60_000;
export const ORIENTATION_FIX_META_KEY = "thumbs:orientationFix";
export const ORIENTATION_FIX_CURSOR_KEY = "thumbs:orientationFixCursor";
export const ORIENTATION_FIX_PENDING_KEY = "thumbs:orientationFixPending";
const ORIENTATION_FIX_SWEEP_DONE = "*";
const ORIENTATION_FIX_CHECKPOINT_PAGES = 20;

function isIdle(): boolean {
  return (
    worker.producers === 0 &&
    queue.length === 0 &&
    worker.workers === 0 &&
    pendingDerived.length === 0 &&
    worker.flushing == null
  );
}

function resetCountersIfIdle() {
  if (isIdle()) {
    worker.total = 0;
    worker.processed = 0;
  }
}

/** Hold a producer lease while streaming batches (e.g. from scanner Pass 2) so
 *  drain hooks fire once after the entire batch finishes rather than mid-scan. */
export function beginThumbBatch() {
  resetCountersIfIdle();
  worker.producers++;
}

export function endThumbBatch() {
  worker.producers = Math.max(0, worker.producers - 1);
  notifyDrain();
}

function chainOnDone(a?: (ok: boolean) => void, b?: (ok: boolean) => void): ((ok: boolean) => void) | undefined {
  if (!a) return b;
  if (!b) return a;
  return (ok) => { a(ok); b(ok); };
}

export function setOnThumbDrain(cb: (() => void) | null) {
  worker.onDrain = cb;
}

/** Register a named drain callback (idempotent by key; never clobbers other hooks). */
export function registerOnThumbDrain(key: string, cb: () => void) {
  drainHooks.set(key, cb);
}

/** Remove a named drain callback. */
export function unregisterOnThumbDrain(key: string) {
  drainHooks.delete(key);
}

/** Process-wide queue progress, including work started by instrumentation. */
export function thumbStatus() {
  return {
    running:
      worker.producers > 0 ||
      queue.length > 0 ||
      worker.workers > 0 ||
      pendingDerived.length > 0 ||
      worker.flushing != null,
    pending: queue.length + worker.workers,
    processed: worker.processed,
    total: worker.total,
  };
}

/** Single-flight, keyset-paged sweep; disk checks and production stay off request paths. */
export function catchUpMissingThumbs(opts?: { rerun?: boolean }): Promise<void> {
  if (worker.catchup) {
    if (opts?.rerun) {
      // A scan may have inserted File rows whose sha256 sorts before the active cursor;
      // sweep once more before draining so newly scanned files are never skipped.
      worker.catchupRerun = true;
    }
    return worker.catchup;
  }
  resetCountersIfIdle();
  worker.producers++;
  worker.catchupRerun = false;
  worker.catchup = (async () => {
    do {
      worker.catchupRerun = false;
      let cursor: number | undefined;
      for (;;) {
        const files = await db.file.findMany({
          ...(cursor !== undefined ? { where: { id: { gt: cursor } } } : {}),
          orderBy: { id: "asc" },
          take: PAGE_SIZE,
          select: { id: true, hash: true, mediaType: true, duration: true, paths: { select: { path: true } } },
        });
        if (files.length === 0) break;
        cursor = files[files.length - 1]!.id;
        const missing = await Promise.all(files.map(async (f) => {
          if (f.paths.length === 0 || failedThumbs.has(f.hash)) return null;
          if (await fsp.access(thumbPath(f.hash)).then(() => true, () => false)) return null;
          const readable = await firstAccessiblePath(f.paths);
          if (!readable) return null;
          return { fileId: f.hash, mediaType: f.mediaType, path: readable, duration: f.duration };
        }));
        for (const job of missing) {
          if (!job) continue;
          while (queue.length + worker.workers >= MAX_PENDING) await new Promise<void>((resolve) => capacityWaiters.push(resolve));
          enqueueThumbs([job]);
        }
        if (files.length < PAGE_SIZE) break;
      }
    } while (worker.catchupRerun);
  })().finally(() => {
    worker.catchup = null;
    worker.catchupRerun = false;
    worker.producers--;
    notifyDrain();
  });
  return worker.catchup;
}

function scheduleDerivedFlush() {
  if (worker.flushing || pendingDerived.length === 0) return;
  worker.flushing = (async () => {
    try {
      while (pendingDerived.length > 0) {
        const batch = pendingDerived.splice(0, DERIVED_FLUSH_BATCH);
        // Deduplicate by fileId (last write wins) and restrict to rows present in File
        // so direct/test enqueueThumbs calls without DB rows never fail FK checks.
        const byId = new Map<string, DerivedMeta>();
        for (const item of batch) byId.set(item.fileId, item);
        const ids = [...byId.keys()];
        const existing = await db.file.findMany({
          where: { hash: { in: ids } },
          select: { hash: true },
        });
        if (existing.length === 0) continue;
        const existingSet = new Set(existing.map((e) => e.hash));
        const dhashEntries: { fileId: string; hash: bigint }[] = [];
        const colorEntries: { fileId: string; swatches: DominantSwatch[] }[] = [];
        for (const [fileId, item] of byId) {
          if (!existingSet.has(fileId)) continue;
          if (item.dhash !== undefined) dhashEntries.push({ fileId, hash: item.dhash });
          if (item.swatches && item.swatches.length > 0) colorEntries.push({ fileId, swatches: item.swatches });
        }
        if (dhashEntries.length > 0) {
          const { storeHashes } = await import("./duplicates");
          await storeHashes(dhashEntries);
        }
        if (colorEntries.length > 0) {
          const { storeColorsBatch } = await import("./colors");
          await storeColorsBatch(colorEntries);
        }
      }
    } catch {
      // Non-fatal: standalone catchUpDhash / catchUpColors will backfill anything missed.
    }
  })().finally(() => {
    worker.flushing = null;
    if (pendingDerived.length > 0 && (pendingDerived.length >= DERIVED_FLUSH_BATCH || (worker.producers === 0 && queue.length === 0 && worker.workers === 0))) {
      scheduleDerivedFlush();
    } else {
      notifyDrain();
    }
  });
}

function notifyDrain() {
  if (!queue.length && !worker.workers) {
    for (const resolve of capacityWaiters.splice(0)) resolve();
    if (worker.producers === 0) {
      if (pendingDerived.length > 0 || worker.flushing != null) {
        scheduleDerivedFlush();
        return;
      }
      worker.onDrain?.();
      for (const hook of [...drainHooks.values()]) hook();
    }
  }
}

async function waitForCapacity(): Promise<void> {
  while (queue.length + worker.workers >= MAX_PENDING) {
    await new Promise<void>((resolve) => capacityWaiters.push(resolve));
  }
}

async function firstAccessiblePath(filePaths: { path: string }[]): Promise<string | null> {
  for (const fp of filePaths) {
    if (await fsp.access(fp.path).then(() => true, () => false)) return fp.path;
  }
  return null;
}

function parsePendingIds(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

async function saveRepairProgress(cursorValue: string | undefined, pending: Set<string>) {
  const ops = [];
  if (cursorValue !== undefined) {
    ops.push(db.meta.upsert({
      where: { key: ORIENTATION_FIX_CURSOR_KEY },
      create: { key: ORIENTATION_FIX_CURSOR_KEY, value: cursorValue },
      update: { value: cursorValue },
    }));
  }
  if (pending.size > 0) {
    ops.push(db.meta.upsert({
      where: { key: ORIENTATION_FIX_PENDING_KEY },
      create: { key: ORIENTATION_FIX_PENDING_KEY, value: JSON.stringify([...pending]) },
      update: { value: JSON.stringify([...pending]) },
    }));
  } else {
    ops.push(db.meta.deleteMany({ where: { key: ORIENTATION_FIX_PENDING_KEY } }));
  }
  if (ops.length > 0) await db.$transaction(ops);
}

/**
 * One-time, keyset-paged, resumable repair for images indexed before `.autoOrient()`
 * was added to thumbnail generation and probing:
 * - Reads only image headers (`sharp().metadata()`, fast even on huge libraries).
 * - Fixes swapped `File.width` / `File.height` in SQLite.
 * - Regenerates thumbnails (and clears stale dHashes/embeddings/colors) for images
 *   with EXIF orientation > 1.
 * - Persists cursor + unavailable-file checkpoints in `Meta` so already-checked files
 *   are never re-repaired across restarts or while a share is unmounted, and corrupt/
 *   unsupported images do not block completion.
 */
export function repairRotatedThumbs(): Promise<void> {
  if (worker.orientationRepair) return worker.orientationRepair;
  worker.orientationRepair = (async () => {
    const done = await db.meta.findUnique({ where: { key: ORIENTATION_FIX_META_KEY } });
    if (done?.value === "1") return;
    resetCountersIfIdle();
    worker.producers++;
    let repaired = 0;
    let failed = 0;
    try {
      const sharp = await getSharp();
      const [cursorRow, pendingRow] = await Promise.all([
        db.meta.findUnique({ where: { key: ORIENTATION_FIX_CURSOR_KEY } }),
        db.meta.findUnique({ where: { key: ORIENTATION_FIX_PENDING_KEY } }),
      ]);
      const savedCursor = cursorRow?.value;
      const priorPending = parsePendingIds(pendingRow?.value);
      const stillUnavailable = new Set<string>(priorPending);

      const processBatch = async (
        files: { id: number; hash: string; width: number | null; height: number | null; paths: { path: string }[] }[],
      ): Promise<{ repairedInBatch: number; unavailableIds: string[] }> => {
        const unavailableIds: string[] = [];
        const pageJobs: Promise<void>[] = [];
        let repairedInBatch = 0;

        for (let i = 0; i < files.length; i += PROBE_CONCURRENCY) {
          const chunk = files.slice(i, i + PROBE_CONCURRENCY);
          const results = await Promise.all(chunk.map(async (f) => {
            if (f.paths.length === 0) return null; // orphan — don't block completion
            const readable = await firstAccessiblePath(f.paths);
            if (!readable) {
              unavailableIds.push(f.hash);
              return null;
            }
            try {
              const meta = await sharp(readable).metadata();
              return { f, readable, meta };
            } catch {
              // readable but corrupt/unsupported image — skip without blocking completion
              return null;
            }
          }));

          for (const r of results) {
            if (!r) continue;
            const { f, readable, meta } = r;
            const ow = meta.autoOrient?.width;
            const oh = meta.autoOrient?.height;
            if (ow != null && oh != null && (f.width !== ow || f.height !== oh)) {
              await db.file.update({ where: { id: f.id }, data: { width: ow, height: oh } });
            }
            if (meta.orientation != null && meta.orientation > 1) {
              await waitForCapacity();
              pageJobs.push(new Promise<void>((resolve) => {
                enqueueThumbs([{
                  fileId: f.hash,
                  mediaType: "image",
                  path: readable,
                  force: true,
                  onDone: (ok) => {
                    void (async () => {
                      if (ok) {
                        repaired++;
                        repairedInBatch++;
                      } else {
                        // File disappeared mid-flight (e.g. unmounted share) → defer only this file;
                        // file still readable on disk → corrupt/unsupported image, skip without blocking.
                        const stillReadable = await fsp.access(readable).then(() => true, () => false);
                        if (!stillReadable) unavailableIds.push(f.hash);
                        else failed++;
                      }
                    })().finally(resolve);
                  },
                }]);
              }));
            }
          }
        }

        if (pageJobs.length > 0) await Promise.all(pageJobs);
        return { repairedInBatch, unavailableIds };
      };

      // Phase 1: re-check files that were unavailable on an earlier run.
      if (priorPending.length > 0) {
        for (let i = 0; i < priorPending.length; i += PAGE_SIZE) {
          const chunkIds = priorPending.slice(i, i + PAGE_SIZE);
          const files = await db.file.findMany({
            where: { hash: { in: chunkIds }, mediaType: "image" },
            select: { id: true, hash: true, width: true, height: true, paths: { select: { path: true } } },
          });
          const { unavailableIds } = await processBatch(files);
          for (const id of chunkIds) stillUnavailable.delete(id);
          for (const id of unavailableIds) stillUnavailable.add(id);
        }
        if (stillUnavailable.size !== priorPending.length) {
          await saveRepairProgress(savedCursor, stillUnavailable);
        }
      }

      // Phase 2: resume the initial keyset sweep if it has not yet reached the end.
      if (savedCursor !== ORIENTATION_FIX_SWEEP_DONE) {
        let cursor = savedCursor && savedCursor.length > 0 ? savedCursor : undefined;
        let pagesSinceCheckpoint = 0;
        for (;;) {
          const files = await db.file.findMany({
            where: { mediaType: "image", ...(cursor ? { hash: { gt: cursor } } : {}) },
            orderBy: { hash: "asc" },
            take: PAGE_SIZE,
            select: { id: true, hash: true, width: true, height: true, paths: { select: { path: true } } },
          });
          if (files.length === 0) break;
          const { repairedInBatch, unavailableIds } = await processBatch(files);
          for (const id of unavailableIds) stillUnavailable.add(id);
          cursor = files[files.length - 1]!.hash;
          pagesSinceCheckpoint++;
          if (
            pagesSinceCheckpoint >= ORIENTATION_FIX_CHECKPOINT_PAGES ||
            (repairedInBatch > 0 && stillUnavailable.size <= 500)
          ) {
            await saveRepairProgress(cursor, stillUnavailable);
            pagesSinceCheckpoint = 0;
          }
          if (files.length < PAGE_SIZE) break;
        }
      }

      if (stillUnavailable.size === 0) {
        await db.$transaction([
          db.meta.upsert({
            where: { key: ORIENTATION_FIX_META_KEY },
            create: { key: ORIENTATION_FIX_META_KEY, value: "1" },
            update: { value: "1" },
          }),
          db.meta.deleteMany({
            where: { key: { in: [ORIENTATION_FIX_CURSOR_KEY, ORIENTATION_FIX_PENDING_KEY] } },
          }),
        ]);
      } else {
        await saveRepairProgress(ORIENTATION_FIX_SWEEP_DONE, stillUnavailable);
      }

      const pendingChanged =
        savedCursor !== ORIENTATION_FIX_SWEEP_DONE || stillUnavailable.size !== priorPending.length;
      if (repaired > 0) {
        const notes: string[] = [];
        if (failed > 0) notes.push(`${failed} corrupt/unsupported skipped`);
        if (stillUnavailable.size > 0) notes.push(`${stillUnavailable.size} unavailable deferred`);
        const suffix = notes.length > 0 ? ` (${notes.join(", ")})` : "";
        console.log(`[thumbs] repaired ${repaired} rotated thumbnail${repaired === 1 ? "" : "s"}${suffix}`);
      } else if (failed > 0 || (stillUnavailable.size > 0 && pendingChanged)) {
        const notes: string[] = [];
        if (failed > 0) notes.push(`${failed} corrupt/unsupported skipped`);
        if (stillUnavailable.size > 0) notes.push(`${stillUnavailable.size} unavailable deferred`);
        console.log(`[thumbs] orientation repair: ${notes.join(", ")}`);
      }
    } finally {
      worker.producers--;
      notifyDrain();
    }
  })().finally(() => {
    worker.orientationRepair = null;
  });
  return worker.orientationRepair;
}

/** Manual full rebuild: re-probes image dimensions and regenerates every thumbnail. */
export function rebuildAllThumbs(): Promise<void> {
  if (worker.rebuild) return worker.rebuild;
  failedThumbs.clear();
  resetCountersIfIdle();
  worker.producers++;
  worker.rebuild = (async () => {
    const sharp = await getSharp();
    let cursor: number | undefined;
    for (;;) {
      const files = await db.file.findMany({
        ...(cursor !== undefined ? { where: { id: { gt: cursor } } } : {}),
        orderBy: { id: "asc" },
        take: PAGE_SIZE,
        select: { id: true, hash: true, mediaType: true, width: true, height: true, duration: true, paths: { select: { path: true } } },
      });
      if (files.length === 0) break;
      cursor = files[files.length - 1]!.id;
      for (const f of files) {
        const readable = await firstAccessiblePath(f.paths);
        if (!readable) continue;
        if (f.mediaType === "image") {
          try {
            const meta = await sharp(readable).metadata();
            const ow = meta.autoOrient?.width;
            const oh = meta.autoOrient?.height;
            if (ow != null && oh != null && (f.width !== ow || f.height !== oh)) {
              await db.file.update({ where: { id: f.id }, data: { width: ow, height: oh } });
            }
          } catch {
            // unreadable/corrupt image — still attempt thumb or let makeThumb skip
          }
        }
        await waitForCapacity();
        enqueueThumbs([{ fileId: f.hash, mediaType: f.mediaType, path: readable, duration: f.duration, force: true }]);
      }
      if (files.length < PAGE_SIZE) break;
    }
  })().finally(() => {
    worker.rebuild = null;
    worker.producers--;
    notifyDrain();
  });
  return worker.rebuild;
}

/** 2-hex shard: keeps any one directory to a manageable size. */
function shardDir(fileId: string): string {
  return path.join(paths.thumbnails, fileId.slice(0, 2));
}

export function thumbPath(fileId: string): string {
  return path.join(shardDir(fileId), `${fileId}.webp`);
}

export function hasThumb(fileId: string): boolean {
  return fs.existsSync(thumbPath(fileId));
}

export function deleteThumb(fileId: string) {
  fs.rmSync(thumbPath(fileId), { force: true });
}

/** One-time boot migration: move flat `thumbnails/<id>.webp` into 2-hex
 *  subdirs. Idempotent (skips anything already sharded). */
export async function migrateThumbLayout(): Promise<number> {
  const names = await fsp.readdir(paths.thumbnails).catch(() => [] as string[]);
  let moved = 0;
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.webp$/.test(name)) continue;
    const fileId = name.slice(0, -5);
    await fsp.mkdir(shardDir(fileId), { recursive: true });
    await fsp.rename(path.join(paths.thumbnails, name), thumbPath(fileId)).catch(() => undefined);
    moved++;
  }
  return moved;
}

/** In-process FIFO queue, concurrency 2, drained after scans and at boot. */
export function enqueueThumbs(jobs: ThumbJob[]) {
  if (jobs.length === 0) return;
  resetCountersIfIdle();
  let added = 0;
  for (const j of jobs) {
    if (active.has(j.fileId)) {
      const queued = queue.find((q) => q.fileId === j.fileId);
      if (queued) {
        // Upgrade a waiting non-forced job if a forced regeneration arrives, and preserve callbacks.
        if (j.force) queued.force = true;
        queued.onDone = chainOnDone(queued.onDone, j.onDone);
        continue;
      }
      const running = inFlight.get(j.fileId);
      if (running) {
        if (running.done || (j.force && !running.job.force)) {
          // Non-forced job is already running (and may skip an existing file), or just finished;
          // run a follow-up right after it so neither force nor onDone is dropped.
          if (running.followUp) {
            if (j.force) running.followUp.force = true;
            running.followUp.onDone = chainOnDone(running.followUp.onDone, j.onDone);
          } else {
            running.followUp = { ...j };
          }
        } else {
          running.job.onDone = chainOnDone(running.job.onDone, j.onDone);
        }
        continue;
      }
      continue;
    }
    active.add(j.fileId);
    queue.push(j);
    added++;
  }
  worker.total += added;
  pump();
}

function pump() {
  while (worker.workers < CONCURRENCY && queue.length > 0) {
    const job = queue.shift()!;
    worker.workers++;
    const entry: InFlightJob = { job };
    inFlight.set(job.fileId, entry);
    void makeThumb(job)
      .then(async (ok) => {
        if (ok) {
          failedThumbs.delete(job.fileId);
        } else if (await fsp.access(job.path).then(() => true, () => false)) {
          failedThumbs.add(job.fileId);
        }
        entry.done = true;
        entry.job.onDone?.(ok);
      })
      .catch(() => {
        entry.done = true;
        entry.job.onDone?.(false);
      })
      .finally(() => {
        inFlight.delete(job.fileId);
        worker.workers--;
        worker.processed++;
        if (entry.followUp) {
          queue.push(entry.followUp);
          worker.total++;
        } else {
          active.delete(job.fileId);
        }
        pump();
        for (const resolve of capacityWaiters.splice(0)) resolve();
        notifyDrain();
      });
  }
}

/** Every cached thumbnail on disk (sharded, plus any legacy flat leftovers). */
async function listThumbs(): Promise<{ id: string; file: string }[]> {
  const out: { id: string; file: string }[] = [];
  const entries = await fsp.readdir(paths.thumbnails, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (e.isFile() && /^[0-9a-f]{64}\.webp$/.test(e.name)) {
      out.push({ id: e.name.slice(0, -5), file: path.join(paths.thumbnails, e.name) });
    } else if (e.isDirectory() && /^[0-9a-f]{2}$/.test(e.name)) {
      const dir = path.join(paths.thumbnails, e.name);
      for (const n of await fsp.readdir(dir).catch(() => [] as string[])) {
        if (/^[0-9a-f]{64}\.webp$/.test(n)) out.push({ id: n.slice(0, -5), file: path.join(dir, n) });
      }
    }
  }
  return out;
}

/** Delete cached thumbnails with no matching File row. Returns count removed. */
export async function purgeOrphanThumbs(): Promise<number> {
  const thumbs = await listThumbs();
  if (thumbs.length === 0) return 0;
  const keep = new Set((await db.file.findMany({ select: { hash: true } })).map((f) => f.hash));
  let n = 0;
  for (const t of thumbs) {
    if (!keep.has(t.id)) {
      await fsp.rm(t.file, { force: true });
      n++;
    }
  }
  return n;
}

async function ensureShardDir(fileId: string): Promise<string> {
  const dir = shardDir(fileId);
  if (!createdDirs.has(dir)) {
    await fsp.mkdir(dir, { recursive: true });
    createdDirs.add(dir);
  }
  return dir;
}

async function makeThumb(job: ThumbJob): Promise<boolean> {
  if (!job.force && hasThumb(job.fileId)) return true;
  const sharp = await getSharp();
  let input = job.path;
  let tmp: string | null = null;
  const finalOut = thumbPath(job.fileId);
  const tmpOut = finalOut + ".tmp";
  try {
    if (job.mediaType === "video") {
      tmp = path.join(os.tmpdir(), `refr-thumb-${job.fileId}.png`);
      if (!(await extractFrame(job.path, tmp, job.duration))) return false;
      input = tmp;
    }
    const dir = await ensureShardDir(job.fileId);
    if (job.force) {
      const writeForced = () =>
        sharp(input)
          .autoOrient()
          .resize(512, 512, { fit: "inside", withoutEnlargement: true })
          .webp({ quality: 80, effort: 3 })
          .toFile(tmpOut);
      try {
        await writeForced();
      } catch (err) {
        if (!fs.existsSync(dir)) {
          createdDirs.delete(dir);
          await ensureShardDir(job.fileId);
          await writeForced();
        } else {
          throw err;
        }
      }
      await fsp.rename(tmpOut, finalOut);
      // Derived dHash and embeddings were built from the old thumbnail; clear them
      // so the drain hooks recompute them from the regenerated file.
      const intId = await resolveFileId(job.fileId);
      if (intId !== null) {
        await db.fileMeta.updateMany({ where: { fileId: intId }, data: { dhash: null } }).catch(() => undefined);
        await db.fileEmbedding.deleteMany({ where: { fileId: intId } }).catch(() => undefined);
        await db.fileColor.deleteMany({ where: { fileId: intId } }).catch(() => undefined);
      }
      const { removeColorsFromIndex } = await import("./colors");
      removeColorsFromIndex([job.fileId]);
      return true;
    }

    // Single-decode pass: produce WebP thumbnail + 9×8 grayscale dHash + 64×64 RGB colors
    // from one decoded/resized sharp pipeline so post-scan passes don't re-decode every WebP.
    const runSingleDecode = async () => {
      const base = sharp(input)
        .autoOrient()
        .resize(512, 512, { fit: "inside", withoutEnlargement: true });
      const webpWrite = base.clone().webp({ quality: 80, effort: 3 }).toFile(tmpOut);
      const dhashRead =
        job.mediaType === "image"
          ? base.clone().grayscale().resize(9, 8, { fit: "fill" }).raw().toBuffer().catch(() => null)
          : Promise.resolve(null);
      const colorRead = base
        .clone()
        .resize(64, 64, { fit: "inside" })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })
        .catch(() => null);
      return Promise.all([webpWrite, dhashRead, colorRead]);
    };

    let dhashPx: Buffer | null;
    let colorRaw: { data: Buffer; info: { channels: number } } | null;
    try {
      [, dhashPx, colorRaw] = await runSingleDecode();
    } catch (err) {
      if (!fs.existsSync(dir)) {
        createdDirs.delete(dir);
        await ensureShardDir(job.fileId);
        [, dhashPx, colorRaw] = await runSingleDecode();
      } else {
        throw err;
      }
    }
    await fsp.rename(tmpOut, finalOut);

    const derived: DerivedMeta = { fileId: job.fileId };
    if (dhashPx && dhashPx.length >= 72) {
      const { dhashFromGrayscale9x8 } = await import("./duplicates");
      derived.dhash = dhashFromGrayscale9x8(dhashPx);
    }
    if (colorRaw && colorRaw.data.length > 0) {
      const { quantizeFromRawRgb } = await import("./colors");
      const swatches = quantizeFromRawRgb(colorRaw.data, colorRaw.info.channels);
      if (swatches.length > 0) derived.swatches = swatches;
    }
    if (derived.dhash !== undefined || derived.swatches) {
      pendingDerived.push(derived);
      if (pendingDerived.length >= DERIVED_FLUSH_BATCH) scheduleDerivedFlush();
    }
    return true;
  } catch {
    await fsp.rm(tmpOut, { force: true }).catch(() => undefined);
    return false;
  } finally {
    if (tmp) await fsp.rm(tmp, { force: true }).catch(() => undefined);
  }
}

async function extractFrame(videoPath: string, out: string, knownDuration?: number | null): Promise<boolean> {
  // seek to 10% of duration (reuse pre-probed duration when available), fall back to 0
  let seek = "0";
  if (knownDuration != null && Number.isFinite(knownDuration) && knownDuration > 0) {
    seek = String(knownDuration * 0.1);
  } else {
    try {
      const { stdout } = await execFileP(
        "ffprobe",
        ["-v", "quiet", "-print_format", "json", "-show_format", videoPath],
        { timeout: FFPROBE_TIMEOUT_MS },
      );
      const d = parseFloat((JSON.parse(stdout) as { format?: { duration?: string } }).format?.duration ?? "0");
      if (Number.isFinite(d) && d > 0) seek = String(d * 0.1);
    } catch {
      /* ffprobe missing or timed out — try seek 0 */
    }
  }
  const scaleFilter = "scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease";
  for (const ss of [seek, "0"]) {
    try {
      await execFileP(
        "ffmpeg",
        ["-y", "-ss", ss, "-i", videoPath, "-frames:v", "1", "-vf", scaleFilter, out],
        { timeout: FFMPEG_TIMEOUT_MS },
      );
      if (fs.existsSync(out) && fs.statSync(out).size > 0) return true;
    } catch {
      // try next seek
    }
  }
  return false;
}
