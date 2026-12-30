/** Max file IDs per `tags.setTags` HTTP request.
 *  At ~67 bytes per SHA-256 ID, 2,000 IDs is ~134 KB — well below typical
 *  reverse-proxy 1 MB body limits (e.g. nginx `client_max_body_size`) and fast
 *  enough to stay comfortably under Prisma's 15 s interactive transaction timeout. */
export const TAG_EDIT_CHUNK_SIZE = 2000;

/** Max change entries per `tags.undo` HTTP request. */
export const TAG_UNDO_CHUNK_SIZE = 1000;

/** Target serialized JSON byte ceiling per `tags.undo` HTTP request (256 KB). */
export const TAG_UNDO_CHUNK_MAX_BYTES = 256 * 1024;

export type TagUndoChange = { fileId: string; before: string[]; after: string[] };

export type TagCount = { name: string; count: number };

export type ChunkProgress = {
  processed: number;
  total: number;
  chunkIndex: number;
  chunkCount: number;
};

/** Error raised when a multi-chunk `setTags` operation fails, preserving any
 *  changes already committed in earlier chunks so callers can reconcile UI
 *  state and offer partial Undo. */
export class ChunkedTagEditError extends Error {
  readonly cause: unknown;
  readonly changes: TagUndoChange[];
  readonly processed: number;
  readonly total: number;
  readonly chunkCount: number;

  constructor(
    cause: unknown,
    state: { changes: TagUndoChange[]; processed: number; total: number; chunkCount: number },
  ) {
    super(cause instanceof Error ? cause.message : "Action failed. Please try again.");
    this.name = "ChunkedTagEditError";
    this.cause = cause;
    this.changes = state.changes;
    this.processed = state.processed;
    this.total = state.total;
    this.chunkCount = state.chunkCount;
  }
}

/** Deduplicate file IDs (preserving first-seen order) and split into bounded chunks. */
export function chunkTagFileIds(
  fileIds: readonly string[],
  maxItems = TAG_EDIT_CHUNK_SIZE,
): string[][] {
  const size = Math.max(1, Math.floor(maxItems));
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of fileIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += size) {
    chunks.push(unique.slice(i, i + size));
  }
  return chunks;
}

/** Conservative UTF-8 byte upper bound for one `TagUndoChange` serialized as JSON. */
function estimateUndoChangeBytes(change: TagUndoChange): number {
  let bytes = 48 + change.fileId.length * 3;
  for (const t of change.before) bytes += 4 + t.length * 3;
  for (const t of change.after) bytes += 4 + t.length * 3;
  return bytes;
}

/** Split tag undo changes into chunks bounded by both entry count and estimated
 *  JSON payload size, so undo requests stay well below reverse-proxy body limits
 *  even when files carry many long tags. */
