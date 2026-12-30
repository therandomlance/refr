import "server-only";
import crypto from "node:crypto";
import type fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type sharp from "sharp";
import { z } from "zod";
import * as config from "./config";
import { paths } from "./dataDir";
import * as ml from "./ml";
import * as searches from "./searches";
import { thumbPath } from "./thumbs";
import type { SavedNode } from "refr/lib/saved-searches";

export const MAX_SEARCH_IMAGE_BYTES = 25 * 1024 * 1024;
const MEMORY_CACHE_LIMIT = 64;
const DISK_CACHE_LIMIT = 200;
const TOUCH_INTERVAL_MS = 5 * 60_000;
const HASH_RE = /^[0-9a-f]{64}$/;

let sharpPromise: Promise<typeof sharp> | null = null;
function getSharp() {
  return (sharpPromise ??= import("sharp").then((m) => m.default));
}

export class SearchImageError extends Error {
  readonly status: 400 | 413 | 503;
  constructor(message: string, status: 400 | 413 | 503) {
    super(message);
    this.name = "SearchImageError";
    this.status = status;
  }
}

const cacheRecordSchema = z.object({
  id: z.string().regex(HASH_RE),
  createdAt: z.number(),
  lastUsedAt: z.number(),
  embeddings: z.record(z.string(), z.string()),
});
type CacheRecord = z.infer<typeof cacheRecordSchema>;

type MemoryEntry = {
  vector: Float32Array;
  touchedAt: number;
};

type SearchImageRuntime = {
  memory: Map<string, MemoryEntry>;
  inFlight: Map<string, Promise<{ vector: Float32Array; reused: boolean }>>;
};

const globalForSearchImages = globalThis as typeof globalThis & {
  refrSearchImageCache?: SearchImageRuntime;
};

const runtime: SearchImageRuntime = (globalForSearchImages.refrSearchImageCache ??= {
  memory: new Map(),
  inFlight: new Map(),
});

export function isValidSearchImageId(id: string): boolean {
  return HASH_RE.test(id);
}

export function searchImageThumbPath(id: string): string {
  return path.join(paths.searchImageCache, `${id}.webp`);
}

function searchImageMetaPath(id: string): string {
  return path.join(paths.searchImageCache, `${id}.json`);
}

function cacheKey(id: string, modelId: string): string {
  return `${id}:${modelId}`;
}

function encodeFloat32B64(v: Float32Array): string {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
}

