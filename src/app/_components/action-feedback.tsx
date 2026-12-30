"use client";
import { Icon } from "./icon";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";

type Notice = { message: string; error?: boolean; busy?: boolean; undo?: () => Promise<void> };
// ponytail: one latest-action undo, not a history; use a command stack if multi-step undo is needed.
const FeedbackContext = createContext<(notice: Notice) => void>(() => undefined);

export const useActionFeedback = () => useContext(FeedbackContext);

export function ActionFeedback({ children }: { children: React.ReactNode }) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [undoing, setUndoing] = useState(false);
  const notify = useCallback((next: Notice) => setNotice(next), []);
  const client = useQueryClient();
  // meta.silent: background writes (board autosave) never show "Working…"
  const pending = useIsMutating({ predicate: (m) => !m.options.meta?.silent }) > 0 || undoing;
  const busy = pending || Boolean(notice?.busy);

  useEffect(() => {
    if (!notice || busy) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice, busy]);

  useEffect(() => client.getMutationCache().subscribe((event) => {
    if (event.type !== "updated") return;
    if (event.action.type === "error") {
      const error: unknown = event.mutation.state.error;
      setNotice({ message: error instanceof Error ? error.message : "Action failed. Please try again.", error: true });
    } else if (event.action.type === "success" && !event.mutation.options.meta?.customFeedback) {
      setNotice({ message: "Done." });
    }
  }), [client]);

  const undo = async () => {
    if (!notice?.undo) return;
    setUndoing(true);
    try {
      await notice.undo();
      setNotice({ message: "Undone." });
    } catch (error) {
      // Keep the undo available if a transient failure prevented it.
      setNotice({
        ...notice,
        busy: undefined,
        message: error instanceof Error ? error.message : "Undo failed. Please try again.",
        error: true,
      });
    } finally {
      setUndoing(false);
    }
  };

  return (
    <FeedbackContext.Provider value={notify}>
      {children}
      {(pending || notice) && (
        <div className="action-feedback" aria-busy={busy} data-tone={busy ? "busy" : notice?.error ? "error" : undefined}>
          <span role={notice?.error ? "alert" : "status"}>{pending && !notice?.busy ? "Working…" : notice?.message}</span>
          {notice?.undo && <button className="btn" disabled={busy} onClick={() => void undo()}>Undo</button>}
          <button className="btn" aria-label="Dismiss notification" disabled={busy} onClick={() => setNotice(null)}><Icon name="close" /></button>
        </div>
      )}
    </FeedbackContext.Provider>
  );
}