export function chunkTagUndoChanges<T extends TagUndoChange>(
  changes: readonly T[],
  maxItems = TAG_UNDO_CHUNK_SIZE,
  maxBytes = TAG_UNDO_CHUNK_MAX_BYTES,
): T[][] {
  if (changes.length === 0) return [];
  const itemLimit = Math.max(1, Math.floor(maxItems));
  const byteLimit = Math.max(1, Math.floor(maxBytes));
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 64; // JSON envelope overhead
  for (const change of changes) {
    const est = estimateUndoChangeBytes(change);
    if (current.length > 0 && (current.length >= itemLimit || currentBytes + est > byteLimit)) {
      chunks.push(current);
      current = [];
      currentBytes = 64;
    }
    current.push(change);
    currentBytes += est;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Execute a tag edit sequentially across bounded `fileIds` chunks. */
export async function runChunkedTagEdit<TChange extends TagUndoChange>(opts: {
  fileIds: readonly string[];
  chunkSize?: number;
  executeChunk: (chunkFileIds: string[]) => Promise<{ changes: TChange[] }>;
  onStart?: (progress: ChunkProgress) => void;
  onChunkDone?: (chunkChanges: TChange[], progress: ChunkProgress) => void;
}): Promise<{ changes: TChange[]; total: number; processed: number; chunkCount: number }> {
  const chunks = chunkTagFileIds(opts.fileIds, opts.chunkSize);
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  if (chunks.length === 0) {
    return { changes: [], total: 0, processed: 0, chunkCount: 0 };
  }

  opts.onStart?.({ processed: 0, total, chunkIndex: 0, chunkCount: chunks.length });

  const allChanges: TChange[] = [];
  let processed = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    try {
      const res = await opts.executeChunk(chunk);
      processed += chunk.length;
      if (res.changes.length > 0) allChanges.push(...res.changes);
      opts.onChunkDone?.(res.changes, {
        processed,
        total,
        chunkIndex: i + 1,
        chunkCount: chunks.length,
      });
    } catch (error) {
      throw new ChunkedTagEditError(error, {
        changes: allChanges,
        processed,
        total,
        chunkCount: chunks.length,
      });
    }
  }

  return { changes: allChanges, total, processed, chunkCount: chunks.length };
}

/** Create a resumable chunked undo runner. If an undo fails partway through,
 *  retrying only sends the remaining un-undone changes so already-reverted files
 *  never trigger a false `TagUndoConflict`. */
export function createChunkedTagUndoRunner<TChange extends TagUndoChange>(
  initialChanges: readonly TChange[],
  opts: {
    maxItems?: number;
    maxBytes?: number;
    executeChunk: (chunk: TChange[]) => Promise<void>;
    onStart?: (remaining: TChange[], progress: ChunkProgress) => void;
    onProgress?: (progress: ChunkProgress) => void;
  },
): () => Promise<{ undone: number; chunkCount: number }> {
  let remaining = [...initialChanges];

  return async () => {
    if (remaining.length === 0) return { undone: 0, chunkCount: 0 };
    const chunks = chunkTagUndoChanges(remaining, opts.maxItems, opts.maxBytes);
    const total = remaining.length;
    opts.onStart?.(remaining, { processed: 0, total, chunkIndex: 0, chunkCount: chunks.length });

    let undone = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      await opts.executeChunk(chunk);
      undone += chunk.length;
      remaining = remaining.slice(chunk.length);
      opts.onProgress?.({
        processed: undone,
        total,
        chunkIndex: i + 1,
        chunkCount: chunks.length,
      });
    }

    return { undone, chunkCount: chunks.length };
  };
}

/** Sort tag tallies by count descending, breaking ties alphabetically by tag name. */
export function sortTagCounts(counts: Iterable<[string, number]>): TagCount[] {
  const out: TagCount[] = [];
  for (const [name, count] of counts) {
    if (count > 0) out.push({ name, count });
  }
  return out.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Tally direct tag occurrences sequentially across bounded `fileIds` chunks
 *  (reusing `TAG_EDIT_CHUNK_SIZE`), merging counts and sorting by count descending. */
export async function runChunkedTagCounts(opts: {
  fileIds: readonly string[];
  chunkSize?: number;
  signal?: AbortSignal;
  executeChunk: (chunkFileIds: string[]) => Promise<readonly TagCount[]>;
  onStart?: (progress: ChunkProgress) => void;
  onChunkDone?: (merged: TagCount[], progress: ChunkProgress) => void;
}): Promise<{ counts: TagCount[]; total: number; processed: number; chunkCount: number; aborted: boolean }> {
  const chunks = chunkTagFileIds(opts.fileIds, opts.chunkSize);
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  if (chunks.length === 0) {
    return { counts: [], total: 0, processed: 0, chunkCount: 0, aborted: false };
  }

  opts.onStart?.({ processed: 0, total, chunkIndex: 0, chunkCount: chunks.length });

  const totals = new Map<string, number>();
  let processed = 0;

  for (let i = 0; i < chunks.length; i++) {
    if (opts.signal?.aborted) {
      return { counts: sortTagCounts(totals), total, processed, chunkCount: chunks.length, aborted: true };
    }
    const chunk = chunks[i]!;
    const chunkCounts = await opts.executeChunk(chunk);
    if (opts.signal?.aborted) {
      return { counts: sortTagCounts(totals), total, processed, chunkCount: chunks.length, aborted: true };
    }
    processed += chunk.length;
    for (const { name, count } of chunkCounts) {
      if (count > 0) totals.set(name, (totals.get(name) ?? 0) + count);
    }
    opts.onChunkDone?.(sortTagCounts(totals), {
      processed,
      total,
      chunkIndex: i + 1,
      chunkCount: chunks.length,
    });
  }

  return { counts: sortTagCounts(totals), total, processed, chunkCount: chunks.length, aborted: false };
}
