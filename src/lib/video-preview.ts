import { videoPreviewUrl } from "./thumbs";

/** Short dwell before fetching a cold hover preview so quick pointer sweeps don't trigger encodes.
 *  Already-cached/pre-warmed previews start immediately (0 ms). */
export const VIDEO_PREVIEW_HOVER_DELAY_MS = 50;
/** Viewport settle delay before gently pre-warming visible animated tiles. */
export const VIDEO_PREVIEW_PREWARM_DELAY_MS = 350;
/** Max visible animated tiles pre-warmed per settled viewport (1 at a time). */
export const MAX_PREWARM_QUEUE = 6;
/** Max preview Blob URLs retained in browser memory (~4-6 MB total). */
export const MAX_BLOB_CACHE_ENTRIES = 32;

const FAILED_PREVIEW_TTL_MS = 30_000;

type InFlightFetch = {
  promise: Promise<string | null>;
  controller: AbortController;
  isPrewarm: boolean;
  waiters: number;
};

const failedIds = new Map<string, number>();
const blobCache = new Map<string, string>();
const inFlight = new Map<string, InFlightFetch>();
const prewarmQueue: string[] = [];
let activeHoverCount = 0;
let activePrewarmId: string | null = null;

export function hasFailedVideoPreview(id: string): boolean {
  const until = failedIds.get(id);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  failedIds.delete(id);
  return false;
}

export function markFailedVideoPreview(id: string) {
  failedIds.set(id, Date.now() + FAILED_PREVIEW_TTL_MS);
}

export function clearFailedVideoPreviews() {
  failedIds.clear();
}

export function getCachedVideoPreviewUrl(id: string): string | null {
  const url = blobCache.get(id);
  if (!url) return null;
  // Touch LRU recency.
  blobCache.delete(id);
  blobCache.set(id, url);
  return url;
}

function putBlobCache(id: string, url: string) {
  const existing = blobCache.get(id);
  if (existing && existing !== url) {
    URL.revokeObjectURL(existing);
    blobCache.delete(id);
  }
  blobCache.set(id, url);
  while (blobCache.size > MAX_BLOB_CACHE_ENTRIES) {
    const oldestKey = blobCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestUrl = blobCache.get(oldestKey);
    blobCache.delete(oldestKey);
    if (oldestUrl) URL.revokeObjectURL(oldestUrl);
  }
}

function startFetch(id: string, isPrewarm: boolean): InFlightFetch {
  const controller = new AbortController();
  const promise = fetch(videoPreviewUrl(id), {
    signal: controller.signal,
    ...(isPrewarm ? { priority: "low" as RequestPriority } : {}),
  })
    .then(async (res) => {
      if (!res.ok) {
        markFailedVideoPreview(id);
        return null;
      }
      const blob = await res.blob();
      if (controller.signal.aborted || blob.size === 0) return null;
      const objectUrl = URL.createObjectURL(blob);
      failedIds.delete(id);
      putBlobCache(id, objectUrl);
      return objectUrl;
    })
    .catch((err: unknown) => {
      if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        return null;
      }
      markFailedVideoPreview(id);
      return null;
    })
    .finally(() => {
      inFlight.delete(id);
      if (activePrewarmId === id) {
        activePrewarmId = null;
        pumpPrewarm();
      }
    });

  const entry: InFlightFetch = { promise, controller, isPrewarm, waiters: 0 };
  inFlight.set(id, entry);
  return entry;
}

function abortOtherPrewarm(keepId?: string) {
  if (!activePrewarmId || activePrewarmId === keepId) return;
  const entry = inFlight.get(activePrewarmId);
  if (entry?.isPrewarm && entry.waiters === 0) {
    entry.controller.abort();
  }
}

function pumpPrewarm() {
  if (activeHoverCount > 0 || activePrewarmId !== null) return;
  while (prewarmQueue.length > 0) {
    const id = prewarmQueue.shift()!;
    if (blobCache.has(id) || hasFailedVideoPreview(id) || inFlight.has(id)) continue;
    activePrewarmId = id;
    startFetch(id, true);
    return;
  }
}

/** Queue a visible animated tile for low-priority 1-at-a-time background pre-warming. */
export function enqueuePrewarmVideoPreview(id: string) {
  if (blobCache.has(id) || hasFailedVideoPreview(id) || inFlight.has(id)) return;
  if (prewarmQueue.includes(id)) return;
  if (prewarmQueue.length >= MAX_PREWARM_QUEUE) return;
  prewarmQueue.push(id);
  pumpPrewarm();
}

/** Cancel a pending pre-warm when the tile leaves the viewport or unmounts. */
export function cancelPrewarmVideoPreview(id: string) {
  const idx = prewarmQueue.indexOf(id);
  if (idx >= 0) prewarmQueue.splice(idx, 1);
  if (activePrewarmId === id) {
    const entry = inFlight.get(id);
    if (entry?.isPrewarm && entry.waiters === 0) {
      entry.controller.abort();
    }
  }
}

/**
 * Fetch (or return cached) preview Blob URL for an actively hovered tile.
 * Immediately aborts any unrelated background pre-warm, shares an in-flight
 * pre-warm of the same tile, and cancels the server request if the user leaves
 * before it finishes.
 */
export function loadVideoPreviewUrl(id: string, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null);
  const cached = getCachedVideoPreviewUrl(id);
  if (cached) return Promise.resolve(cached);
  if (hasFailedVideoPreview(id)) return Promise.resolve(null);

  activeHoverCount++;
  abortOtherPrewarm(id);

  let entry = inFlight.get(id);
  if (entry) {
    entry.isPrewarm = false;
  } else {
    entry = startFetch(id, false);
  }
  entry.waiters++;

  const activeEntry = entry;
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (url: string | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      activeHoverCount = Math.max(0, activeHoverCount - 1);
      if (activeHoverCount === 0) pumpPrewarm();
      resolve(url);
    };
    const onAbort = () => {
      if (settled) return;
      if (activeEntry.waiters <= 1) activeEntry.controller.abort();
      finish(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void activeEntry.promise.then(finish, () => finish(null));
  });
}

/** Clear all client preview caches and queues (for tests). */
export function resetClientVideoPreviewCache() {
  for (const entry of inFlight.values()) entry.controller.abort();
  inFlight.clear();
  for (const url of blobCache.values()) URL.revokeObjectURL(url);
  blobCache.clear();
  failedIds.clear();
  prewarmQueue.length = 0;
  activeHoverCount = 0;
  activePrewarmId = null;
}
