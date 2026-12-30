import "server-only";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type sharp from "sharp";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { db } from "refr/server/db";
import { forEachConcurrent, mapConcurrent } from "refr/lib/concurrency";
import { parseExif, type ExifInfo } from "./exif";
import * as config from "./config";
import {
  beginThumbBatch,
  deleteThumb,
  endThumbBatch,
  enqueueThumbs,
  registerOnThumbDrain,
  repairRotatedThumbs,
  thumbPath,
  type ThumbJob,
} from "./thumbs";
import { enqueueEmbeddings } from "./ml";
import { applyFolderImplicationsForPaths } from "./tags";
import { canonicalExtFromPath } from "./fileIds";

const execFileP = promisify(execFile);
const FFPROBE_TIMEOUT_MS = 30_000;
const DELETE_CHUNK = 500;
const STAT_CONCURRENCY = 64;
const WALK_CONCURRENCY = 16;
const HASH_CONCURRENCY = Math.max(2, Math.min(os.cpus().length, 8));
const PROBE_CONCURRENCY = Math.max(2, Math.min(os.cpus().length, 8));
const INGEST_BATCH = 128;
const INLINE_READ_MAX_BYTES = 16 * 1024 * 1024;
const STREAM_HWM = 256 * 1024;

let sharpPromise: Promise<typeof sharp> | null = null;
function getSharp() {
  return (sharpPromise ??= import("sharp").then((m) => m.default));
}

export const EXTENSIONS: Record<string, "image" | "video"> = Object.assign(
  Object.create(null) as Record<string, "image" | "video">,
  {
    jpg: "image", jpeg: "image", png: "image", gif: "image", webp: "image",
    avif: "image", bmp: "image", tiff: "image", svg: "image",
    mp4: "video", webm: "video", mkv: "video", mov: "video", avi: "video",
  },
);

function mediaTypeForExt(ext: string): "image" | "video" | undefined {
  return Object.hasOwn(EXTENSIONS, ext) ? EXTENSIONS[ext] : undefined;
}

function rootPrefix(root: string): string {
  return root.endsWith(path.sep) ? root : root + path.sep;
}

export type ScanProgress = {
  running: boolean;
  cancelling: boolean;
  phase: string;
  processed: number;
  total: number;
};

// Instrumentation and request handlers must share both the guard and progress.
const globalForScan = globalThis as typeof globalThis & {
  refrScan?: {
    running: Promise<void> | null;
    controller?: AbortController | null;
    progress: ScanProgress;
  };
};
const scan = globalForScan.refrScan ??= {
  running: null,
  controller: null,
  progress: { running: false, cancelling: false, phase: "", processed: 0, total: 0 },
};
const progress = scan.progress;
progress.cancelling ??= false;
export function scanStatus(): ScanProgress {
  return { ...progress };
}

/** Request cancellation of an in-flight scan. Safe no-op when idle. */
export function cancelScan(): ScanProgress {
  if (scan.running && scan.controller && !scan.controller.signal.aborted) {
    progress.cancelling = true;
    progress.phase = "cancelling";
    scan.controller.abort();
  }
  return scanStatus();
}

/** Walk a library tree with bounded concurrent `readdir` calls, yielding media
 *  file paths grouped per directory for filesystem locality and bounded memory. */
async function* walkBatched(
  root: string,
  concurrency = WALK_CONCURRENCY,
  signal?: AbortSignal,
): AsyncGenerator<string[]> {
  const dirs: string[] = [root];
  while (dirs.length > 0 && !signal?.aborted) {
    const batch = dirs.splice(0, concurrency);
    const results = await Promise.all(
      batch.map(async (dir) => {
        if (signal?.aborted) return { subdirs: [] as string[], files: [] as string[] };
        let entries: fs.Dirent[];
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          return { subdirs: [] as string[], files: [] as string[] };
        }
        const subdirs: string[] = [];
        const files: string[] = [];
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            subdirs.push(full);
          } else if (e.isFile()) {
            const ext = path.extname(e.name).slice(1).toLowerCase();
            if (mediaTypeForExt(ext)) files.push(full);
          }
        }
        return { subdirs, files };
      }),
    );
    if (signal?.aborted) return;
    for (const r of results) {
      for (const s of r.subdirs) dirs.push(s);
      if (r.files.length > 0) yield r.files;
    }
  }
}

