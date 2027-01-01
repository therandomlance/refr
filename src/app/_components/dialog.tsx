"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "refr/trpc/react";
import {
  appendStagedTag,
  collectPendingTags,
  excludedSuggestionPrefixSet,
  excludedSuggestionSet,
  sampleSuggestFileIds,
} from "refr/lib/tag-prompt";
import {
  resolveSuggestionBlacklist,
  splitSuggestionBlacklist,
} from "refr/lib/suggestion-blacklist";
import { Icon } from "./icon";
import { SuggestedTagGroups } from "./suggested-tag-groups";
import { useSelectionTagCounts } from "./tag-actions";
import { TagLabel } from "./tag-label";
import { TagInput } from "./tag-input";

export function Dialog({
  title,
  children,
  onClose,
  wide = false,
  dismissOnBackdrop = true,
  autoFocus = true,
}: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
  wide?: boolean | number;
  dismissOnBackdrop?: boolean;
  /** Focus the first interactive control on open (disable for dialogs like PaletteEditor where focusing a text input pops up the mobile keyboard). */
  autoFocus?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // only a press that starts *and* ends on the backdrop dismisses — a text
  // selection or drag that wanders outside the dialog must not close it
  const pressedBg = useRef(false);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    if (autoFocus) {
      ref.current?.querySelector<HTMLElement>("input, button, [tabindex='0']")?.focus();
    } else {
      ref.current?.focus({ preventScroll: true });
    }
    return () => { if (previous?.isConnected) previous.focus(); };
  }, [autoFocus]);
  return (
    <div
      className="dialog-bg"
      onPointerDown={(e) => { pressedBg.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        if (dismissOnBackdrop && pressedBg.current && e.target === e.currentTarget) onClose();
        pressedBg.current = false;
      }}
    >
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} className="dialog" style={wide ? { maxWidth: typeof wide === "number" ? wide : 1080, width: "calc(100vw - 32px)", maxHeight: "calc(100dvh - 32px)", overflowY: "auto" } : undefined} onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.stopPropagation(); onClose(); }
          if (e.key !== "Tab") return;
          const controls = [...e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex='0']")];
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
        }}>
        <h2 id={titleId} className="mb-3 text-base font-semibold">{title}</h2>
        {children}
      </div>
    </div>
  );
}

/** onKeyDown for a vertical list of picker buttons: ↑/↓ move focus, wrapping. */
export function cycleButtonFocus(e: React.KeyboardEvent<HTMLElement>) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
  const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
  buttons[(i + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
}

export function ConfirmDialog({
  title,
  body,
  confirmLabel = "Confirm",
  danger = false,
  onConfirm,
  onClose,
}: {
  title: string;
  body: React.ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="mb-4 text-sm text-fg-muted">{body}</div>
      <div className="flex justify-end gap-2">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className={`btn ${danger ? "danger" : "primary"}`} onClick={() => { onConfirm(); onClose(); }}>
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}

export function PromptDialog({
  title,
  label,
  initial = "",
  allowEmpty = false,
  onSubmit,
  onClose,
}: {
  title: string;
  label: string;
  initial?: string;
  allowEmpty?: boolean;
  onSubmit: (value: string) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <Dialog title={title} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = value.trim();
          if (allowEmpty || trimmed) { onSubmit(trimmed); onClose(); }
        }}
      >
        <label className="mb-1 block text-xs text-fg-subtle">{label}</label>
        <input ref={ref} className="input mb-4 w-full" value={value} onChange={(e) => setValue(e.target.value)} />
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary">OK</button>
        </div>
      </form>
    </Dialog>
  );
}

