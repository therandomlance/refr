import "server-only";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { db } from "refr/server/db";
import { parseExif, type ExifInfo } from "./exif";
import * as config from "./config";
import { catchUpMissingThumbs, deleteThumb, registerOnThumbDrain, repairRotatedThumbs } from "./thumbs";
import { enqueueEmbeddings } from "./ml";
import { applyFolderImplicationsForPaths } from "./tags";

const execFileP = promisify(execFile);
const FFPROBE_TIMEOUT_MS = 30_000;
const DELETE_CHUNK = 500;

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
  phase: string;
  processed: number;
  total: number;
};

// Instrumentation and request handlers must share both the guard and progress.
const globalForScan = globalThis as typeof globalThis & {
  refrScan?: { running: Promise<void> | null; progress: ScanProgress };
};
const scan = globalForScan.refrScan ??= {
  running: null,
  progress: { running: false, phase: "", processed: 0, total: 0 },
};
const progress = scan.progress;
export function scanStatus(): ScanProgress {
  return { ...progress };
}

async function* walk(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return; // unreadable dir — skip
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      yield* walk(full);
    } else if (e.isFile()) {
      const ext = path.extname(e.name).slice(1).toLowerCase();
      if (!mediaTypeForExt(ext)) continue;
      yield full;
    }
  }
}

async function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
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

/** Store EXIF date/camera and mark the file checked (so the backfill skips it). */
async function saveExif(fileId: string, exif: ExifInfo) {
  const data = { takenAt: exif.takenAt ?? null, camera: exif.camera ?? null, exifChecked: true };
  await db.fileMeta.upsert({ where: { fileId }, create: { fileId, ...data }, update: data });
}

