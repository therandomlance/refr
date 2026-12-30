"use client";

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { api, type RouterInputs } from "refr/trpc/react";
import { EMPTY_RULES, type TagRules } from "refr/lib/tag-rules";
import {
  applyExactTagChangesToCaches,
  patchOptimisticTagCaches,
} from "refr/lib/optimistic-tags";
import {
  ChunkedTagEditError,
  createChunkedTagUndoRunner,
  runChunkedTagCounts,
  runChunkedTagEdit,
  type ChunkProgress,
  type TagCount,
  type TagUndoChange,
} from "refr/lib/tag-batches";
import { useActionFeedback } from "./action-feedback";

type TagInput = RouterInputs["tags"]["setTags"];
type Callbacks = { onSuccess?: () => void; onUndo?: () => void; deferInvalidate?: boolean };

// Keep review candidates stable across edits/invalidation; explicit refetch still works.
export const staticSuggestionOptions = { staleTime: "static" as const };

const TAG_SYNC_COALESCE_MS = 350;

type SyncState = {
  inFlight: number;
  timer: ReturnType<typeof setTimeout> | null;
  needsSync: boolean;
  needsSuggestionSync: boolean;
};

const syncStates = new WeakMap<QueryClient, SyncState>();

function getSyncState(client: QueryClient): SyncState {
  let state = syncStates.get(client);
  if (!state) {
    state = { inFlight: 0, timer: null, needsSync: false, needsSuggestionSync: false };
    syncStates.set(client, state);
  }
  return state;
}

function readTagContext(client: QueryClient | undefined): { rules: TagRules; excludedTimelineTags: string[] } {
  if (!client) return { rules: EMPTY_RULES, excludedTimelineTags: [] };
  const rules = client.getQueriesData<TagRules>({ queryKey: [["tagRules", "get"]] })[0]?.[1] ?? EMPTY_RULES;
  const settings = client.getQueriesData<{ timelineExclude?: { tags?: string[] } }>({
    queryKey: [["settings", "get"]],
  })[0]?.[1];
  return { rules, excludedTimelineTags: settings?.timelineExclude?.tags ?? [] };
}

/** Surgical invalidation after tag edits: never refetches tag-independent queries
 *  (`files.byId`, `ml.ready`, `ml.status`, `files.pathComplete`, orphan counts)
 *  and only refetches viewer tag suggestions when tags were removed or undone. */
function runSurgicalInvalidate(client: QueryClient | undefined, opts: { includeSuggestions?: boolean } = {}) {
  if (!client) return;
  void client.invalidateQueries({ queryKey: [["tags", "search"]] });
  void client.invalidateQueries({ queryKey: [["tags", "tree"]] });
  void client.invalidateQueries({ queryKey: [["browse", "tagTree"]] });
  void client.invalidateQueries({ queryKey: [["tags", "forFiles"]] });
  void client.invalidateQueries({ queryKey: [["files", "list"]] });
  void client.invalidateQueries({ queryKey: [["search", "query"]] });
  void client.invalidateQueries({ queryKey: [["files", "timeline"]] });
  void client.invalidateQueries({ queryKey: [["search", "timeline"]] });
  if (opts.includeSuggestions) {
    void client.invalidateQueries({ queryKey: [["ml", "suggestTagGroupsForFile"]] });
    void client.invalidateQueries({ queryKey: [["ml", "suggestTagGroupsForFiles"]] });
  }
}

function scheduleSurgicalInvalidate(client: QueryClient | undefined, includeSuggestions: boolean) {
  if (!client) return;
  const state = getSyncState(client);
  state.needsSync = true;
  if (includeSuggestions) state.needsSuggestionSync = true;
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    if (state.inFlight > 0 || !state.needsSync) return;
    const withSuggestions = state.needsSuggestionSync;
    state.needsSync = false;
    state.needsSuggestionSync = false;
    runSurgicalInvalidate(client, { includeSuggestions: withSuggestions });
  }, TAG_SYNC_COALESCE_MS);
}