export function TagPromptDialog({
  title,
  label,
  confirmLabel = "Add",
  onSubmit,
  onClose,
  suggestFor,
  removeFor,
}: {
  title: string;
  label: string;
  /** Verb for the confirmation button (e.g. "Add" or "Remove"). */
  confirmLabel?: string;
  onSubmit: (tags: string[]) => void;
  onClose: () => void;
  /** file ids of the selection — shows sectioned clickable tag suggestions (viewer-style) */
  suggestFor?: string[];
  /** file ids of the selection (Remove mode) — tallies tags on these files sorted by count desc */
  removeFor?: string[];
}) {
  const [staged, setStaged] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  const sampledSuggestFor = useMemo(() => sampleSuggestFileIds(suggestFor, 64), [suggestFor]);
  const selectionCounts = useSelectionTagCounts(removeFor);
  const settingsQ = api.settings?.get?.useQuery?.(undefined, { staleTime: 60_000 });
  const tagRulesQ = api.tagRules?.get?.useQuery?.(undefined, { staleTime: 5 * 60_000 });
  const mlStatus = api.ml.ready.useQuery(undefined, {
    enabled: sampledSuggestFor.length > 0,
    staleTime: 60_000,
  });
  // Fire suggestions immediately without waiting for ml.ready to resolve (server
  // returns [] in <1ms if ML is disabled, and reads cached embeddings/vectors directly).
  const suggestedQ = api.ml.suggestTagGroupsForFiles.useQuery(
    { fileIds: sampledSuggestFor },
    {
      enabled: sampledSuggestFor.length > 0 && mlStatus.data?.enabled !== false,
      staleTime: 60_000,
    },
  );

  const overrideAncestors = confirmLabel !== "Remove";
  const pendingTags = useMemo(
    () => collectPendingTags(staged, draft, { overrideAncestors, rules: overrideAncestors ? tagRulesQ?.data : undefined }),
    [staged, draft, overrideAncestors, tagRulesQ?.data],
  );
  const blacklistSets = useMemo(
    () =>
      splitSuggestionBlacklist(
        resolveSuggestionBlacklist(settingsQ?.data?.ml?.suggestionBlacklist, tagRulesQ?.data),
      ),
    [settingsQ?.data?.ml?.suggestionBlacklist, tagRulesQ?.data],
  );
  const excludedSuggestions = useMemo(() => {
    const next = excludedSuggestionSet(staged);
    for (const t of blacklistSets.exact) next.add(t);
    return next;
  }, [staged, blacklistSets.exact]);
  const excludedSuggestionPrefixes = useMemo(() => {
    const next = overrideAncestors
      ? excludedSuggestionPrefixSet(staged, tagRulesQ?.data)
      : new Set<string>();
    for (const p of blacklistSets.prefixes) next.add(p);
    return next.size > 0 ? next : undefined;
  }, [staged, overrideAncestors, tagRulesQ?.data, blacklistSets.prefixes]);
  const stagedSet = useMemo(() => new Set(staged), [staged]);
  const visibleTagCounts = useMemo(
    () => (selectionCounts.counts ?? []).filter((t) => !stagedSet.has(t.name)),
    [selectionCounts.counts, stagedSet],
  );

  const keepDialogFocus = () => {
    if (typeof requestAnimationFrame !== "function") return;
    requestAnimationFrame(() => {
      const dialog = bodyRef.current?.closest<HTMLElement>("[role='dialog']");
      if (dialog && !dialog.contains(document.activeElement)) {
        bodyRef.current?.focus({ preventScroll: true });
      }
    });
  };

  const stageTag = (raw: string) => {
    setStaged((prev) =>
      appendStagedTag(prev, raw, { overrideAncestors, rules: overrideAncestors ? tagRulesQ?.data : undefined }),
    );
    keepDialogFocus();
  };

  const removeStaged = (tag: string) => {
    setStaged((prev) => prev.filter((t) => t !== tag));
    keepDialogFocus();
  };

  const confirm = () => {
    if (pendingTags.length === 0) return;
    setConfirmClose(false);
    onSubmit(pendingTags);
    onClose();
  };

  const discard = () => {
    setConfirmClose(false);
    onClose();
  };

  const confirmOrClose = () => {
    if (pendingTags.length > 0) confirm();
    else discard();
  };

  const requestClose = () => {
    if (pendingTags.length === 0) onClose();
    else setConfirmClose(true);
  };

  const actionLabel = pendingTags.length > 0
    ? `${confirmLabel} ${pendingTags.length} tag${pendingTags.length === 1 ? "" : "s"}`
    : `${confirmLabel} tags`;

  return (
    <>
      <Dialog title={title} onClose={requestClose} wide={480}>
        <div
          ref={bodyRef}
          tabIndex={-1}
          className="outline-none"
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && pendingTags.length > 0) {
              e.preventDefault();
              confirm();
            } else if (
              e.key === "Enter" &&
              !e.ctrlKey &&
              !e.metaKey &&
              !e.altKey &&
              !e.shiftKey &&
              draft.trim() === "" &&
              !(e.target as HTMLElement | null)?.closest("button, a, input, select, textarea")
            ) {
              e.preventDefault();
              confirmOrClose();
            }
          }}
        >
          <label className="mb-1 block text-xs text-fg-subtle">{label}</label>
          <TagInput
            autoFocus
            placeholder={
              confirmLabel === "Remove"
                ? "Type tag to remove and press Enter…"
                : "Type tag to add and press Enter…"
            }
            onRawChange={setDraft}
            onCommit={stageTag}
            onEmptyEnter={confirmOrClose}
          />
          {staged.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-1.5" aria-label="Queued tags">
              {staged.map((t) => (
                <span key={t} className="chip" title={t}>
                  <TagLabel tag={t} />
                  <button
                    type="button"
                    className="x"
                    aria-label={`Remove queued tag ${t}`}
                    onClick={() => removeStaged(t)}
                  >
                    <Icon name="close" />
                  </button>
                </span>
              ))}
            </div>
          )}
          {suggestedQ.data && suggestedQ.data.length > 0 && (
            <SuggestedTagGroups
              groups={suggestedQ.data}
              excludeTags={excludedSuggestions}
              excludePrefixes={excludedSuggestionPrefixes}
              heading={
                <div className="mb-2 mt-4 text-xs font-medium uppercase tracking-wide text-fg-subtle">
                  Suggested
                </div>
              }
              className="max-h-[42dvh] overflow-y-auto pr-0.5"
              onPick={stageTag}
            />
          )}
          {removeFor && removeFor.length > 0 && (
            selectionCounts.loading ? (
              <p role="status" className="mt-4 text-xs text-fg-subtle">
                {selectionCounts.progress && selectionCounts.progress.chunkCount > 1
                  ? `Counting tags… (${selectionCounts.progress.processed.toLocaleString()} / ${selectionCounts.progress.total.toLocaleString()})`
                  : "Loading tags…"}
              </p>
            ) : selectionCounts.error ? (
              <p role="alert" className="mt-4 text-xs text-danger">
                Could not load tags for selection.
              </p>
            ) : selectionCounts.counts !== null && selectionCounts.counts.length === 0 ? (
              <p className="mt-4 text-xs text-fg-subtle">
                {selectionCounts.totalFiles === 1
                  ? "This file has no tags."
                  : "None of the selected files have tags."}
              </p>
            ) : visibleTagCounts.length > 0 ? (
              <>
                <div className="mb-2 mt-4 flex items-baseline justify-between gap-2 text-xs font-medium uppercase tracking-wide text-fg-subtle">
                  <span>Tags in selection</span>
                  <span className="font-normal normal-case tabular-nums">
                    {visibleTagCounts.length.toLocaleString()} tag{visibleTagCounts.length === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="flex max-h-[42dvh] flex-wrap gap-1.5 overflow-y-auto pr-0.5" aria-label="Tags in selection">
                  {visibleTagCounts.map((t) => (
                    <button
                      type="button"
                      key={t.name}
                      title={
                        selectionCounts.totalFiles > 1
                          ? `${t.name} — on ${t.count.toLocaleString()} of ${selectionCounts.totalFiles.toLocaleString()} files`
                          : t.name
                      }
                      className="chip max-w-full cursor-pointer border border-dashed border-line-strong pr-2.5 transition-colors hover:border-danger hover:bg-surface-3"
                      onClick={() => stageTag(t.name)}
                    >
                      <span className="text-fg-subtle" aria-hidden="true">−</span>
                      <TagLabel tag={t.name} />
                      <span className="ml-0.5 text-[11px] font-normal tabular-nums text-fg-subtle">
                        {t.count.toLocaleString()}
                      </span>
                    </button>
                  ))}
                </div>
              </>
            ) : null
          )}
          <div className="mt-4 flex items-center justify-end gap-2">
            <button type="button" className="btn" onClick={discard}>Cancel</button>
            <button type="button" className="btn primary" disabled={pendingTags.length === 0} onClick={confirm}>
              {actionLabel}
            </button>
          </div>
        </div>
      </Dialog>
      {confirmClose && (
        <Dialog
          title={`${confirmLabel} ${pendingTags.length} tag${pendingTags.length === 1 ? "" : "s"}?`}
          onClose={() => setConfirmClose(false)}
        >
          <p className="mb-2 text-sm text-fg-muted">
            You have {pendingTags.length} tag{pendingTags.length === 1 ? "" : "s"} queued. Apply before closing?
          </p>
          <div className="mb-4 flex flex-wrap gap-1.5">
            {pendingTags.map((t) => (
              <span key={t} className="chip pr-2.5" title={t}><TagLabel tag={t} /></span>
            ))}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="btn" onClick={() => setConfirmClose(false)}>Keep editing</button>
            <button type="button" className="btn" onClick={discard}>Discard</button>
            <button type="button" className="btn primary" onClick={confirm}>{actionLabel}</button>
          </div>
        </Dialog>
      )}
    </>
  );
}
