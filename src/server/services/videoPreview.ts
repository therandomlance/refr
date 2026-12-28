import "server-only";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export const PREVIEW_MAX_DIM = 320;
export const PREVIEW_FPS = 12;
export const PREVIEW_DURATION_SEC = 4;
export const PREVIEW_SHORT_THRESHOLD_SEC = 4.5;
export const PREVIEW_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const PREVIEW_MAX_ITEM_BYTES = 2 * 1024 * 1024;
export const PREVIEW_CONCURRENCY = 2;
const PREVIEW_TIMEOUT_MS = 20_000;
const PREVIEW_FAILED_TTL_MS = 5 * 60_000;
const FFMPEG_MISSING_TTL_MS = 5 * 60_000;

export type VideoPreview = {
  data: Buffer;
  contentType: "video/mp4" | "video/webm";
};

type QueuedTask = {
  run: () => Promise<void>;
  aborted: () => boolean;
};

type InFlightPreview = {
  promise: Promise<VideoPreview | null>;
  controller: AbortController;
  waiters: number;
};

type PreviewState = {
  filterVersion?: number;
  cache: Map<string, VideoPreview>;
  cacheBytes: number;
  inFlight: Map<string, InFlightPreview>;
  failed: Map<string, number>;
  ffmpegMissingUntil: number;
  x264Unavailable: boolean;
  running: number;
  queue: QueuedTask[];
};

const FILTER_VERSION = 2;
const globalForPreview = globalThis as typeof globalThis & { refrVideoPreview?: PreviewState };
const state: PreviewState = (globalForPreview.refrVideoPreview ??= {
  filterVersion: FILTER_VERSION,
  cache: new Map(),
  cacheBytes: 0,
  inFlight: new Map(),
  failed: new Map(),
  ffmpegMissingUntil: 0,
  x264Unavailable: false,
  running: 0,
  queue: [],
});
if (state.filterVersion !== FILTER_VERSION) {
  state.failed.clear();
  state.cache.clear();
  state.cacheBytes = 0;
  state.filterVersion = FILTER_VERSION;
}

/**
 * Build a quote-free, expression-comma-free filtergraph compatible with every
 * FFmpeg version (older FFmpeg filtergraph parsers choke on chained single-quoted
 * `min(...)` expressions). Passing the video's stored dimensions prevents upscaling
 * small clips while `force_original_aspect_ratio=decrease` handles any rotation.
 */
export function buildPreviewFilter(width?: number | null, height?: number | null): string {
  const longest =
    width != null && height != null && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
      ? Math.max(width, height)
      : PREVIEW_MAX_DIM;
  const maxBox = Math.max(2, Math.min(PREVIEW_MAX_DIM, Math.round(longest)));
  return `scale=${maxBox}:${maxBox}:force_original_aspect_ratio=decrease:flags=fast_bilinear,scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=${PREVIEW_FPS}`;
}

/**
 * Pick the clip start timestamp in seconds.
 * Short clips (<= 4.5s) start at 0 so brief loops aren't clipped; longer videos
 * start at 10% (clamped so a full preview clip fits), matching static thumbnails.
 */
export function computePreviewSeek(duration?: number | null): number {
  if (duration == null || !Number.isFinite(duration) || duration <= PREVIEW_SHORT_THRESHOLD_SEC) {
    return 0;
  }
  return Math.max(0, Math.min(duration * 0.1, duration - PREVIEW_DURATION_SEC));
}

function getFromCache(fileId: string): VideoPreview | null {
  const hit = state.cache.get(fileId);
  if (!hit) return null;
  // Refresh LRU recency.
  state.cache.delete(fileId);
  state.cache.set(fileId, hit);
  return hit;
}