/** One optimistic, undoable edit path for the viewer, bulk actions, and suggestions.
 *  Updates all visible tag badges, sidebar tag lists, tag trees, and filtered grids
 *  immediately without hanging the UI, rolling back cleanly if the server rejects. */
export function useTagEdit() {
  const notify = useActionFeedback();
  const utils = api.useUtils();
  const queryClient = useContext(QueryClientContext);
  const [pendingOps, setPendingOps] = useState(0);
  // silent: optimistic tag edits shouldn't flash a blocking "Working…" spinner
  const edit = api.tags.setTags.useMutation({ meta: { customFeedback: true, silent: true } });
  const undo = api.tags.undo.useMutation({ meta: { customFeedback: true, silent: true } });

  // Warm tag rules once so aliases & implications are applied optimistically.
  useEffect(() => {
    if (!queryClient) return;
    const cached = queryClient.getQueriesData<TagRules>({ queryKey: [["tagRules", "get"]] })[0]?.[1];
    if (cached === undefined) {
      void utils.tagRules?.get?.prefetch(undefined, { staleTime: 5 * 60_000 }).catch(() => undefined);
    }
  }, [queryClient, utils]);

  const invalidate = useCallback((includeSuggestions = false) => {
    if (queryClient) {
      const state = getSyncState(queryClient);
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.needsSync = false;
      state.needsSuggestionSync = false;
      runSurgicalInvalidate(queryClient, { includeSuggestions });
      return;
    }
    void utils.tags?.invalidate?.();
    void utils.browse?.tagTree?.invalidate?.();
    void utils.files?.list?.invalidate?.();
    void utils.search?.query?.invalidate?.();
  }, [queryClient, utils]);

  const createUndo = (changes: TagUndoChange[], onUndo?: () => void) => {
    const runUndo = createChunkedTagUndoRunner(changes, {
      executeChunk: (chunk) => undo.mutateAsync({ changes: chunk }),
      onStart: (remaining, progress) => {
        const undoCtx = readTagContext(queryClient);
        const inverted = remaining.map((c) => ({
          fileId: c.fileId,
          before: c.after,
          after: c.before,
        }));
        if (queryClient) {
          applyExactTagChangesToCaches(queryClient, inverted, {
            rules: undoCtx.rules,
            excludedTimelineTags: undoCtx.excludedTimelineTags,
            updateTagTree: true,
          });
        }
        if (progress.chunkCount > 1) {
          notify({
            message: `Undoing tags… (0 / ${progress.total.toLocaleString()})`,
            busy: true,
          });
        }
      },
      onProgress: (progress) => {
        if (progress.chunkCount > 1 && progress.processed < progress.total) {
          notify({
            message: `Undoing tags… (${progress.processed.toLocaleString()} / ${progress.total.toLocaleString()})`,
            busy: true,
          });
        }
      },
    });
    return async () => {
      try {
        await runUndo();
        invalidate(true);
        onUndo?.();
      } catch (undoErr) {
        invalidate(true);
        throw undoErr;
      }
    };
  };

  const mutateAsync = async (input: TagInput, callbacks: Callbacks = {}) => {
    if (input.fileIds.length === 0) return { changes: [] as TagUndoChange[] };

    const { rules, excludedTimelineTags } = readTagContext(queryClient);
    const hadRemovals = (input.remove?.length ?? 0) > 0;
    const state = queryClient ? getSyncState(queryClient) : null;

    setPendingOps((n) => n + 1);
    if (state) {
      state.inFlight++;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }

    // Prevent stale in-flight refetches from overwriting our optimistic state,
    // without cancelling static suggestion queries (e.g. `suggest:<tag>` pagination),
    // which manage reviewed visibility via `hiddenIds` and would otherwise re-fire
    // an un-aborted pagination loop against the ML sidecar on every rapid accept.
    if (queryClient) {
      const notStatic = { predicate: (query: { isStatic: () => boolean }) => !query.isStatic() };
      void queryClient.cancelQueries({ queryKey: [["tags", "forFiles"]], ...notStatic });
      void queryClient.cancelQueries({ queryKey: [["files", "list"]], ...notStatic });
      void queryClient.cancelQueries({ queryKey: [["search", "query"]], ...notStatic });
      void queryClient.cancelQueries({ queryKey: [["browse", "tagTree"]], ...notStatic });
      void queryClient.cancelQueries({ queryKey: [["tags", "tree"]], ...notStatic });
    }

    const patch = queryClient
      ? patchOptimisticTagCaches(queryClient, {
          fileIds: input.fileIds,
          add: input.add ?? [],
          remove: input.remove ?? [],
          rules,
          excludedTimelineTags,
        })
      : null;

    try {
      const progressLabel =
        (input.add?.length ?? 0) === 0 && (input.remove?.length ?? 0) > 0
          ? "Removing tags"
          : "Updating tags";
      const result = await runChunkedTagEdit({
        fileIds: input.fileIds,
        executeChunk: (chunkFileIds) => edit.mutateAsync({ ...input, fileIds: chunkFileIds }),
        onStart: (progress) => {
          if (progress.chunkCount > 1) {
            notify({
              message: `${progressLabel}… (0 / ${progress.total.toLocaleString()})`,
              busy: true,
            });
          }
        },
        onChunkDone: (chunkChanges, progress) => {
          if (queryClient && chunkChanges.length > 0) {
            applyExactTagChangesToCaches(queryClient, chunkChanges, {
              rules,
              excludedTimelineTags,
            });
          }
          if (progress.chunkCount > 1 && progress.processed < progress.total) {
            notify({
              message: `${progressLabel}… (${progress.processed.toLocaleString()} / ${progress.total.toLocaleString()})`,
              busy: true,
            });
          }
        },
      });
      if (state) state.inFlight = Math.max(0, state.inFlight - 1);

      const removedAnyTag =
        hadRemovals ||
        result.changes.some((c) => {
          const afterSet = new Set(c.after);
          return c.before.some((t) => !afterSet.has(t));
        });
      if (!callbacks.deferInvalidate) {
        if (queryClient) scheduleSurgicalInvalidate(queryClient, removedAnyTag);
        else invalidate(removedAnyTag);
      }
      callbacks.onSuccess?.();
      notify({
        message: result.changes.length ? "Tags updated." : "Tags already up to date.",
        undo: result.changes.length ? createUndo(result.changes, callbacks.onUndo) : undefined,
      });
      return { changes: result.changes };
    } catch (error) {
      if (state) state.inFlight = Math.max(0, state.inFlight - 1);
      const partial = error instanceof ChunkedTagEditError ? error : null;
      const cause = partial ? partial.cause : error;
      // Roll back optimistic state immediately when no newer overlapping edit is active,
      // then reapply any already-committed chunks and resync with the server.
      if (patch && (!state || state.inFlight === 0)) {
        patch.rollback();
        if (queryClient && partial && partial.changes.length > 0) {
          applyExactTagChangesToCaches(queryClient, partial.changes, {
            rules,
            excludedTimelineTags,
          });
        }
      }
      if (queryClient && state && state.inFlight > 0) {
        scheduleSurgicalInvalidate(queryClient, true);
      } else {
        invalidate(true);
      }
      if (partial && partial.processed > 0) {
        const reason = cause instanceof Error ? cause.message : "Action failed. Please try again.";
        notify({
          message: `Updated ${partial.processed.toLocaleString()} of ${partial.total.toLocaleString()} files before an error: ${reason}`,
          error: true,
          undo: partial.changes.length > 0 ? createUndo(partial.changes, callbacks.onUndo) : undefined,
        });
      }
      throw cause;
    } finally {
      setPendingOps((n) => Math.max(0, n - 1));
    }
  };
  return {
    isPending: pendingOps > 0 || edit.isPending || undo.isPending,
    invalidate,
    mutateAsync,
    mutate: (input: TagInput, callbacks?: Callbacks) => { void mutateAsync(input, callbacks).catch(() => undefined); },
  };
}

