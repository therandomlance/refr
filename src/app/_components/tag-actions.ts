"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type RouterInputs } from "refr/trpc/react";
import { useActionFeedback } from "./action-feedback";

type TagInput = RouterInputs["tags"]["setTags"];
type Callbacks = { onSuccess?: () => void; onUndo?: () => void; deferInvalidate?: boolean };

// Keep review candidates stable across edits/invalidation; explicit refetch still works.
export const staticSuggestionOptions = { staleTime: "static" as const };

/** One undoable edit path for the viewer, bulk actions, and suggestions. */
export function useTagEdit() {
  const notify = useActionFeedback();
  const utils = api.useUtils();
  const edit = api.tags.setTags.useMutation({ meta: { customFeedback: true } });
  const undo = api.tags.undo.useMutation({ meta: { customFeedback: true } });
  const invalidate = useCallback(() => {
    void utils.tags.invalidate();
    void utils.browse.tagTree.invalidate();
    void utils.files.invalidate();
    void utils.search.invalidate();
    void utils.ml.invalidate();
  }, [utils]);
  const mutateAsync = async (input: TagInput, callbacks: Callbacks = {}) => {
    const result = await edit.mutateAsync(input);
    if (!callbacks.deferInvalidate) invalidate();
    callbacks.onSuccess?.();
    notify({
      message: result.changes.length ? "Tags updated." : "Tags already up to date.",
      undo: result.changes.length ? async () => {
        await undo.mutateAsync({ changes: result.changes });
        invalidate();
        callbacks.onUndo?.();
      } : undefined,
    });
    return result;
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