async function hashFile(filePath: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new Error("aborted");
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath, { highWaterMark: STREAM_HWM });
    const onAbort = () => {
      stream.destroy(new Error("aborted"));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => {
      cleanup();
      resolve(hash.digest("hex"));
    });
    stream.on("error", (err) => {
      cleanup();
      reject(err);
    });
  });
}

/** Display dimensions for a rotated video stream (phone videos are coded
 *  landscape + rotated via display matrix). 90/270 swap; 0/180 and free-form
 *  angles don't. */
export function displayDims(
  width: number | undefined,
  height: number | undefined,
  rot: number | undefined,
): { width: number | undefined; height: number | undefined } {
  const swap = rot != null && Math.abs(rot % 180) === 90;
  return { width: swap ? height : width, height: swap ? width : height };
}

type ProbeResult = {
  width?: number;
  height?: number;
  duration?: number;
  exif?: ExifInfo;
};

async function probeImageInput(input: string | Buffer): Promise<ProbeResult> {
  try {
    const sharp = await getSharp();
    const meta = await sharp(input).metadata();
    return {
      width: meta.autoOrient.width,
      height: meta.autoOrient.height,
      exif: parseExif(meta.exif),
    };
  } catch {
    return {};
  }
}

async function probe(filePath: string, mediaType: "image" | "video", signal?: AbortSignal): Promise<ProbeResult> {
  if (signal?.aborted) return {};
  if (mediaType === "image") {
    return probeImageInput(filePath);
  }
  try {
    const { stdout } = await execFileP(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { timeout: FFPROBE_TIMEOUT_MS, signal },
    );
    const data = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: {
        codec_type?: string;
        width?: number;
        height?: number;
        tags?: { rotate?: string };
        side_data_list?: { rotation?: number }[];
      }[];
    };
    const vs = data.streams?.find((s) => s.codec_type === "video");
    const rawDuration = data.format?.duration ? parseFloat(data.format.duration) : NaN;
    const duration = Number.isFinite(rawDuration) ? rawDuration : undefined;
    // ffprobe ≥7 applies rotation to width/height (and omits the side data);
    // older versions report coded dims + the rotation — handle both, prefer
    // display orientation.
    const rawRot = vs?.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation
      ?? (vs?.tags?.rotate ? parseFloat(vs.tags.rotate) : NaN);
    const rot = Number.isFinite(rawRot) ? rawRot : undefined;
    return { ...displayDims(vs?.width, vs?.height, rot), duration };
  } catch {
    return {}; // ffprobe missing, timed out, or failed — index anyway
  }
}

/** Single-flight scan trigger. Returns the in-flight promise if already running. */
export function scanNow(): Promise<void> {
  scan.running ??= runScan().finally(() => {
    scan.running = null;
  });
  return scan.running;
}

type PendingItem = {
  path: string;
  size?: number;
  mtime?: Date;
  existingPath: { id: number; fileId: number; fileHash: string } | null;
};

type PreparedItem = {
  path: string;
  size: number;
  mtime: Date;
  mediaType: "image" | "video";
  hash: string;
  probed?: ProbeResult;
  existingPath: { id: number; fileId: number; fileHash: string } | null;
};

type IngestContext = {
  knownFileIds: Set<string>;
  touchedFiles: Set<number>;
  addedPaths: { fileId: string; path: string }[];
  enqueueThumbJobs: (jobs: ThumbJob[]) => void;
};