function decodeFloat32B64(b64: string): Float32Array | null {
  const buf = Buffer.from(b64, "base64");
  if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

function memoryGet(id: string, modelId: string): MemoryEntry | null {
  const key = cacheKey(id, modelId);
  const entry = runtime.memory.get(key);
  if (!entry) return null;
  // Refresh LRU order.
  runtime.memory.delete(key);
  runtime.memory.set(key, entry);
  return entry;
}

function memorySet(id: string, modelId: string, vector: Float32Array, touchedAt = Date.now()) {
  const key = cacheKey(id, modelId);
  runtime.memory.delete(key);
  runtime.memory.set(key, { vector, touchedAt });
  while (runtime.memory.size > MEMORY_CACHE_LIMIT) {
    const oldest = runtime.memory.keys().next().value;
    if (oldest === undefined) break;
    runtime.memory.delete(oldest);
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  return fsp.access(filePath).then(
    () => true,
    () => false,
  );
}

async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, filePath);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function readRecord(id: string): Promise<CacheRecord | null> {
  try {
    const raw = await fsp.readFile(searchImageMetaPath(id), "utf8");
    const parsed = cacheRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function writeRecord(record: CacheRecord): Promise<void> {
  await writeFileAtomic(searchImageMetaPath(record.id), JSON.stringify(record));
}

function touchRecordLater(id: string, record?: CacheRecord | null) {
  const now = Date.now();
  if (record && now - record.lastUsedAt < TOUCH_INTERVAL_MS) return;
  void (async () => {
    const cur = record ?? (await readRecord(id));
    if (!cur || now - cur.lastUsedAt < TOUCH_INTERVAL_MS) return;
    await writeRecord({ ...cur, lastUsedAt: now }).catch(() => undefined);
  })();
}

function savedImageIds(nodes: SavedNode[], out = new Set<string>()): Set<string> {
  for (const n of nodes) {
    if (n.t === "folder") savedImageIds(n.children, out);
    else {
      for (const tok of n.tokens) {
        if (tok.kind === "image" && HASH_RE.test(tok.tag)) out.add(tok.tag);
      }
    }
  }
  return out;
}

async function pruneDiskCache(): Promise<void> {
  let entries: string[];
  try {
    entries = await fsp.readdir(paths.searchImageCache);
  } catch {
    return;
  }
  const jsonFiles = entries.filter((name) => name.endsWith(".json"));
  if (jsonFiles.length <= DISK_CACHE_LIMIT) return;

  const pinned = savedImageIds(searches.list());
  const candidates: { id: string; lastUsedAt: number }[] = [];
  for (const name of jsonFiles) {
    const id = name.slice(0, -5);
    if (!HASH_RE.test(id) || pinned.has(id)) continue;
    const rec = await readRecord(id);
    if (rec) {
      candidates.push({ id, lastUsedAt: rec.lastUsedAt });
    } else {
      const stat = await fsp.stat(path.join(paths.searchImageCache, name)).catch(() => null);
      candidates.push({ id, lastUsedAt: stat?.mtimeMs ?? 0 });
    }
  }

  const toEvict = jsonFiles.length - DISK_CACHE_LIMIT;
  if (toEvict <= 0 || candidates.length === 0) return;
  candidates.sort((a, b) => a.lastUsedAt - b.lastUsedAt);

  for (const item of candidates.slice(0, toEvict)) {
    await fsp.rm(searchImageMetaPath(item.id), { force: true }).catch(() => undefined);
    await fsp.rm(searchImageThumbPath(item.id), { force: true }).catch(() => undefined);
    for (const key of [...runtime.memory.keys()]) {
      if (key.startsWith(`${item.id}:`)) runtime.memory.delete(key);
    }
  }
}

async function normalizeToWebp(rawBytes: Buffer): Promise<Buffer> {
  try {
    const sharpFn = await getSharp();
    return await sharpFn(rawBytes)
      .autoOrient()
      .resize(512, 512, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80, effort: 3 })
      .toBuffer();
  } catch {
    throw new SearchImageError("Could not decode image. Drop or paste a PNG, JPEG, WebP, or GIF image.", 400);
  }
}

async function ensureMlReady(): Promise<void> {
  if (!config.get().ml.enabled) {
    throw new SearchImageError("Enable semantic search in Settings to search by image.", 503);
  }
  if (!(await ml.isReady())) {
    throw new SearchImageError("Semantic search is unavailable. Please try again.", 503);
  }
}

async function computeAndPersistEmbedding(
  id: string,
  modelId: string,
  webpPath: string,
  existingRecord: CacheRecord | null,
): Promise<{ vector: Float32Array; reused: boolean }> {
  const key = cacheKey(id, modelId);
  const active = runtime.inFlight.get(key);
  if (active) return active;

  const work = (async () => {
    const existingLibraryVec = await ml.existingFileVector(id, modelId);
    let vec: Float32Array;
    let reused = false;
    if (existingLibraryVec) {
      vec = existingLibraryVec;
      reused = true;
    } else {
      await ensureMlReady();
      const computed = await ml.embedImageFile(webpPath);
      if (!computed) {
        throw new SearchImageError("Could not compute an embedding for this image.", 400);
      }
      vec = computed;
    }

    const now = Date.now();
    const record: CacheRecord = {
      id,
      createdAt: existingRecord?.createdAt ?? now,
      lastUsedAt: now,
      embeddings: {
        ...(existingRecord?.embeddings ?? {}),
        [modelId]: encodeFloat32B64(vec),
      },
    };
    await writeRecord(record);
    memorySet(id, modelId, vec, now);
    void pruneDiskCache().catch(() => undefined);
    return { vector: vec, reused };
  })().finally(() => {
    if (runtime.inFlight.get(key) === work) runtime.inFlight.delete(key);
  });

  runtime.inFlight.set(key, work);
  return work;
}

/**
 * Hash an uploaded/pasted image, normalize & cache its preview thumbnail, and
 * compute/cache its CLIP embedding for the active model.
 * Re-uploading or re-searching the same image hits RAM/disk cache without recomputing.
 */
export async function embedAndCacheSearchImage(rawBytes: Buffer): Promise<{ id: string; cached: boolean }> {
  if (rawBytes.byteLength === 0) {
    throw new SearchImageError("Empty image.", 400);
  }
  if (rawBytes.byteLength > MAX_SEARCH_IMAGE_BYTES) {
    throw new SearchImageError("Image is too large (max 25 MB).", 413);
  }

  await ensureMlReady();

  const id = crypto.createHash("sha256").update(rawBytes).digest("hex");
  const modelId = ml.currentModelId();
  const webpPath = searchImageThumbPath(id);

  // 1. RAM cache hit (confirm preview thumb still exists on disk).
  const mem = memoryGet(id, modelId);
  if (mem && (await fileExists(webpPath))) {
    const now = Date.now();
    if (now - mem.touchedAt >= TOUCH_INTERVAL_MS) {
      mem.touchedAt = now;
      touchRecordLater(id);
    }
    return { id, cached: true };
  }

  // 2. Disk cache hit.
  const existingRecord = await readRecord(id);
  const diskB64 = existingRecord?.embeddings[modelId];
  if (diskB64) {
    const vec = decodeFloat32B64(diskB64);
    if (vec) {
      if (!(await fileExists(webpPath))) {
        const webp = await normalizeToWebp(rawBytes);
        await writeFileAtomic(webpPath, webp);
      }
      memorySet(id, modelId, vec);
      touchRecordLater(id, existingRecord);
      return { id, cached: true };
    }
  }

  // 3. Cache miss (or active model changed): ensure normalized WebP preview exists, then embed.
  if (!(await fileExists(webpPath))) {
    const webp = await normalizeToWebp(rawBytes);
    await writeFileAtomic(webpPath, webp);
  } else {
    // Still validate bytes if no prior record existed for this hash.
    if (!existingRecord) {
      const webp = await normalizeToWebp(rawBytes);
      await writeFileAtomic(webpPath, webp);
    }
  }

  const { reused } = await computeAndPersistEmbedding(id, modelId, webpPath, existingRecord);
  return { id, cached: reused };
}

/**
 * Resolve a cached query image's embedding for the active CLIP model.
 * Checks RAM → disk → re-embeds cached WebP if model switched → library FileEmbedding fallback.
 */
export async function getCachedSearchImageVector(id: string): Promise<Float32Array | null> {
  if (!HASH_RE.test(id)) return null;
  const modelId = ml.currentModelId();

  // 1. RAM cache
  const mem = memoryGet(id, modelId);
  if (mem) {
    const now = Date.now();
    if (now - mem.touchedAt >= TOUCH_INTERVAL_MS) {
      mem.touchedAt = now;
      touchRecordLater(id);
    }
    return mem.vector;
  }

  // 2. Disk cache
  const record = await readRecord(id);
  const diskB64 = record?.embeddings[modelId];
  if (diskB64) {
    const vec = decodeFloat32B64(diskB64);
    if (vec) {
      memorySet(id, modelId, vec);
      touchRecordLater(id, record);
      return vec;
    }
  }

  // 3. Preview image still cached on disk (e.g. CLIP model changed since upload): lazily re-embed.
  const webpPath = searchImageThumbPath(id);
  if (await fileExists(webpPath)) {
    return (await computeAndPersistEmbedding(id, modelId, webpPath, record)).vector;
  }

  // 4. Fallback if this hash matches an indexed library file.
  return ml.fileVector(id);
}

/** Read the cached WebP preview for a query image (falling back to library thumbnail if present). */
export async function readSearchImageThumb(id: string): Promise<{ buf: Buffer; stat: fs.Stats } | null> {
  if (!HASH_RE.test(id)) return null;
  for (const file of [searchImageThumbPath(id), thumbPath(id)]) {
    try {
      const [stat, buf] = await Promise.all([fsp.stat(file), fsp.readFile(file)]);
      return { buf, stat };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return null;
}

/** Test hook: clear in-memory cache (to verify disk cache persistence across restarts). */
export function _clearSearchImageMemoryCacheForTest() {
  runtime.memory.clear();
  runtime.inFlight.clear();
}