async function probe(filePath: string, mediaType: "image" | "video") {
  if (mediaType === "image") {
    try {
      const sharp = (await import("sharp")).default;
      const meta = await sharp(filePath).metadata();
      return { width: meta.autoOrient.width, height: meta.autoOrient.height, exif: parseExif(meta.exif) };
    } catch {
      return {};
    }
  }
  try {
    const { stdout } = await execFileP(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { timeout: FFPROBE_TIMEOUT_MS },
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

async function runScan() {
  progress.running = true;
  progress.processed = 0;
  progress.total = 0;
  progress.phase = "scanning";
  const touchedFiles = new Set<string>();
  const addedPaths: { fileId: string; path: string }[] = [];
  try {
    const allLibraries = config.libraryRoots();
    // A missing/unreadable/empty root is far more likely an unmounted share
    // than a deliberately emptied library — leave its paths alone this scan
    // instead of orphaning every file (and exposing their tags to a purge).
    // ponytail: a library emptied on purpose keeps stale paths until removed from settings.
    const unavailable = new Set<string>();
    for (const lib of allLibraries) {
      const entries = await fsp.readdir(lib).catch(() => null);
      if (!entries?.length) {
        unavailable.add(lib);
        console.warn(`[scan] library unavailable or empty, skipping: ${lib}`);
      }
    }
    const libraries = allLibraries.filter((l) => !unavailable.has(l));
    const inUnavailable = (p: string) =>
      [...unavailable].some((l) => p === l || p.startsWith(rootPrefix(l)));

    // Pass 1: reconcile known paths (all libraries at once, batched)
    const known = await db.filePath.findMany({ select: { id: true, fileId: true, path: true, size: true, mtime: true } });
    const rehashQueue = new Map<number, { path: string; fileId: string }>(); // filePathId -> { path, old fileId }
    const knownPaths = new Set<string>();
    for (const k of known) {
      knownPaths.add(k.path);
      if (inUnavailable(k.path)) continue;
      let st: fs.Stats;
      try {
        st = await fsp.stat(k.path);
      } catch (error) {
        // only a definite "gone" unlinks the path; EACCES/EIO etc. may be transient
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          await db.filePath.delete({ where: { id: k.id } });
          touchedFiles.add(k.fileId);
        }
        continue;
      }
      if (BigInt(st.size) !== k.size || st.mtime.getTime() !== k.mtime.getTime()) {
        rehashQueue.set(k.id, { path: k.path, fileId: k.fileId });
      }
    }
    // Rehash drifted paths
    for (const [fpId, entry] of rehashQueue) {
      const st = await fsp.stat(entry.path).catch(() => null);
      if (!st) continue;
      await hashAndAttach({ path: entry.path, size: st.size, mtime: st.mtime }, { id: fpId, fileId: entry.fileId }, touchedFiles, addedPaths);
      progress.processed++;
    }

    // Pass 2: walk libraries, hash unknown paths
    for (const lib of libraries) {
      progress.phase = `scanning ${lib}`;
      for await (const filePath of walk(lib)) {
        progress.total++;
        if (knownPaths.has(filePath)) continue; // already statted during reconciliation
        const st = await fsp.stat(filePath).catch(() => null);
        if (!st) continue; // vanished between readdir and stat
        await hashAndAttach({ path: filePath, size: st.size, mtime: st.mtime }, null, touchedFiles, addedPaths);
        progress.processed++;
      }
    }

    // Pass 2.5: re-probe files whose probe failed at creation (file unreadable
    // or still copying then) — without this, null dims persist forever and
    // their tiles render wrong. Usually an empty set.
    progress.phase = "re-probing";
    const dimless = await db.file.findMany({
      where: { OR: [{ width: null }, { height: null }] },
      select: { id: true, mediaType: true, paths: { select: { path: true }, take: 1 } },
    });
    for (const f of dimless) {
      const p = f.paths[0]?.path;
      if (!p || inUnavailable(p)) continue;
      const probed = await probe(p, f.mediaType as "image" | "video");
      if (probed.width == null && probed.height == null && !("duration" in probed && probed.duration !== undefined)) continue;
      await db.file.update({
        where: { id: f.id },
        data: {
          width: probed.width,
          height: probed.height,
          duration: "duration" in probed ? probed.duration : undefined,
        },
      });
    }

    // Pass 2.6: read EXIF (date taken, camera) for images indexed before it was
    // recorded. Once per file (FileMeta.exifChecked), keyset-paged, resumable.
    progress.phase = "reading photo metadata";
    for (let after = ""; ;) {
      const rows = await db.$queryRawUnsafe<{ id: string; width: number | null; height: number | null; path: string | null }[]>(
        `SELECT f.id, f.width, f.height, (SELECT MIN(p.path) FROM FilePath p WHERE p.fileId = f.id) AS path
         FROM File f LEFT JOIN FileMeta m ON m.fileId = f.id
         WHERE f.mediaType = 'image' AND COALESCE(m.exifChecked, 0) = 0 AND f.id > ?
         ORDER BY f.id LIMIT 200`,
        after,
      );
      if (rows.length === 0) break;
      after = rows[rows.length - 1]!.id;
      for (const r of rows) {
        if (!r.path || inUnavailable(r.path)) continue; // missing/unmounted: retry when it returns
        const probed = await probe(r.path, "image");
        if (probed.width != null && probed.height != null && (r.width !== probed.width || r.height !== probed.height)) {
          await db.file.update({ where: { id: r.id }, data: { width: probed.width, height: probed.height } });
        }
        // Only mark exifChecked when sharp successfully read the image; transient
        // read errors return `{}` without `exif` so they will be retried next scan.
        if ("exif" in probed && probed.exif !== undefined) {
          await saveExif(r.id, probed.exif);
        }
      }
    }

    // Pass 3: update File.mtime = max mtime across current paths (touched files only)
    progress.phase = "finalizing";
    for (const fileId of touchedFiles) {
      const rows = await db.filePath.findMany({ where: { fileId }, select: { mtime: true } });
      if (rows.length === 0) continue;
      const max = rows.reduce((m, r) => (r.mtime > m ? r.mtime : m), rows[0]!.mtime);
      await db.file.update({ where: { id: fileId }, data: { mtime: max } });
    }

    if (addedPaths.length > 0) {
      progress.phase = "applying tag rules";
      await applyFolderImplicationsForPaths(addedPaths);
    }

    enqueueMissingThumbs();
    await enqueueEmbeddings(); // no-op when ML disabled
  } finally {
    progress.running = false;
    progress.phase = "";
  }
}

/**
 * Hash the file at `item.path`, then:
 * - hash unknown → create File (+probe) and attach path
 * - hash known → attach path to that File (repointing from the old File if content changed in place)
 */
async function hashAndAttach(
  item: { path: string; size: number; mtime: Date },
  existingPath: { id: number; fileId: string } | null,
  touched: Set<string>,
  addedPaths: { fileId: string; path: string }[],
) {
  let hash: string;
  try {
    hash = await hashFile(item.path);
  } catch {
    return; // unreadable
  }
  const ext = path.extname(item.path).slice(1).toLowerCase();
  const mediaType = mediaTypeForExt(ext);
  if (!mediaType) return;

  const existing = await db.file.findUnique({ where: { id: hash }, select: { id: true } });
  if (!existing) {
    const probed = await probe(item.path, mediaType);
    await db.file.create({
      data: {
        id: hash,
        size: BigInt(item.size),
        mtime: item.mtime,
        mediaType,
        width: probed.width,
        height: probed.height,
        duration: "duration" in probed ? probed.duration : undefined,
      },
    });
    if ("exif" in probed && probed.exif) await saveExif(hash, probed.exif);
  }
  touched.add(hash);

  const pathData = { size: BigInt(item.size), mtime: item.mtime, fileId: hash };
  if (existingPath !== null) {
    await db.filePath.update({ where: { id: existingPath.id }, data: pathData });
    if (existingPath.fileId !== hash) {
      touched.add(existingPath.fileId); // old file lost a path
      addedPaths.push({ fileId: hash, path: item.path });
    }
  } else {
    await db.filePath.upsert({
      where: { path: item.path },
      create: { path: item.path, ...pathData },
      update: pathData,
    });
    addedPaths.push({ fileId: hash, path: item.path });
  }
}

function enqueueMissingThumbs() {
  // New files get thumbs asynchronously; once the FIFO drains, retry embeddings
  // for any that were skipped for lack of a thumbnail (without clobbering boot's dHash hook).
  registerOnThumbDrain("embeddings", () => { void enqueueEmbeddings(); });
  void catchUpMissingThumbs({ rerun: true }).catch((e) => console.error("[thumbs] catch-up failed:", e));
  void repairRotatedThumbs().catch((e) => console.error("[thumbs] orientation repair failed:", e));
}

async function deleteFilesAndThumbs(ids: string[]): Promise<number> {
  // Delete DB rows in SQLite-safe chunks BEFORE removing thumbnails on disk,
  // so a DB failure never leaves rows without thumbnails.
  for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
    const chunk = ids.slice(i, i + DELETE_CHUNK);
    await db.file.deleteMany({ where: { id: { in: chunk } } });
    const { removeColorsFromIndex } = await import("./colors");
    removeColorsFromIndex(chunk);
    for (const id of chunk) deleteThumb(id);
  }
  return ids.length;
}

/** Purge: delete File rows with zero paths (+ their thumbnails). Returns count deleted. */
export async function purgeOrphans(): Promise<number> {
  const orphans = await db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT f.id FROM File f WHERE NOT EXISTS (SELECT 1 FROM FilePath fp WHERE fp.fileId = f.id)`,
  );
  return deleteFilesAndThumbs(orphans.map((o) => o.id));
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
async function externalFiles(): Promise<{ id: string }[]> {
  const where = externalWhereSql();
  return db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT f.id FROM File f WHERE ${where.text}`,
    ...where.params,
  );
}

export async function purgeExternal(): Promise<number> {
  const doomed = await externalFiles();
  return deleteFilesAndThumbs(doomed.map((d) => d.id));
}

export async function countExternal(): Promise<number> {
  const where = externalWhereSql();
  const rows = await db.$queryRawUnsafe<{ c: bigint | number }[]>(
    `SELECT COUNT(*) AS c FROM File f WHERE ${where.text}`,
    ...where.params,
  );
  return Number(rows[0]?.c ?? 0);
}