async function prepareItem(
  item: PendingItem,
  knownFileIds: Set<string>,
  signal?: AbortSignal,
): Promise<PreparedItem | null> {
  if (signal?.aborted) return null;
  const ext = path.extname(item.path).slice(1).toLowerCase();
  const mediaType = mediaTypeForExt(ext);
  if (!mediaType) return null;

  let size = item.size;
  let mtime = item.mtime;
  if (size === undefined || mtime === undefined) {
    const st = await fsp.stat(item.path).catch(() => null);
    if (!st || signal?.aborted) return null; // vanished between readdir and stat
    size = st.size;
    mtime = st.mtime;
  }

  try {
    if (mediaType === "image" && size <= INLINE_READ_MAX_BYTES) {
      // Single read: compute SHA-256 and parse image header/EXIF from the same buffer.
      const buf = await fsp.readFile(item.path);
      if (signal?.aborted) return null;
      const hash = crypto.createHash("sha256").update(buf).digest("hex");
      const probed = knownFileIds.has(hash) ? undefined : await probeImageInput(buf);
      return { path: item.path, size, mtime, mediaType, hash, probed, existingPath: item.existingPath };
    }
    const hash = await hashFile(item.path, signal);
    if (signal?.aborted) return null;
    const probed = knownFileIds.has(hash) ? undefined : await probe(item.path, mediaType, signal);
    return { path: item.path, size, mtime, mediaType, hash, probed, existingPath: item.existingPath };
  } catch {
    return null; // unreadable or aborted
  }
}

