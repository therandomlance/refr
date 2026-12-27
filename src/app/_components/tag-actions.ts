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

      if (queryClient && result.changes.length > 0) {
        applyExactTagChangesToCaches(queryClient, result.changes, {
          rules,
          excludedTimelineTags,
        });
      }
      if (!callbacks.deferInvalidate) {
        if (queryClient) scheduleSurgicalInvalidate(queryClient, hadRemovals);
        else invalidate(hadRemovals);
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

  const decide = async (id: string, accept: boolean) => {
    if (!tag) return;
    const key = `${tag}\0${id}`;
    if (pending.current.has(key)) return;
    pending.current.add(key);
    setPendingIds(new Set(pending.current));
    const hide = () => {
      if (currentTag.current !== tag) return;
      setHiddenIds((previous) => {
        if (previous.has(id)) return previous;
        const next = new Set(previous);
        next.add(id);
        return next;
      });
    };
    const unhide = () => {
      if (currentTag.current !== tag) return;
      setHiddenIds((previous) => {
        if (!previous.has(id)) return previous;
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    };
    hide();
    try {
      if (accept) {
        await edit.mutateAsync(
          { fileIds: [id], add: [tag], remove: [] },
          { onUndo: unhide, deferInvalidate: true },
        );
        scheduleInvalidate();
      } else {
        const result = await exclude.mutateAsync({ tag, fileId: id });
        notify({ message: "Suggestion excluded.", undo: result.alreadyExcluded ? undefined : async () => {
          await restore.mutateAsync({ tag, fileId: id });
          unhide();
          void utils.ml.invalidate();
          void utils.search.invalidate();
        } });
      }
    } catch {
      // Mutation feedback reports failures; restore the optimistically hidden tile.
      unhide();
    } finally {
      pending.current.delete(key);
      setPendingIds(new Set(pending.current));
      if (pending.current.size === 0 && needsInvalidate.current && !invalidateTimer.current) {
        scheduleInvalidate();
      }
    }
  };
  return {
    hiddenIds,
    isPending: (id: string) => pendingIds.has(`${tag}\0${id}`),
    accept: (id: string) => { void decide(id, true); },
    deny: (id: string) => { void decide(id, false); },
  };
}
