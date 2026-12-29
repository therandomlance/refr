"use client";

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { api, type RouterInputs } from "refr/trpc/react";
import { EMPTY_RULES, type TagRules } from "refr/lib/tag-rules";
import {
  applyExactTagChangesToCaches,
  patchOptimisticTagCaches,
} from "refr/lib/optimistic-tags";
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

  const mutateAsync = async (input: TagInput, callbacks: Callbacks = {}) => {
    const { rules, excludedTimelineTags } = readTagContext(queryClient);
    const hadRemovals = (input.remove?.length ?? 0) > 0;
    const state = queryClient ? getSyncState(queryClient) : null;

    if (state) {
      state.inFlight++;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }

    // Prevent stale in-flight refetches from overwriting our optimistic state.
    if (queryClient) {
      void queryClient.cancelQueries({ queryKey: [["tags", "forFiles"]] });
      void queryClient.cancelQueries({ queryKey: [["files", "list"]] });
      void queryClient.cancelQueries({ queryKey: [["search", "query"]] });
      void queryClient.cancelQueries({ queryKey: [["browse", "tagTree"]] });
      void queryClient.cancelQueries({ queryKey: [["tags", "tree"]] });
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
      const result = await edit.mutateAsync(input);
      if (state) state.inFlight = Math.max(0, state.inFlight - 1);

      const removedAnyTag =
        hadRemovals ||
        result.changes.some((c) => {
          const afterSet = new Set(c.after);
          return c.before.some((t) => !afterSet.has(t));
        });
      if (queryClient && result.changes.length > 0) {
        applyExactTagChangesToCaches(queryClient, result.changes, {
          rules,
          excludedTimelineTags,
        });
      }
      if (!callbacks.deferInvalidate) {
        if (queryClient) scheduleSurgicalInvalidate(queryClient, removedAnyTag);
        else invalidate(removedAnyTag);
      }
      callbacks.onSuccess?.();
      notify({
        message: result.changes.length ? "Tags updated." : "Tags already up to date.",
        undo: result.changes.length ? async () => {
          const undoCtx = readTagContext(queryClient);
          const inverted = result.changes.map((c) => ({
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
          try {
            await undo.mutateAsync({ changes: result.changes });
            invalidate(true);
            callbacks.onUndo?.();
          } catch (undoErr) {
            invalidate(true);
            throw undoErr;
          }
        } : undefined,
      });
      return result;
    } catch (error) {
      if (state) state.inFlight = Math.max(0, state.inFlight - 1);
      // Roll back optimistic state immediately when no newer overlapping edit is active,
      // and always resync with the server so cache stays authoritative.
      if (patch && (!state || state.inFlight === 0)) {
        patch.rollback();
      }
      invalidate(true);
      throw error;
    }
  };
  return {
    isPending: edit.isPending || undo.isPending,
    invalidate,
    mutateAsync,
    mutate: (input: TagInput, callbacks?: Callbacks) => { void mutateAsync(input, callbacks).catch(() => undefined); },
  };
}

const SUGGESTION_INVALIDATE_COALESCE_MS = 350;

/** Optimistically hide accepted/denied suggestions immediately; restore the tile
 *  on failure or undo. Coalesces grid/tree invalidation across rapid clicks so
 *  back-to-back mutations don't queue behind heavy refetches. */
export function useSuggestionActions(tag: string | null) {
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(new Set());
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const pending = useRef(new Set<string>());
  const currentTag = useRef(tag);
  currentTag.current = tag;
  const notify = useActionFeedback();
  const edit = useTagEdit();
  const invalidateRef = useRef(edit.invalidate);
  invalidateRef.current = edit.invalidate;
  const invalidateTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const needsInvalidate = useRef(false);
  const exclude = api.ml.excludeSuggestion.useMutation({ meta: { customFeedback: true } });
  const restore = api.ml.restoreSuggestion.useMutation({ meta: { customFeedback: true } });
  const utils = api.useUtils();

  const flushInvalidate = useCallback(() => {
    if (invalidateTimer.current) {
      clearTimeout(invalidateTimer.current);
      invalidateTimer.current = null;
    }
    if (!needsInvalidate.current) return;
    needsInvalidate.current = false;
    invalidateRef.current();
  }, []);

  const scheduleInvalidate = useCallback(() => {
    needsInvalidate.current = true;
    if (invalidateTimer.current) clearTimeout(invalidateTimer.current);
    invalidateTimer.current = setTimeout(() => {
      invalidateTimer.current = null;
      if (pending.current.size > 0) return;
      flushInvalidate();
    }, SUGGESTION_INVALIDATE_COALESCE_MS);
  }, [flushInvalidate]);

  useEffect(() => {
    setHiddenIds(new Set());
    flushInvalidate();
  }, [tag, flushInvalidate]);

  useEffect(() => () => flushInvalidate(), [flushInvalidate]);

  const decideMany = async (ids: string[], accept: boolean) => {
    if (!tag) return;
    const eligible = [...new Set(ids)].filter((id) => !pending.current.has(`${tag}\0${id}`));
    if (eligible.length === 0) return;
    const keys = eligible.map((id) => `${tag}\0${id}`);
    keys.forEach((k) => pending.current.add(k));
    setPendingIds(new Set(pending.current));
    const hide = (targetIds: string[]) => {
      if (currentTag.current !== tag || targetIds.length === 0) return;
      setHiddenIds((previous) => {
        if (targetIds.every((id) => previous.has(id))) return previous;
        const next = new Set(previous);
        for (const id of targetIds) next.add(id);
        return next;
      });
    };
    const unhide = (targetIds: string[]) => {
      if (currentTag.current !== tag || targetIds.length === 0) return;
      setHiddenIds((previous) => {
        if (targetIds.every((id) => !previous.has(id))) return previous;
        const next = new Set(previous);
        for (const id of targetIds) next.delete(id);
        return next;
      });
    };
    hide(eligible);
    try {
      if (accept) {
        await edit.mutateAsync(
          { fileIds: eligible, add: [tag], remove: [] },
          { onUndo: () => unhide(eligible), deferInvalidate: true },
        );
        scheduleInvalidate();
      } else {
        const results = await Promise.allSettled(
          eligible.map(async (id) => ({ id, ...(await exclude.mutateAsync({ tag, fileId: id })) })),
        );
        const succeeded: string[] = [];
        const newlyExcluded: string[] = [];
        const failed: string[] = [];
        for (let i = 0; i < results.length; i++) {
          const r = results[i]!;
          const id = eligible[i]!;
          if (r.status === "fulfilled") {
            succeeded.push(id);
            if (!r.value.alreadyExcluded) newlyExcluded.push(id);
          } else {
            failed.push(id);
          }
        }
        if (failed.length > 0) unhide(failed);
        if (succeeded.length > 0) {
          notify({
            message: succeeded.length === 1 ? "Suggestion excluded." : `${succeeded.length} suggestions excluded.`,
            undo: newlyExcluded.length > 0 ? async () => {
              await Promise.all(newlyExcluded.map((id) => restore.mutateAsync({ tag, fileId: id })));
              unhide(newlyExcluded);
              void utils.ml.invalidate();
              void utils.search.invalidate();
            } : undefined,
          });
        }
      }
    } catch {
      // Mutation feedback reports failures; restore the optimistically hidden tiles.
      unhide(eligible);
    } finally {
      keys.forEach((k) => pending.current.delete(k));
      setPendingIds(new Set(pending.current));
      if (pending.current.size === 0 && needsInvalidate.current && !invalidateTimer.current) {
        scheduleInvalidate();
      }
    }
  };
  return {
    hiddenIds,
    isPending: (id: string) => pendingIds.has(`${tag}\0${id}`),
    accept: (id: string) => { void decideMany([id], true); },
    deny: (id: string) => { void decideMany([id], false); },
    acceptMany: (ids: string[]) => { void decideMany(ids, true); },
    denyMany: (ids: string[]) => { void decideMany(ids, false); },
  };
}