async function ingestBatch(items: PendingItem[], ctx: IngestContext, signal: AbortSignal): Promise<void> {
  if (items.length === 0 || signal.aborted) return;
  const prepared: PreparedItem[] = [];
  await forEachConcurrent(
    items,
    HASH_CONCURRENCY,
    async (item) => {
      const res = await prepareItem(item, ctx.knownFileIds, signal);
      if (res) prepared.push(res);
    },
    signal,
  );
  if (prepared.length === 0 || signal.aborted) return;

  const uniqueHashes = [...new Set(prepared.map((p) => p.hash))];
  const existingRows = await db.file.findMany({
    where: { hash: { in: uniqueHashes } },
    select: { id: true, hash: true, duration: true },
  });
  const existingMap = new Map(existingRows.map((r) => [r.hash, r]));

  // Defensive fallback: if a hash was in knownFileIds (so probing was skipped)
  // yet vanished from File concurrently, probe it now before writing.
  const needProbe = prepared.filter((p) => !existingMap.has(p.hash) && p.probed === undefined);
  if (needProbe.length > 0) {
    await forEachConcurrent(
      needProbe,
      PROBE_CONCURRENCY,
      async (p) => {
        p.probed = await probe(p.path, p.mediaType, signal);
      },
      signal,
    );
  }
  if (signal.aborted) return;

  // Group brand-new File rows by hash (deduping identical content in the same batch
  // and setting File.mtime to the max mtime across all paths for that hash).
  const newFiles = new Map<
    string,
    {
      hash: string;
      size: bigint;
      mtime: Date;
      mediaType: "image" | "video";
      ext: string | null;
      width?: number;
      height?: number;
      duration?: number;
      exif?: ExifInfo;
      samplePath: string;
    }
  >();
  for (const p of prepared) {
    if (existingMap.has(p.hash)) continue;
    const pExt = canonicalExtFromPath(p.path);
    const prev = newFiles.get(p.hash);
    if (!prev) {
      newFiles.set(p.hash, {
        hash: p.hash,
        size: BigInt(p.size),
        mtime: p.mtime,
        mediaType: p.mediaType,
        ext: pExt,
        width: p.probed?.width,
        height: p.probed?.height,
        duration: p.probed?.duration,
        exif: p.probed?.exif,
        samplePath: p.path,
      });
    } else {
      if (p.mtime > prev.mtime) prev.mtime = p.mtime;
      if (pExt === "gif" || (prev.ext === null && pExt !== null)) prev.ext = pExt;
      if (prev.width === undefined && p.probed?.width !== undefined) {
        prev.width = p.probed.width;
        prev.height = p.probed.height;
      }
      if (prev.duration === undefined && p.probed?.duration !== undefined) {
        prev.duration = p.probed.duration;
      }
      if (prev.exif === undefined && p.probed?.exif !== undefined) {
        prev.exif = p.probed.exif;
      }
    }
  }

  // Deduplicate FilePath upserts by path (last entry wins).
  const pathUpserts = new Map<string, { path: string; fileHash: string; size: bigint; mtimeMs: number }>();
  for (const p of prepared) {
    pathUpserts.set(p.path, {
      path: p.path,
      fileHash: p.hash,
      size: BigInt(p.size),
      mtimeMs: p.mtime.getTime(),
    });
  }

  const newFileRows = [...newFiles.values()];
  const exifRows = newFileRows.filter((f) => f.exif !== undefined);
  const pathRows = [...pathUpserts.values()];

  const hashToInt = new Map<string, number>();
  for (const [h, r] of existingMap) hashToInt.set(h, r.id);

  await db.$transaction(
    async (tx) => {
      if (newFileRows.length > 0) {
        await tx.file.createMany({
          data: newFileRows.map((f) => ({
            hash: f.hash,
            size: f.size,
            mtime: f.mtime,
            mediaType: f.mediaType,
            ext: f.ext,
            width: f.width,
            height: f.height,
            duration: f.duration,
          })),
        });
        const newHashes = newFileRows.map((f) => f.hash);
        const created = await tx.file.findMany({
          where: { hash: { in: newHashes } },
          select: { id: true, hash: true },
        });
        for (const r of created) hashToInt.set(r.hash, r.id);
      }
      if (exifRows.length > 0) {
        const placeholders = exifRows.map(() => "(?, ?, ?, 1)").join(",");
        await tx.$executeRawUnsafe(
          `INSERT INTO FileMeta (fileId, takenAt, camera, exifChecked) VALUES ${placeholders}
           ON CONFLICT (fileId) DO UPDATE SET takenAt = excluded.takenAt, camera = excluded.camera, exifChecked = 1`,
          ...exifRows.flatMap((f) => [
            hashToInt.get(f.hash)!,
            f.exif?.takenAt ? f.exif.takenAt.getTime() : null,
            f.exif?.camera ?? null,
          ]),
        );
      }
      if (pathRows.length > 0) {
        const placeholders = pathRows.map(() => "(?, ?, ?, ?)").join(",");
        await tx.$executeRawUnsafe(
          `INSERT INTO FilePath (path, fileId, size, mtime) VALUES ${placeholders}
           ON CONFLICT (path) DO UPDATE SET fileId = excluded.fileId, size = excluded.size, mtime = excluded.mtime`,
          ...pathRows.flatMap((r) => [r.path, hashToInt.get(r.fileHash)!, r.size, r.mtimeMs]),
        );
      }
    },
    { timeout: 30_000 },
  );

  // Bookkeeping + pipelined thumbnail enqueueing.
  const thumbJobs: ThumbJob[] = [];
  for (const f of newFileRows) {
    ctx.knownFileIds.add(f.hash);
    thumbJobs.push({
      fileId: f.hash,
      mediaType: f.mediaType,
      path: f.samplePath,
      duration: f.duration,
    });
  }

  const reattachedCandidates = new Map<string, { fileId: string; mediaType: "image" | "video"; path: string; duration: number | null }>();
  for (const p of prepared) {
    const existing = existingMap.get(p.hash);
    if (existing) {
      ctx.touchedFiles.add(existing.id);
      if (!reattachedCandidates.has(p.hash)) {
        reattachedCandidates.set(p.hash, {
          fileId: p.hash,
          mediaType: p.mediaType,
          path: p.path,
          duration: existing.duration ?? null,
        });
      }
    }
    if (p.existingPath !== null) {
      if (p.existingPath.fileHash !== p.hash) {
        ctx.touchedFiles.add(p.existingPath.fileId);
        ctx.addedPaths.push({ fileId: p.hash, path: p.path });
      }
    } else {
      ctx.addedPaths.push({ fileId: p.hash, path: p.path });
    }
  }

  if (reattachedCandidates.size > 0) {
    const missingReattached = await mapConcurrent(
      [...reattachedCandidates.values()],
      STAT_CONCURRENCY,
      async (c) => {
        const exists = await fsp.access(thumbPath(c.fileId)).then(() => true, () => false);
        return exists ? null : c;
      },
    );
    for (const c of missingReattached) {
      if (c) thumbJobs.push(c);
    }
  }

  if (thumbJobs.length > 0) ctx.enqueueThumbJobs(thumbJobs);
  progress.processed += prepared.length;
}