function putInCache(fileId: string, preview: VideoPreview) {
  if (preview.data.length === 0 || preview.data.length > PREVIEW_MAX_ITEM_BYTES) return;
  const existing = state.cache.get(fileId);
  if (existing) {
    state.cacheBytes -= existing.data.length;
    state.cache.delete(fileId);
  }
  state.cache.set(fileId, preview);
  state.cacheBytes += preview.data.length;
  while (state.cacheBytes > PREVIEW_CACHE_MAX_BYTES && state.cache.size > 0) {
    const oldestKey = state.cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = state.cache.get(oldestKey);
    state.cache.delete(oldestKey);
    if (oldest) state.cacheBytes -= oldest.data.length;
  }
}

function isFailedRecently(fileId: string): boolean {
  const until = state.failed.get(fileId);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  state.failed.delete(fileId);
  return false;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string };
  return e.name === "AbortError" || e.code === "ABORT_ERR";
}

function pumpQueue() {
  while (state.running < PREVIEW_CONCURRENCY && state.queue.length > 0) {
    const next = state.queue.shift()!;
    if (next.aborted()) continue;
    state.running++;
    void next.run().finally(() => {
      state.running--;
      pumpQueue();
    });
  }
}

function scheduleWork<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const task: QueuedTask = {
      aborted: () => signal.aborted,
      run: async () => {
        if (signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        try {
          resolve(await fn());
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      },
    };
    const onAbort = () => {
      const idx = state.queue.indexOf(task);
      if (idx >= 0) {
        state.queue.splice(idx, 1);
        reject(new DOMException("Aborted", "AbortError"));
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    state.queue.push(task);
    pumpQueue();
  });
}

async function runFfmpegPreview(
  videoPath: string,
  seek: number,
  videoFilter: string,
  codec: "libx264" | "libvpx",
  signal: AbortSignal,
): Promise<{ preview: VideoPreview | null; missingFfmpeg?: boolean; missingX264?: boolean }> {
  const ext = codec === "libx264" ? "mp4" : "webm";
  const tmpOut = path.join(os.tmpdir(), `refr-preview-${crypto.randomBytes(8).toString("hex")}.${ext}`);
  const codecArgs =
    codec === "libx264"
      ? [
          "-c:v", "libx264",
          "-profile:v", "main",
          "-level:v", "3.1",
          "-preset", "veryfast",
          "-crf", "30",
          "-maxrate", "500k",
          "-bufsize", "1000k",
          "-pix_fmt", "yuv420p",
          "-movflags", "+faststart",
        ]
      : [
          "-c:v", "libvpx",
          "-crf", "35",
          "-b:v", "500k",
          "-deadline", "realtime",
          "-cpu-used", "5",
          "-pix_fmt", "yuv420p",
        ];

  const args = [
    "-y",
    "-hide_banner",
    "-loglevel", "error",
    "-threads", "2",
    ...(seek > 0 ? ["-ss", seek.toFixed(3)] : []),
    "-i", videoPath,
    "-t", String(PREVIEW_DURATION_SEC),
    "-map", "0:v:0",
    "-an",
    "-sn",
    "-dn",
    "-vf", videoFilter,
    ...codecArgs,
    tmpOut,
  ];

  try {
    await execFileP("ffmpeg", args, { timeout: PREVIEW_TIMEOUT_MS, signal });
    const data = await fsp.readFile(tmpOut);
    if (data.length === 0) return { preview: null };
    return {
      preview: {
        data,
        contentType: codec === "libx264" ? "video/mp4" : "video/webm",
      },
    };
  } catch (err) {
    if (isAbortError(err) || signal.aborted) throw err;
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === "ENOENT") return { preview: null, missingFfmpeg: true };
    if (codec === "libx264" && typeof e.stderr === "string" && /Unknown encoder 'libx264'/i.test(e.stderr)) {
      return { preview: null, missingX264: true };
    }
    const detail = typeof e.stderr === "string" && e.stderr.trim() ? e.stderr.trim() : e.message;
    console.warn(`[video-preview] ffmpeg (${codec}, ss=${seek.toFixed(1)}s) failed for ${path.basename(videoPath)}: ${detail}`);
    return { preview: null };
  } finally {
    await fsp.rm(tmpOut, { force: true }).catch(() => undefined);
  }
}