export type SelectionTagCountsState = {
  counts: TagCount[] | null;
  loading: boolean;
  progress: ChunkProgress | null;
  error: string | null;
  totalFiles: number;
};

/** Fetch tallied tag counts across a file selection using bounded POST chunks
 *  (same chunking limits as `useTagEdit`), sorted by count descending. */
export function useSelectionTagCounts(fileIds: readonly string[] | undefined): SelectionTagCountsState {
  const utils = api.useUtils?.();
  const utilsRef = useRef(utils);
  utilsRef.current = utils;

  const stableIdsRef = useRef<readonly string[]>([]);
  const nextIds = fileIds ?? [];
  if (
    nextIds.length !== stableIdsRef.current.length ||
    nextIds.some((id, i) => id !== stableIdsRef.current[i])
  ) {
    stableIdsRef.current = nextIds;
  }
  const stableIds = stableIdsRef.current;

  const [state, setState] = useState<SelectionTagCountsState>({
    counts: null,
    loading: false,
    progress: null,
    error: null,
    totalFiles: 0,
  });

  useEffect(() => {
    if (stableIds.length === 0) {
      setState({ counts: null, loading: false, progress: null, error: null, totalFiles: 0 });
      return;
    }
    const client = utilsRef.current?.client;
    if (!client?.tags?.countsForFiles) return;

    const controller = new AbortController();
    setState({ counts: null, loading: true, progress: null, error: null, totalFiles: stableIds.length });

    void runChunkedTagCounts({
      fileIds: stableIds,
      signal: controller.signal,
      executeChunk: (chunkFileIds) => client.tags.countsForFiles.mutate({ fileIds: chunkFileIds }),
      onStart: (progress) => {
        if (controller.signal.aborted) return;
        setState((prev) => ({ ...prev, loading: true, progress, totalFiles: progress.total }));
      },
      onChunkDone: (_merged, progress) => {
        if (controller.signal.aborted) return;
        if (progress.chunkCount > 1 && progress.processed < progress.total) {
          setState((prev) => ({ ...prev, progress }));
        }
      },
    })
      .then((res) => {
        if (controller.signal.aborted || res.aborted) return;
        setState({
          counts: res.counts,
          loading: false,
          progress: null,
          error: null,
          totalFiles: res.total,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState((prev) => ({
          ...prev,
          counts: null,
          loading: false,
          progress: null,
          error: err instanceof Error ? err.message : "Could not load tags for selection.",
        }));
      });

    return () => controller.abort();
  }, [stableIds]);

  return state;
}

const SUGGESTION_INVALIDATE_COALESCE_MS = 600;
const SUGGESTION_BATCH_COALESCE_MS = 400;
const SUGGESTION_BATCH_MAX_WAIT_MS = 1200;

type DecisionKind = "accept" | "deny";
type QueuedBatch = {
  tag: string;
  ids: string[];
  firstQueuedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
};

/** Optimistically hide accepted/denied suggestions immediately; restore the tile
 *  on failure or undo. Coalesces rapid single-tile clicks into serialized batches
 *  (at most one accept and one deny mutation in flight at a time) so rapid review
 *  bursts never pile concurrent transactions onto SQLite's single connection. */
export function useSuggestionActions(tag: string | null) {
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(new Set());
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const pending = useRef(new Set<string>());
  const currentTag = useRef(tag);
  currentTag.current = tag;
  const notify = useActionFeedback();
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const edit = useTagEdit();
  const editRef = useRef(edit);
  editRef.current = edit;
  const invalidateTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const needsInvalidate = useRef(false);
  const excludeBatch = api.ml.excludeSuggestions.useMutation({ meta: { customFeedback: true, silent: true } });
  const restoreBatch = api.ml.restoreSuggestions.useMutation({ meta: { customFeedback: true, silent: true } });
  const excludeRef = useRef(excludeBatch);
  excludeRef.current = excludeBatch;
  const restoreRef = useRef(restoreBatch);
  restoreRef.current = restoreBatch;
  const utils = api.useUtils();
  const utilsRef = useRef(utils);
  utilsRef.current = utils;

  const queues = useRef<Record<DecisionKind, QueuedBatch[]>>({ accept: [], deny: [] });
  const running = useRef<Record<DecisionKind, boolean>>({ accept: false, deny: false });

  const hasQueuedOrPending = useCallback(
    () =>
      pending.current.size > 0 ||
      queues.current.accept.length > 0 ||
      queues.current.deny.length > 0 ||
      running.current.accept ||
      running.current.deny,
    [],
  );

  const flushInvalidate = useCallback(() => {
    if (invalidateTimer.current) {
      clearTimeout(invalidateTimer.current);
      invalidateTimer.current = null;
    }
    if (!needsInvalidate.current) return;
    needsInvalidate.current = false;
    editRef.current.invalidate();
  }, []);

  const scheduleInvalidate = useCallback(() => {
    needsInvalidate.current = true;
    if (invalidateTimer.current) clearTimeout(invalidateTimer.current);
    invalidateTimer.current = setTimeout(() => {
      invalidateTimer.current = null;
      if (hasQueuedOrPending()) return;
      flushInvalidate();
    }, SUGGESTION_INVALIDATE_COALESCE_MS);
  }, [flushInvalidate, hasQueuedOrPending]);

  const hide = useCallback((targetTag: string, targetIds: string[]) => {
    if (currentTag.current !== targetTag || targetIds.length === 0) return;
    setHiddenIds((previous) => {
      if (targetIds.every((id) => previous.has(id))) return previous;
      const next = new Set(previous);
      for (const id of targetIds) next.add(id);
      return next;
    });
  }, []);

  const unhide = useCallback((targetTag: string, targetIds: string[]) => {
    if (currentTag.current !== targetTag || targetIds.length === 0) return;
    setHiddenIds((previous) => {
      if (targetIds.every((id) => !previous.has(id))) return previous;
      const next = new Set(previous);
      for (const id of targetIds) next.delete(id);
      return next;
    });
  }, []);

  const drainQueue = useCallback((kind: DecisionKind) => {
    if (running.current[kind]) return;
    const queued = queues.current[kind].shift();
    if (!queued || queued.ids.length === 0) return;
    if (queued.timer) {
      clearTimeout(queued.timer);
      queued.timer = null;
    }
    running.current[kind] = true;

    const targetTag = queued.tag;
    const batch = queued.ids;
    const keys = batch.map((id) => `${targetTag}\0${id}`);

    void (async () => {
      try {
        if (kind === "accept") {
          await editRef.current.mutateAsync(
            { fileIds: batch, add: [targetTag], remove: [] },
            { onUndo: () => unhide(targetTag, batch), deferInvalidate: true },
          );
          scheduleInvalidate();
        } else {
          const res = await excludeRef.current.mutateAsync({ tag: targetTag, fileIds: batch });
          const newlyExcluded = res.newlyExcluded;
          notifyRef.current({
            message: batch.length === 1 ? "Suggestion excluded." : `${batch.length} suggestions excluded.`,
            undo: newlyExcluded.length > 0 ? async () => {
              await restoreRef.current.mutateAsync({ tag: targetTag, fileIds: newlyExcluded });
              unhide(targetTag, newlyExcluded);
              void utilsRef.current.ml.invalidate();
              void utilsRef.current.search.invalidate();
            } : undefined,
          });
        }
      } catch {
        // Mutation feedback reports failures; restore the optimistically hidden tiles.
        unhide(targetTag, batch);
      } finally {
        keys.forEach((k) => pending.current.delete(k));
        setPendingIds(new Set(pending.current));
        running.current[kind] = false;
        const next = queues.current[kind][0];
        if (next) {
          // More clicks accumulated while this batch was in flight — flush them now.
          if (next.timer) {
            clearTimeout(next.timer);
            next.timer = null;
          }
          drainQueue(kind);
        } else if (!hasQueuedOrPending() && needsInvalidate.current && !invalidateTimer.current) {
          scheduleInvalidate();
        }
      }
    })();
  }, [hasQueuedOrPending, scheduleInvalidate, unhide]);

  const flushAllQueues = useCallback(() => {
    for (const kind of ["accept", "deny"] as const) {
      for (const q of queues.current[kind]) {
        if (q.timer) {
          clearTimeout(q.timer);
          q.timer = null;
        }
      }
      if (queues.current[kind].length > 0 && !running.current[kind]) {
        drainQueue(kind);
      }
    }
  }, [drainQueue]);

  useEffect(() => {
    flushAllQueues();
    setHiddenIds(new Set());
    flushInvalidate();
  }, [tag, flushAllQueues, flushInvalidate]);

  useEffect(() => () => {
    flushAllQueues();
    flushInvalidate();
  }, [flushAllQueues, flushInvalidate]);

  const decideMany = (ids: string[], accept: boolean) => {
    if (!tag) return;
    const eligible = [...new Set(ids)].filter((id) => !pending.current.has(`${tag}\0${id}`));
    if (eligible.length === 0) return;
    const kind: DecisionKind = accept ? "accept" : "deny";

    const keys = eligible.map((id) => `${tag}\0${id}`);
    keys.forEach((k) => pending.current.add(k));
    setPendingIds(new Set(pending.current));
    hide(tag, eligible);

    const list = queues.current[kind];
    const now = Date.now();
    const tail = list[list.length - 1];
    let entry: QueuedBatch;
    if (tail?.tag === tag) {
      tail.ids.push(...eligible);
      entry = tail;
    } else {
      if (tail?.timer) {
        clearTimeout(tail.timer);
        tail.timer = null;
      }
      entry = { tag, ids: [...eligible], firstQueuedAt: now, timer: null };
      list.push(entry);
    }

    // If a batch is already in flight, leave these in the FIFO queue — `drainQueue`'s
    // finally block flushes them in order when the in-flight request completes.
    if (running.current[kind]) return;

    // If an older tag's batch sits at the head, flush it immediately.
    if (list.length > 1) {
      drainQueue(kind);
      return;
    }

    // Explicit multi-selections flush immediately; single-tile rapid clicks coalesce
    // for a short window (capped at SUGGESTION_BATCH_MAX_WAIT_MS) to collapse bursts.
    const elapsed = now - entry.firstQueuedAt;
    if (eligible.length > 1 || elapsed >= SUGGESTION_BATCH_MAX_WAIT_MS) {
      drainQueue(kind);
      return;
    }
    if (entry.timer) clearTimeout(entry.timer);
    const delay = Math.min(SUGGESTION_BATCH_COALESCE_MS, Math.max(0, SUGGESTION_BATCH_MAX_WAIT_MS - elapsed));
    entry.timer = setTimeout(() => {
      entry.timer = null;
      drainQueue(kind);
    }, delay);
  };
  return {
    hiddenIds,
    isPending: (id: string) => pendingIds.has(`${tag}\0${id}`),
    accept: (id: string) => { decideMany([id], true); },
    deny: (id: string) => { decideMany([id], false); },
    acceptMany: (ids: string[]) => { decideMany(ids, true); },
    denyMany: (ids: string[]) => { decideMany(ids, false); },
  };
}