async function runScan() {
  const controller = new AbortController();
  const { signal } = controller;
  scan.controller = controller;
  progress.running = true;
  progress.cancelling = false;
  progress.processed = 0;
  progress.total = 0;
  progress.phase = "scanning";
  const touchedFiles = new Set<number>();
  const addedPaths: { fileId: string; path: string }[] = [];
  let thumbLeaseHeld = false;

  // Ensure new files get embeddings once the thumbnail queue drains
  // (without clobbering boot's dHash/color hooks).
  registerOnThumbDrain("embeddings", () => {
    void enqueueEmbeddings();
  });

  const enqueueThumbJobs = (jobs: ThumbJob[]) => {
    if (jobs.length === 0) return;
    if (!thumbLeaseHeld) {
      beginThumbBatch();
      thumbLeaseHeld = true;
    }
    enqueueThumbs(jobs);
  };

  try {
    const allLibraries = config.libraryRoots();
    // A missing/unreadable/empty root is far more likely an unmounted share
    // than a deliberately emptied library — leave its paths alone this scan
    // instead of orphaning every file (and exposing their tags to a purge).
    // ponytail: a library emptied on purpose keeps stale paths until removed from settings.
    const unavailable = new Set<string>();
    await Promise.all(
      allLibraries.map(async (lib) => {
        const entries = await fsp.readdir(lib).catch(() => null);
        if (!entries?.length) {
          unavailable.add(lib);
          console.warn(`[scan] library unavailable or empty, skipping: ${lib}`);
        }
      }),
    );
    if (signal.aborted) return;
    const libraries = allLibraries.filter((l) => !unavailable.has(l));
    const unavailableEntries = [...unavailable].map((l) => ({ root: l, prefix: rootPrefix(l) }));
    const inUnavailable = (p: string) =>
      unavailableEntries.length > 0 &&
      unavailableEntries.some((u) => p === u.root || p.startsWith(u.prefix));

    // Pass 1: reconcile known paths concurrently in path-sorted order for dentry/inode locality
    const known = await db.filePath.findMany({
      select: { id: true, fileId: true, path: true, size: true, mtime: true, file: { select: { hash: true } } },
    });
    if (signal.aborted) return;
    const knownPaths = new Set<string>();
    const knownFileIds = new Set<string>();
    const availableKnown: { id: number; fileId: number; fileHash: string; path: string; size: bigint; mtimeMs: number }[] = [];
    for (const k of known) {
      knownPaths.add(k.path);
      knownFileIds.add(k.file.hash);
      if (!inUnavailable(k.path)) {
        availableKnown.push({
          id: k.id,
          fileId: k.fileId,
          fileHash: k.file.hash,
          path: k.path,
          size: k.size,
          mtimeMs: k.mtime.getTime(),
        });
      }
    }
    availableKnown.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const vanishedIds: number[] = [];
    const drifted: PendingItem[] = [];
    await forEachConcurrent(
      availableKnown,
      STAT_CONCURRENCY,
      async (k) => {
        let st: fs.Stats;
        try {
          st = await fsp.stat(k.path);
        } catch (error) {
          // only a definite "gone" unlinks the path; EACCES/EIO etc. may be transient
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") {
            vanishedIds.push(k.id);
            touchedFiles.add(k.fileId);
          }
          return;
        }
        if (BigInt(st.size) !== k.size || st.mtime.getTime() !== k.mtimeMs) {
          drifted.push({
            path: k.path,
            size: st.size,
            mtime: st.mtime,
            existingPath: { id: k.id, fileId: k.fileId, fileHash: k.fileHash },
          });
        }
      },
      signal,
    );
    if (signal.aborted) return;

    for (let i = 0; i < vanishedIds.length; i += DELETE_CHUNK) {
      await db.filePath.deleteMany({ where: { id: { in: vanishedIds.slice(i, i + DELETE_CHUNK) } } });
    }

    const ingestCtx: IngestContext = { knownFileIds, touchedFiles, addedPaths, enqueueThumbJobs };

    // Rehash drifted paths in batches (without re-statting)
    for (let i = 0; i < drifted.length && !signal.aborted; i += INGEST_BATCH) {
      await ingestBatch(drifted.slice(i, i + INGEST_BATCH), ingestCtx, signal);
    }

    // Pass 2: walk libraries concurrently, hash & batch-insert unknown paths
    let pendingUnknown: PendingItem[] = [];
    for (const lib of libraries) {
      if (signal.aborted) break;
      progress.phase = `scanning ${lib}`;
      for await (const files of walkBatched(lib, WALK_CONCURRENCY, signal)) {
        if (signal.aborted) break;
        progress.total += files.length;
        for (const filePath of files) {
          if (knownPaths.has(filePath)) continue; // already statted during reconciliation
          pendingUnknown.push({ path: filePath, existingPath: null });
          if (pendingUnknown.length >= INGEST_BATCH) {
            const batch = pendingUnknown;
            pendingUnknown = [];
            await ingestBatch(batch, ingestCtx, signal);
            if (signal.aborted) break;
          }
        }
        if (signal.aborted) break;
      }
    }
    if (pendingUnknown.length > 0 && !signal.aborted) {
      await ingestBatch(pendingUnknown, ingestCtx, signal);
    }

    // Pass 2.5: re-probe files whose probe failed at creation (file unreadable
    // or still copying then) — without this, null dims persist forever and
    // their tiles render wrong. Usually an empty set.
    if (!signal.aborted) {
      progress.phase = "re-probing";
      const dimless = await db.file.findMany({
        where: { OR: [{ width: null }, { height: null }] },
        select: { id: true, mediaType: true, paths: { select: { path: true }, take: 1 } },
      });
      const dimlessAvailable = dimless
        .map((f) => ({ id: f.id, mediaType: f.mediaType as "image" | "video", path: f.paths[0]?.path }))
        .filter((f): f is { id: number; mediaType: "image" | "video"; path: string } =>
          Boolean(f.path && !inUnavailable(f.path)),
        );
      if (dimlessAvailable.length > 0 && !signal.aborted) {
        const reprobed: { id: number; probed: ProbeResult }[] = [];
        await forEachConcurrent(
          dimlessAvailable,
          PROBE_CONCURRENCY,
          async (f) => {
            const probed = await probe(f.path, f.mediaType, signal);
            if (signal.aborted) return;
            if (probed.width == null && probed.height == null && probed.duration === undefined) return;
            reprobed.push({ id: f.id, probed });
          },
          signal,
        );
        for (let i = 0; i < reprobed.length && !signal.aborted; i += INGEST_BATCH) {
          const chunk = reprobed.slice(i, i + INGEST_BATCH);
          await db.$transaction(
            chunk.map(({ id, probed }) =>
              db.file.update({
                where: { id },
                data: {
                  width: probed.width,
                  height: probed.height,
                  duration: probed.duration,
                },
              }),
            ),
          );
        }
      }
    }

    // Pass 2.6: read EXIF (date taken, camera) for images indexed before it was
    // recorded. Once per file (FileMeta.exifChecked), keyset-paged, resumable.
    if (!signal.aborted) {
      progress.phase = "reading photo metadata";
      for (let after = 0; !signal.aborted;) {
        const rows = await db.$queryRawUnsafe<{ id: number | bigint; width: number | null; height: number | null; path: string | null }[]>(
          `SELECT f.id, f.width, f.height, (SELECT MIN(p.path) FROM FilePath p WHERE p.fileId = f.id) AS path
           FROM File f LEFT JOIN FileMeta m ON m.fileId = f.id
           WHERE f.mediaType = 'image' AND COALESCE(m.exifChecked, 0) = 0 AND f.id > ?
           ORDER BY f.id LIMIT 200`,
          after,
        );
        if (rows.length === 0 || signal.aborted) break;
        after = Number(rows[rows.length - 1]!.id);
        const eligible = rows
          .filter((r): r is { id: number | bigint; width: number | null; height: number | null; path: string } =>
            Boolean(r.path && !inUnavailable(r.path)),
          )
          .map((r) => ({ ...r, id: Number(r.id) }));
        if (eligible.length === 0) continue;
        const probedPage: { r: (typeof eligible)[number]; probed: ProbeResult }[] = [];
        await forEachConcurrent(
          eligible,
          PROBE_CONCURRENCY,
          async (r) => {
            const probed = await probe(r.path, "image", signal);
            if (!signal.aborted) probedPage.push({ r, probed });
          },
          signal,
        );
        if (signal.aborted) break;
        const dimUpdates: { id: number; width: number; height: number }[] = [];
        const exifUpdates: { id: number; exif: ExifInfo }[] = [];
        for (const { r, probed } of probedPage) {
          if (probed.width != null && probed.height != null && (r.width !== probed.width || r.height !== probed.height)) {
            dimUpdates.push({ id: r.id, width: probed.width, height: probed.height });
          }
          // Only mark exifChecked when sharp successfully read the image; transient
          // read errors return `{}` without `exif` so they will be retried next scan.
          if (probed.exif !== undefined) {
            exifUpdates.push({ id: r.id, exif: probed.exif });
          }
        }
        if (dimUpdates.length > 0 || exifUpdates.length > 0) {
          await db.$transaction(
            async (tx) => {
              for (const u of dimUpdates) {
                await tx.file.update({ where: { id: u.id }, data: { width: u.width, height: u.height } });
              }
              if (exifUpdates.length > 0) {
                const placeholders = exifUpdates.map(() => "(?, ?, ?, 1)").join(",");
                await tx.$executeRawUnsafe(
                  `INSERT INTO FileMeta (fileId, takenAt, camera, exifChecked) VALUES ${placeholders}
                   ON CONFLICT (fileId) DO UPDATE SET takenAt = excluded.takenAt, camera = excluded.camera, exifChecked = 1`,
                  ...exifUpdates.flatMap((u) => [
                    u.id,
                    u.exif.takenAt ? u.exif.takenAt.getTime() : null,
                    u.exif.camera ?? null,
                  ]),
                );
              }
            },
            { timeout: 30_000 },
          );
        }
      }
    }

    // Pass 3: update File.mtime = max mtime across current paths (only pre-existing
    // files that gained/lost/repointed a path — runs even after cancel so already-committed
    // path changes keep File.mtime accurate).
    if (!signal.aborted) progress.phase = "finalizing";
    if (touchedFiles.size > 0) {
      const ids = [...touchedFiles];
      for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
        const chunk = ids.slice(i, i + DELETE_CHUNK);
        const placeholders = chunk.map(() => "?").join(",");
        await db.$executeRawUnsafe(
          `UPDATE File
           SET mtime = (SELECT MAX(fp.mtime) FROM FilePath fp WHERE fp.fileId = File.id),
               ext = COALESCE(
                 (SELECT CASE
                    WHEN MAX(CASE WHEN lower(fp.path) LIKE '%.gif' THEN 1 ELSE 0 END) = 1 THEN 'gif'
                    WHEN lower(MIN(fp.path)) LIKE '%.jpg' OR lower(MIN(fp.path)) LIKE '%.jpeg' THEN 'jpg'
                    WHEN lower(MIN(fp.path)) LIKE '%.png' THEN 'png'
                    WHEN lower(MIN(fp.path)) LIKE '%.webp' THEN 'webp'
                    WHEN lower(MIN(fp.path)) LIKE '%.avif' THEN 'avif'
                    WHEN lower(MIN(fp.path)) LIKE '%.bmp' THEN 'bmp'
                    WHEN lower(MIN(fp.path)) LIKE '%.tiff' OR lower(MIN(fp.path)) LIKE '%.tif' THEN 'tiff'
                    WHEN lower(MIN(fp.path)) LIKE '%.svg' THEN 'svg'
                    WHEN lower(MIN(fp.path)) LIKE '%.mp4' THEN 'mp4'
                    WHEN lower(MIN(fp.path)) LIKE '%.webm' THEN 'webm'
                    WHEN lower(MIN(fp.path)) LIKE '%.mkv' THEN 'mkv'
                    WHEN lower(MIN(fp.path)) LIKE '%.mov' THEN 'mov'
                    WHEN lower(MIN(fp.path)) LIKE '%.avi' THEN 'avi'
                    ELSE NULL
                  END FROM FilePath fp WHERE fp.fileId = File.id),
                 ext
               )
           WHERE id IN (${placeholders})
             AND EXISTS (SELECT 1 FROM FilePath fp WHERE fp.fileId = File.id)`,
          ...chunk,
        );
      }
    }

    if (addedPaths.length > 0) {
      if (!signal.aborted) progress.phase = "applying tag rules";
      await applyFolderImplicationsForPaths(addedPaths);
    }

    if (thumbLeaseHeld) {
      thumbLeaseHeld = false;
      endThumbBatch();
    }
    if (!signal.aborted) {
      void repairRotatedThumbs().catch((e) => console.error("[thumbs] orientation repair failed:", e));
      await enqueueEmbeddings(); // no-op when ML disabled or thumbs still draining
    }
  } finally {
    if (thumbLeaseHeld) {
      thumbLeaseHeld = false;
      endThumbBatch();
    }
    if (scan.controller === controller) scan.controller = null;
    progress.running = false;
    progress.cancelling = false;
    progress.phase = "";
  }
}