async function encodePreview(
  videoPath: string,
  duration: number | null | undefined,
  width: number | null | undefined,
  height: number | null | undefined,
  signal: AbortSignal,
): Promise<VideoPreview | null> {
  if (Date.now() < state.ffmpegMissingUntil) return null;
  const videoFilter = buildPreviewFilter(width, height);
  const primarySeek = computePreviewSeek(duration);
  const seeks = primarySeek > 0 ? [primarySeek, 0] : [0];

  for (const seek of seeks) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const primaryCodec = state.x264Unavailable ? "libvpx" : "libx264";
    const first = await runFfmpegPreview(videoPath, seek, videoFilter, primaryCodec, signal);
    if (first.preview) return first.preview;
    if (first.missingFfmpeg) {
      state.ffmpegMissingUntil = Date.now() + FFMPEG_MISSING_TTL_MS;
      return null;
    }
    if (first.missingX264) {
      state.x264Unavailable = true;
      const fallback = await runFfmpegPreview(videoPath, seek, videoFilter, "libvpx", signal);
      if (fallback.preview) return fallback.preview;
      if (fallback.missingFfmpeg) {
        state.ffmpegMissingUntil = Date.now() + FFMPEG_MISSING_TTL_MS;
        return null;
      }
    }
  }
  return null;
}

/**
 * Return a short looping video preview clip computed on the fly, backed by a
 * small bounded in-memory LRU cache (zero permanent disk usage) and in-flight
 * deduplication so browser Range requests and concurrent views never re-encode.
 */
export async function getOrGenerateVideoPreview(opts: {
  fileId: string;
  filePath: string;
  duration?: number | null;
  width?: number | null;
  height?: number | null;
  signal?: AbortSignal;
}): Promise<VideoPreview | null> {
  const { fileId, filePath, duration, width, height, signal } = opts;
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

  const cached = getFromCache(fileId);
  if (cached) return cached;
  if (isFailedRecently(fileId) || Date.now() < state.ffmpegMissingUntil) return null;

  let entry = state.inFlight.get(fileId);
  if (!entry) {
    const controller = new AbortController();
    const promise = scheduleWork(
      () => encodePreview(filePath, duration, width, height, controller.signal),
      controller.signal,
    )
      .then((preview) => {
        if (preview) {
          state.failed.delete(fileId);
          putInCache(fileId, preview);
        } else if (!controller.signal.aborted) {
          state.failed.set(fileId, Date.now() + PREVIEW_FAILED_TTL_MS);
        }
        return preview;
      })
      .catch((err) => {
        if (isAbortError(err) || controller.signal.aborted) return null;
        state.failed.set(fileId, Date.now() + PREVIEW_FAILED_TTL_MS);
        return null;
      })
      .finally(() => {
        state.inFlight.delete(fileId);
      });
    entry = { promise, controller, waiters: 0 };
    state.inFlight.set(fileId, entry);
  }

  entry.waiters++;
  const activeEntry = entry;
  return new Promise<VideoPreview | null>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      if (activeEntry.waiters === 0) activeEntry.controller.abort();
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    void activeEntry.promise.then(
      (result) => {
        signal?.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        resolve(result);
      },
      (err) => {
        signal?.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** Current in-memory cache stats (useful for diagnostics and tests). */
export function videoPreviewCacheStats() {
  return {
    entries: state.cache.size,
    bytes: state.cacheBytes,
    inFlight: state.inFlight.size,
  };
}

/** Clear in-memory preview cache & failure state (for tests). */
export function resetVideoPreviewState() {
  state.cache.clear();
  state.cacheBytes = 0;
  state.failed.clear();
  state.ffmpegMissingUntil = 0;
  state.x264Unavailable = false;
}