async function deleteFilesAndThumbs(items: { id: number; hash: string }[]): Promise<number> {
  // Delete DB rows in SQLite-safe chunks BEFORE removing thumbnails on disk,
  // so a DB failure never leaves rows without thumbnails.
  for (let i = 0; i < items.length; i += DELETE_CHUNK) {
    const chunk = items.slice(i, i + DELETE_CHUNK);
    await db.file.deleteMany({ where: { id: { in: chunk.map((c) => c.id) } } });
    const hashes = chunk.map((c) => c.hash);
    const { removeColorsFromIndex } = await import("./colors");
    removeColorsFromIndex(hashes);
    for (const hash of hashes) deleteThumb(hash);
  }
  return items.length;
}

/** Purge: delete File rows with zero paths (+ their thumbnails). Returns count deleted. */
export async function purgeOrphans(): Promise<number> {
  const orphans = await db.$queryRawUnsafe<{ id: number | bigint; hash: string }[]>(
    `SELECT f.id, f.hash FROM File f WHERE NOT EXISTS (SELECT 1 FROM FilePath fp WHERE fp.fileId = f.id)`,
  );
  return deleteFilesAndThumbs(orphans.map((o) => ({ id: Number(o.id), hash: o.hash })));
}

export async function countOrphans(): Promise<number> {
  const rows = await db.$queryRawUnsafe<{ c: bigint | number }[]>(
    `SELECT COUNT(*) AS c FROM File f WHERE NOT EXISTS (SELECT 1 FROM FilePath fp WHERE fp.fileId = f.id)`,
  );
  return Number(rows[0]?.c ?? 0);
}

/** SQL WHERE matching files with no path under any configured library (index-only via FilePath(fileId, path)). */
function externalWhereSql(): { text: string; params: string[] } {
  const prefixes = config.libraryRoots().map(rootPrefix);
  if (prefixes.length === 0) return { text: "1=1", params: [] };
  const branches: string[] = [];
  const params: string[] = [];
  for (const lo of prefixes) {
    const hi = lo.slice(0, -1) + String.fromCharCode(lo.charCodeAt(lo.length - 1) + 1);
    branches.push(`(fp.path >= ? AND fp.path < ?)`);
    params.push(lo, hi);
  }
  return {
    text: `NOT EXISTS (SELECT 1 FROM FilePath fp WHERE fp.fileId = f.id AND (${branches.join(" OR ")}))`,
    params,
  };
}

/** Files with no path under any configured library (e.g. after removing a library). */
async function externalFiles(): Promise<{ id: number; hash: string }[]> {
  const where = externalWhereSql();
  const rows = await db.$queryRawUnsafe<{ id: number | bigint; hash: string }[]>(
    `SELECT f.id, f.hash FROM File f WHERE ${where.text}`,
    ...where.params,
  );
  return rows.map((r) => ({ id: Number(r.id), hash: r.hash }));
}

export async function purgeExternal(): Promise<number> {
  const doomed = await externalFiles();
  return deleteFilesAndThumbs(doomed);
}

export async function countExternal(): Promise<number> {
  const where = externalWhereSql();
  const rows = await db.$queryRawUnsafe<{ c: bigint | number }[]>(
    `SELECT COUNT(*) AS c FROM File f WHERE ${where.text}`,
    ...where.params,
  );
  return Number(rows[0]?.c ?? 0);
}
