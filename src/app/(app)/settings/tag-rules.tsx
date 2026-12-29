"use client";

import { useMemo, useRef, useState } from "react";
import { api } from "refr/trpc/react";
import { ConfirmDialog, Dialog } from "refr/app/_components/dialog";
import { Icon } from "refr/app/_components/icon";
import { Hint } from "refr/app/_components/hint";
import { TagInput } from "refr/app/_components/tag-input";
import { useActionFeedback } from "refr/app/_components/action-feedback";
import { normalize } from "refr/lib/tag-names";
import { Highlight } from "./highlight";
import {
  addFolderImplication,
  addImplication,
  addTagToExclusivityRule,
  createExclusivityRuleId,
  EMPTY_RULES,
  groupAliasesByTarget,
  groupAllImplicationsByImplied,
  normalizeFolderPath,
  removeAliasTarget,
  removeExclusivityRule,
  removeFolderImplication,
  removeImplication,
  removeImpliedTarget,
  removeTagFromExclusivityRule,
  sanitizeRules,
  setExclusivityMode,
  validateRules,
  type ExclusivityMode,
  type ExclusivityRule,
  type TagRules,
} from "refr/lib/tag-rules";

type Section = "implications" | "aliases" | "exclusivity";
type TriggerKind = "tag" | "folder";

type PendingRemoval =
  | { kind: "implication-trigger"; trigger: string; implied: string }
  | { kind: "implication-folder"; folder: string; implied: string }
  | { kind: "implication-target"; implied: string; count: number }
  | { kind: "alias-shorthand"; from: string; target: string }
  | { kind: "alias-target"; target: string; count: number }
  | { kind: "exclusivity-rule"; id: string; tags: string[] };

function splitPath(value: string): { ns: string; leaf: string } {
  const i = value.lastIndexOf("/");
  return i === -1 ? { ns: "", leaf: value } : { ns: value.slice(0, i + 1), leaf: value.slice(i + 1) };
}

function TagPath({ tag }: { tag: string }) {
  const { ns, leaf } = splitPath(tag);
  return (
    <span className="tag-rules-path">
      {ns && <span className="ns">{ns}</span>}
      <span className="leaf">{leaf}</span>
    </span>
  );
}

function FolderPath({ folder }: { folder: string }) {
  const { ns, leaf } = splitPath(folder);
  return (
    <span className="tag-rules-folder-path">
      {ns && <span className="ns">{ns}</span>}
      <span className="leaf">{leaf}</span>
    </span>
  );
}

/**
 * Settings → Tags: editor for implications (`[tag & folder triggers] ⇒ implied`),
 * aliases (`[shorthands] → target`), and mutual exclusivity (discrete unordered
 * sets of tags, hard or soft).
 */
export function TagRulesEditor({
  aliases = [],
  onOpenMaintenance,
}: {
  aliases?: string[];
  onOpenMaintenance?: () => void;
}) {
  const utils = api.useUtils();
  const notify = useActionFeedback();
  const rulesQ = api.tagRules.get.useQuery();
  const save = api.tagRules.save.useMutation({
    meta: { customFeedback: true },
    onSuccess: (rules) => {
      utils.tagRules.get.setData(undefined, rules);
      setDraftExcl((prev) =>
        prev && rules.exclusivities.some((r) => r.id === prev.id) ? null : prev,
      );
      // aliases also apply to timeline-excluded tags; exclusivity affects suggestions & maintenance count
      void utils.files.invalidate();
      void utils.search.invalidate();
      void utils.ml.invalidate();
      void utils.tags.countHardExclusivityConflicts.invalidate();
    },
  });
  const apply = api.tagRules.applyToExisting.useMutation({
    meta: { customFeedback: true },
    onSuccess: ({ renamedTags, changedFiles }) => {
      setUnapplied(false);
      void utils.invalidate();
      notify({
        message: renamedTags || changedFiles
          ? `Renamed ${renamedTags} tag${renamedTags === 1 ? "" : "s"}, updated ${changedFiles} file${changedFiles === 1 ? "" : "s"}.`
          : "Everything already follows the rules.",
      });
    },
  });

  const [tab, setTab] = useState<Section>("implications");
  const [triggerKind, setTriggerKind] = useState<TriggerKind>("tag");
  const [query, setQuery] = useState("");
  const [selectedByTab, setSelectedByTab] = useState<Record<"implications" | "aliases", string | null>>({
    implications: null,
    aliases: null,
  });
  // unsaved target newly added via `+` before its first trigger/shorthand is committed
  const [draftTarget, setDraftTarget] = useState<{ section: "implications" | "aliases"; tag: string } | null>(null);
  // unsaved exclusivity set newly created via `+ New set` before its first tag is committed
  const [draftExcl, setDraftExcl] = useState<ExclusivityRule | null>(null);
  const [exclDrafts, setExclDrafts] = useState<Record<string, string>>({});
  const [exclGens, setExclGens] = useState<Record<string, number>>({});
  const [addingTarget, setAddingTarget] = useState(false);
  const [sourceDraft, setSourceDraft] = useState("");
  const [sourceGen, setSourceGen] = useState(0);
  const [sourceSeed, setSourceSeed] = useState<{ text: string; key: number; open?: boolean; focus?: boolean } | null>(null);
  const [problems, setProblems] = useState<{ section: Section; list: string[] } | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null);
  const [confirmApply, setConfirmApply] = useState(false);
  const [unapplied, setUnapplied] = useState(false);

  const sourceInputWrapRef = useRef<HTMLDivElement>(null);
  const exclInputWrapRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const focusSourceInput = () => {
    requestAnimationFrame(() => sourceInputWrapRef.current?.querySelector("input")?.focus());
  };
  const focusExclInput = (id: string) => {
    requestAnimationFrame(() => exclInputWrapRefs.current[id]?.querySelector("input")?.focus());
  };

  const rules = rulesQ.data ?? EMPTY_RULES;
  const isImp = tab === "implications";
  const isExcl = tab === "exclusivity";
  const hasHardExcl = rules.exclusivities.some((r) => r.mode === "hard" && r.tags.length >= 2);
  const hardConflictsQ = api.tags.countHardExclusivityConflicts.useQuery(undefined, {
    enabled: isExcl && hasHardExcl,
  });
  const unresolvedFolder = (p: string) => !p.startsWith("/") && !aliases.includes(p.split("/")[0]!.toLowerCase());

  const impGroupsAll = useMemo(
    () => groupAllImplicationsByImplied(rules.implications, rules.folderImplications),
    [rules.implications, rules.folderImplications],
  );
  const aliasGroupsAll = useMemo(() => groupAliasesByTarget(rules.aliases), [rules.aliases]);

  const exclRules = useMemo(() => {
    const base = rules.exclusivities ?? [];
    const merged = draftExcl && !base.some((r) => r.id === draftExcl.id) ? [draftExcl, ...base] : base;
    const q = query.trim().toLowerCase();
    if (!q) return merged;
    return merged.filter(
      (r) =>
        r.mode.includes(q) ||
        r.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [rules.exclusivities, draftExcl, query]);

  const groups = useMemo(() => {
    if (tab === "exclusivity") return [];
    const base = isImp
      ? impGroupsAll.map(({ implied, triggers, folders }) => ({
          target: implied,
          items: triggers,
          folders,
          totalCount: triggers.length + folders.length,
        }))
      : aliasGroupsAll.map(({ target, shorthands }) => ({
          target,
          items: shorthands,
          folders: [] as string[],
          totalCount: shorthands.length,
        }));

    const merged =
      draftTarget?.section === tab && !base.some((g) => g.target === draftTarget.tag)
        ? [...base, { target: draftTarget.tag, items: [], folders: [], totalCount: 0 }].sort((a, b) => a.target.localeCompare(b.target))
        : base;

    const q = query.trim().toLowerCase();
    if (!q) return merged;
    return merged
      .map((g) => {
        const targetHit = g.target.toLowerCase().includes(q);
        const itemHits = g.items.filter((item) => item.toLowerCase().includes(q));
        const folderHits = g.folders.filter((folder) => folder.toLowerCase().includes(q));
        if (!targetHit && itemHits.length === 0 && folderHits.length === 0) return null;
        return {
          target: g.target,
          items: targetHit ? g.items : itemHits,
          folders: targetHit ? g.folders : folderHits,
          totalCount: g.totalCount,
        };
      })
      .filter((g): g is { target: string; items: string[]; folders: string[]; totalCount: number } => g !== null);
  }, [isImp, impGroupsAll, aliasGroupsAll, draftTarget, tab, query]);

  const preferred = tab === "exclusivity" ? null : selectedByTab[tab];
  const active = groups.find((g) => g.target === preferred) ?? groups[0] ?? null;

  /** Validate + save. Returns false (and shows errors under `section`) when invalid. */
  const commit = (next: TagRules, section: Section): boolean => {
    const clean = sanitizeRules(next);
    const errors = validateRules(clean);
    setProblems(errors.length ? { section, list: errors } : null);
    if (errors.length) return false;
    save.mutate(clean, { onError: (e) => setProblems({ section, list: e.message.split("\n") }) });
    return true;
  };

  const removeSaved = (next: TagRules, section: Section, message: string) => {
    const before = rules;
    if (commit(next, section)) {
      notify({ message, undo: async () => { await save.mutateAsync(before); } });
    }
  };

  const selectTarget = (target: string) => {
    if (tab === "exclusivity") return;
    setSelectedByTab((prev) => ({ ...prev, [tab]: target }));
    if (draftTarget && (draftTarget.section !== tab || draftTarget.tag !== target)) {
      setDraftTarget(null);
    }
    setProblems(null);
  };

  const switchTab = (next: Section) => {
    setTab(next);
    setAddingTarget(false);
    setDraftTarget(null);
    setDraftExcl(null);
    setSourceDraft("");
    setSourceSeed(null);
    setSourceGen((g) => g + 1);
    setProblems(null);
  };

  const addNewExclSet = () => {
    setProblems(null);
    if (draftExcl) return;
    const id = createExclusivityRuleId(rules);
    setDraftExcl({ id, mode: "soft", tags: [] });
  };

  const changeExclMode = (rule: ExclusivityRule, mode: ExclusivityMode) => {
    if (rule.mode === mode) return;
    if (draftExcl?.id === rule.id && rule.tags.length === 0) {
      setDraftExcl({ ...draftExcl, mode });
      return;
    }
    commit(setExclusivityMode(rules, rule.id, mode), "exclusivity");
  };

  const addExclTag = (rule: ExclusivityRule, rawValue: string, suggestion?: string) => {
    const tag = normalize(suggestion ?? rawValue);
    if (!tag) return;
    if (rule.tags.includes(tag)) {
      setProblems(null);
      setExclDrafts((prev) => ({ ...prev, [rule.id]: "" }));
      setExclGens((prev) => ({ ...prev, [rule.id]: (prev[rule.id] ?? 0) + 1 }));
      focusExclInput(rule.id);
      return;
    }
    const next = addTagToExclusivityRule(rules, rule.id, tag, rule.mode);
    if (!commit(next, "exclusivity")) return;
    if (draftExcl?.id === rule.id) {
      setDraftExcl({
        ...draftExcl,
        tags: [...new Set([...draftExcl.tags, tag])].sort(),
      });
    }
    setExclDrafts((prev) => ({ ...prev, [rule.id]: "" }));
    setExclGens((prev) => ({ ...prev, [rule.id]: (prev[rule.id] ?? 0) + 1 }));
    focusExclInput(rule.id);
  };

  const removeExclTag = (rule: ExclusivityRule, tag: string) => {
    const next = removeTagFromExclusivityRule(rules, rule.id, tag);
    removeSaved(next, "exclusivity", `Removed ${tag} from exclusivity set.`);
  };

  const switchTriggerKind = (next: TriggerKind) => {
    if (next === triggerKind) {
      focusSourceInput();
      return;
    }
    setTriggerKind(next);
    setSourceDraft("");
    setSourceSeed(null);
    setSourceGen((g) => g + 1);
    setProblems(null);
    focusSourceInput();
  };

  const addNewTarget = (raw: string, suggestion?: string) => {
    if (tab === "exclusivity") return;
    const target = normalize(suggestion ?? raw);
    if (!target) return;
    setAddingTarget(false);
    setProblems(null);
    const exists = isImp
      ? impGroupsAll.some((g) => g.implied === target)
      : aliasGroupsAll.some((g) => g.target === target);
    if (!exists) setDraftTarget({ section: tab, tag: target });
    else setDraftTarget(null);
    setSelectedByTab((prev) => ({ ...prev, [tab]: target }));
    focusSourceInput();
  };

  const submitSource = (rawValue: string, suggestion?: string) => {
    if (!active) return;

    if (isImp && triggerKind === "folder") {
      const folder = normalizeFolderPath(suggestion ?? rawValue);
      if (!folder) return;
      if ((rules.folderImplications[folder] ?? []).includes(active.target)) {
        setProblems(null);
        setSourceDraft("");
        setSourceSeed(null);
        setSourceGen((g) => g + 1);
        focusSourceInput();
        return;
      }
      const next = addFolderImplication(rules, folder, active.target);
      if (!commit(next, tab)) return;
      setUnapplied(true);
      setSourceDraft("");
      setSourceSeed(null);
      setSourceGen((g) => g + 1);
      if (draftTarget?.section === tab && draftTarget.tag === active.target) {
        setDraftTarget(null);
      }
      focusSourceInput();
      return;
    }

    const item = normalize(suggestion ?? rawValue);
    if (!item) return;

    if (item === active.target) {
      setProblems({
        section: tab,
        list: [isImp ? `"${item}" can't imply itself.` : `"${item}" can't alias to itself.`],
      });
      return;
    }

    const alreadyPresent = isImp
      ? (rules.implications[item] ?? []).includes(active.target)
      : rules.aliases[item] === active.target;
    if (alreadyPresent) {
      setProblems(null);
      setSourceDraft("");
      setSourceSeed(null);
      setSourceGen((g) => g + 1);
      focusSourceInput();
      return;
    }

    const next = isImp
      ? addImplication(rules, item, active.target)
      : { ...rules, aliases: { ...rules.aliases, [item]: active.target } };

    if (!commit(next, tab)) return;
    setUnapplied(true);
    setSourceDraft("");
    setSourceSeed(null);
    setSourceGen((g) => g + 1);
    if (draftTarget?.section === tab && draftTarget.tag === active.target) {
      setDraftTarget(null);
    }
    focusSourceInput();
  };

  const executeRemoval = (r: PendingRemoval) => {
    if (r.kind === "implication-trigger") {
      removeSaved(
        removeImplication(rules, r.trigger, r.implied),
        "implications",
        `${r.trigger} no longer implies ${r.implied}.`,
      );
      return;
    }
    if (r.kind === "implication-folder") {
      removeSaved(
        removeFolderImplication(rules, r.folder, r.implied),
        "implications",
        `${r.folder} no longer implies ${r.implied}.`,
      );
      return;
    }
    if (r.kind === "implication-target") {
      if (draftTarget?.section === "implications" && draftTarget.tag === r.implied) {
        setDraftTarget(null);
      }
      if (r.count > 0) {
        removeSaved(
          removeImpliedTarget(rules, r.implied),
          "implications",
          `Removed implications for ${r.implied}.`,
        );
      }
      return;
    }
    if (r.kind === "alias-shorthand") {
      const next = { ...rules.aliases };
      delete next[r.from];
      removeSaved({ ...rules, aliases: next }, "aliases", `Removed alias ${r.from}.`);
      return;
    }
    if (r.kind === "exclusivity-rule") {
      if (draftExcl?.id === r.id) {
        setDraftExcl(null);
        return;
      }
      removeSaved(
        removeExclusivityRule(rules, r.id),
        "exclusivity",
        "Removed exclusivity set.",
      );
      return;
    }
    if (draftTarget?.section === "aliases" && draftTarget.tag === r.target) {
      setDraftTarget(null);
    }
    if (r.count > 0) {
      removeSaved(
        removeAliasTarget(rules, r.target),
        "aliases",
        `Removed aliases for ${r.target}.`,
      );
    }
  };

  if (!rulesQ.data) return <p className="text-sm text-fg-subtle">Loading…</p>;

  const aliasTotal = Object.keys(rules.aliases).length;
  const exclTotal = (rules.exclusivities ?? []).length;
  const hasAnyRules = aliasTotal > 0 || impGroupsAll.length > 0;
  const activeProblems = problems?.section === tab ? problems.list : [];

  const paneMeta = active
    ? isImp
      ? [
          active.folders.length > 0 ? `${active.folders.length} folder${active.folders.length === 1 ? "" : "s"}` : "",
          active.items.length > 0 ? `${active.items.length} tag${active.items.length === 1 ? "" : "s"}` : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : `${active.items.length} shorthand${active.items.length === 1 ? "" : "s"}`
    : "";

  return (
    <div className="tag-rules-studio">
      <div className="tag-rules-toolbar">
        <div className="seg" role="tablist" aria-label="Tag rule type">
          <button
            type="button"
            role="tab"
            aria-selected={isImp}
            className={isImp ? "on" : ""}
            onClick={() => switchTab("implications")}
          >
            <Highlight text="Implications" />
            <span className="ml-1.5 text-[11px] tabular-nums text-fg-subtle">{impGroupsAll.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "aliases"}
            className={tab === "aliases" ? "on" : ""}
            onClick={() => switchTab("aliases")}
          >
            <Highlight text="Aliases" />
            <span className="ml-1.5 text-[11px] tabular-nums text-fg-subtle">{aliasTotal}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isExcl}
            className={isExcl ? "on" : ""}
            onClick={() => switchTab("exclusivity")}
          >
            <Highlight text="Exclusivity" />
            <span className="ml-1.5 text-[11px] tabular-nums text-fg-subtle">{exclTotal}</span>
          </button>
        </div>

        <div className="tag-rules-search">
          <Icon name="search" size={14} />
          <input
            type="search"
            className="input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
            placeholder={
              isImp
                ? "Filter tags or folders…"
                : isExcl
                  ? "Filter sets by tag or mode…"
                  : "Filter…"
            }
            aria-label="Filter tag rules"
          />
          {query && (
            <button
              type="button"
              className="tag-rules-search-clear"
              aria-label="Clear filter"
              onClick={() => setQuery("")}
            >
              <Icon name="close" size={13} />
            </button>
          )}
        </div>
      </div>

      {isExcl ? (
        <div className="tag-rules-excl-panel">
          <div className="tag-rules-pane-head">
            <span className="tag-rules-pane-title">
              <Highlight text="Mutually exclusive sets" />
              <Hint text="Tags in a set (and their subtags) won't be suggested together. Hard rules also overwrite conflicting tags on manual add; soft rules allow both." />
            </span>
            <button
              type="button"
              className="btn sm"
              disabled={draftExcl !== null}
              onClick={addNewExclSet}
            >
              <Icon name="plus" size={14} />
              <Highlight text="New set" />
            </button>
          </div>

          {activeProblems.length > 0 && (
            <div role="alert" className="border-b border-line px-3 py-2 text-xs text-danger">
              {activeProblems.map((p) => <p key={p}>{p}</p>)}
            </div>
          )}

          <div className="tag-rules-excl-list scroll-thin">
            {exclRules.length > 0 ? (
              exclRules.map((rule) => {
                const isDraft = draftExcl?.id === rule.id;
                const draftVal = exclDrafts[rule.id] ?? "";
                const gen = exclGens[rule.id] ?? 0;
                const tooSmall = rule.tags.length < 2;
                return (
                  <section key={rule.id} className={`tag-rules-excl-card ${rule.mode}`}>
                    <div className="tag-rules-excl-card-head">
                      <div className="tag-rules-excl-mode-wrap">
                        <div className="seg seg-sm" role="group" aria-label="Exclusivity enforcement mode">
                          <button
                            type="button"
                            className={rule.mode === "soft" ? "on" : ""}
                            aria-pressed={rule.mode === "soft"}
                            title="Suppresses suggestions; tags can still be added together manually"
                            onClick={() => changeExclMode(rule, "soft")}
                          >
                            <Highlight text="Soft" />
                          </button>
                          <button
                            type="button"
                            className={rule.mode === "hard" ? "on" : ""}
                            aria-pressed={rule.mode === "hard"}
                            title="Suppresses suggestions and overwrites conflicting tags when added manually"
                            onClick={() => changeExclMode(rule, "hard")}
                          >
                            <Highlight text="Hard" />
                          </button>
                        </div>
                        <span className="tag-rules-excl-mode-desc">
                          {rule.mode === "hard" ? "Overwrites on add" : "Suggestions only"}
                        </span>
                      </div>

                      <div className="tag-rules-excl-card-meta">
                        {tooSmall && (
                          <span className="tag-rules-excl-pill warn" title="Add at least 2 tags for this rule to take effect">
                            {rule.tags.length === 0 ? "Empty" : "Add ≥ 2 tags"}
                          </span>
                        )}
                        <button
                          type="button"
                          className="tag-rules-del"
                          aria-label="Remove exclusivity set"
                          title="Remove set"
                          onClick={() => {
                            if (isDraft || rule.tags.length === 0) {
                              setDraftExcl(null);
                            } else {
                              setPendingRemoval({ kind: "exclusivity-rule", id: rule.id, tags: rule.tags });
                            }
                          }}
                        >
                          <Icon name="close" size={14} />
                        </button>
                      </div>
                    </div>

                    <div className="tag-rules-excl-chips">
                      {rule.tags.length > 0 ? (
                        rule.tags.map((tag) => (
                          <span key={tag} className="tag-rules-excl-chip">
                            <TagPath tag={tag} />
                            <button
                              type="button"
                              className="tag-rules-excl-chip-del"
                              aria-label={`Remove ${tag} from set`}
                              title={`Remove ${tag}`}
                              onClick={() => removeExclTag(rule, tag)}
                            >
                              <Icon name="close" size={12} />
                            </button>
                          </span>
                        ))
                      ) : (
                        <span className="tag-rules-excl-placeholder">
                          Add tags below that shouldn&rsquo;t be suggested together.
                        </span>
                      )}
                    </div>

                    <form
                      className="tag-rules-excl-add"
                      onSubmit={(e) => {
                        e.preventDefault();
                        addExclTag(rule, draftVal);
                      }}
                    >
                      <div
                        ref={(el) => {
                          exclInputWrapRefs.current[rule.id] = el;
                        }}
                        className="tag-rules-form-field"
                      >
                        <TagInput
                          key={`excl-${rule.id}-${gen}`}
                          autoFocus={isDraft}
                          keepOnCommit
                          placeholder="Add tag to set…"
                          onRawChange={(raw) => setExclDrafts((prev) => ({ ...prev, [rule.id]: raw }))}
                          onCommit={(raw, suggestion) => addExclTag(rule, raw, suggestion)}
                        />
                      </div>
                      <button type="submit" className="btn sm" disabled={!draftVal.trim()}>
                        Add
                      </button>
                    </form>
                  </section>
                );
              })
            ) : (
              <div className="tag-rules-empty">
                <p>{query ? "No matching sets." : "No mutual exclusivity sets yet."}</p>
                {!query && (
                  <button type="button" className="btn sm mt-2.5" onClick={addNewExclSet}>
                    <Icon name="plus" size={14} />
                    New set
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
      <div className="tag-rules-split">
        {/* Left column: implied / target tag selector */}
        <div className="tag-rules-targets">
          <div className="tag-rules-pane-head">
            <span className="tag-rules-pane-title">
              <Highlight text={isImp ? "Implied tag" : "Target tag"} />
              <Hint
                text={
                  isImp
                    ? "When a file gets any trigger tag (or a tag beneath it), or is scanned inside a trigger folder (or a subfolder), it also gets the implied tag, transitively. Files that already carry the implied tag or one of its children are left alone."
                    : "Typing a shorthand while tagging or searching swaps it for the target tag. Also works as a prefix: fig/arms becomes reference/figure/arms."
                }
              />
            </span>
            <button
              type="button"
              className="btn ghost tag-rules-icon-btn"
              aria-label={isImp ? "Add implied tag" : "Add target tag"}
              title={isImp ? "Add implied tag" : "Add target tag"}
              onClick={() => setAddingTarget((v) => !v)}
            >
              <Icon name="plus" size={15} />
            </button>
          </div>

          {addingTarget && (
            <div className="tag-rules-form tag-rules-target-add">
              <div className="tag-rules-form-field">
                <TagInput
                  autoFocus
                  placeholder={isImp ? "Implied tag…" : "Target tag…"}
                  onEscape={() => setAddingTarget(false)}
                  onCommit={(raw, suggestion) => addNewTarget(raw, suggestion)}
                />
              </div>
              <button
                type="button"
                className="btn ghost tag-rules-icon-btn"
                aria-label="Cancel"
                onClick={() => setAddingTarget(false)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          )}

          <div className="tag-rules-target-list scroll-thin">
            {groups.length > 0 ? (
              groups.map(({ target, totalCount }) => {
                const { ns, leaf } = splitPath(target);
                const selected = active?.target === target;
                return (
                  <div key={target} className={`tag-rules-target-row ${selected ? "sel" : ""}`}>
                    <button
                      type="button"
                      className="tag-rules-target-select"
                      onClick={() => selectTarget(target)}
                    >
                      <span className="tag-rules-count">{totalCount}</span>
                      <span className="tag-rules-target-text">
                        {ns && <span className="tag-rules-ns">{ns}</span>}
                        <span className="tag-rules-leaf">{leaf}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="tag-rules-del"
                      aria-label={`Remove ${target}`}
                      title="Remove"
                      onClick={() =>
                        setPendingRemoval(
                          isImp
                            ? { kind: "implication-target", implied: target, count: totalCount }
                            : { kind: "alias-target", target, count: totalCount },
                        )
                      }
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </div>
                );
              })
            ) : (
              <p className="tag-rules-empty">{query ? "No matches." : "None yet."}</p>
            )}
          </div>
        </div>

        {/* Right column: triggers (tags + folders) or shorthands for the selected tag */}
        <div className="tag-rules-sources">
          <div className="tag-rules-pane-head">
            <span className="tag-rules-pane-title">
              {active ? <TagPath tag={active.target} /> : <Highlight text={isImp ? "Triggers" : "Shorthands"} />}
            </span>
            {paneMeta && <span className="tag-rules-pane-meta">{paneMeta}</span>}
          </div>

          {active ? (
            <>
              <form
                className={`tag-rules-form ${isImp ? "has-kind-toggle" : ""}`}
                onSubmit={(e) => {
                  e.preventDefault();
                  submitSource(sourceDraft);
                }}
              >
                {isImp && (
                  <div className="seg seg-sm" role="group" aria-label="Trigger type">
                    <button
                      type="button"
                      className={triggerKind === "tag" ? "on" : ""}
                      aria-pressed={triggerKind === "tag"}
                      title="Trigger when a file gets a tag"
                      onClick={() => switchTriggerKind("tag")}
                    >
                      <Icon name="tag" size={12} />
                      Tag
                    </button>
                    <button
                      type="button"
                      className={triggerKind === "folder" ? "on" : ""}
                      aria-pressed={triggerKind === "folder"}
                      title="Trigger for files inside a folder"
                      onClick={() => switchTriggerKind("folder")}
                    >
                      <Icon name="folder" size={12} />
                      Folder
                    </button>
                  </div>
                )}

                <div ref={sourceInputWrapRef} className="tag-rules-form-field">
                  {isImp ? (
                    <TagInput
                      key={`src-${tab}-${triggerKind}-${active.target}-${sourceGen}`}
                      keepOnCommit
                      pathsOnly={triggerKind === "folder"}
                      seed={sourceSeed}
                      placeholder={triggerKind === "folder" ? "alias, alias/folder or /path…" : "Add trigger tag…"}
                      onRawChange={(raw) => {
                        if (triggerKind === "tag" && raw.toLowerCase().startsWith("path:")) {
                          const rest = raw.slice(5);
                          const nextKey = sourceGen + 1;
                          setTriggerKind("folder");
                          setSourceDraft(rest);
                          setSourceSeed({ text: rest, key: nextKey, open: true, focus: true });
                          setSourceGen(nextKey);
                          return;
                        }
                        setSourceDraft(raw);
                      }}
                      onCommit={(raw, suggestion) => submitSource(raw, suggestion)}
                    />
                  ) : (
                    <input
                      className="input"
                      placeholder="Add shorthand…"
                      aria-label="Add shorthand"
                      value={sourceDraft}
                      onChange={(e) => setSourceDraft(e.target.value)}
                    />
                  )}
                </div>
                <button type="submit" className="btn sm" disabled={!sourceDraft.trim()}>
                  Add
                </button>
              </form>

              {activeProblems.length > 0 && (
                <div role="alert" className="border-b border-line px-3 py-2 text-xs text-danger">
                  {activeProblems.map((p) => <p key={p}>{p}</p>)}
                </div>
              )}

              <div className="tag-rules-source-list scroll-thin">
                {isImp ? (
                  active.folders.length > 0 || active.items.length > 0 ? (
                    <>
                      {active.folders.length > 0 && (
                        <>
                          <div className="tag-rules-subhead">
                            <Icon name="folder" size={12} />
                            <span><Highlight text="Folders" /></span>
                            <span className="tag-rules-subhead-count">{active.folders.length}</span>
                          </div>
                          {active.folders.map((folder) => (
                            <div key={`folder:${folder}`} className="tag-rules-source-row">
                              <div className="tag-rules-source-main">
                                <span className="tag-rules-kind-icon folder" title="Folder trigger (includes subfolders)">
                                  <Icon name="folder" size={14} />
                                </span>
                                <FolderPath folder={folder} />
                                {unresolvedFolder(folder) && (
                                  <span
                                    className="tag-rules-warn"
                                    title="No library has this alias, so this rule won't match any files"
                                  >
                                    No such library
                                  </span>
                                )}
                              </div>
                              <button
                                type="button"
                                className="tag-rules-del"
                                aria-label={`Remove folder ${folder}`}
                                title="Remove"
                                onClick={() =>
                                  setPendingRemoval({ kind: "implication-folder", folder, implied: active.target })
                                }
                              >
                                <Icon name="close" size={14} />
                              </button>
                            </div>
                          ))}
                        </>
                      )}

                      {active.items.length > 0 && (
                        <>
                          {active.folders.length > 0 && (
                            <div className="tag-rules-subhead">
                              <Icon name="tag" size={12} />
                              <span><Highlight text="Tags" /></span>
                              <span className="tag-rules-subhead-count">{active.items.length}</span>
                            </div>
                          )}
                          {active.items.map((item) => (
                            <div key={`tag:${item}`} className="tag-rules-source-row">
                              <div className="tag-rules-source-main">
                                <span className="tag-rules-kind-icon tag" title="Tag trigger">
                                  <Icon name="tag" size={13} />
                                </span>
                                <TagPath tag={item} />
                              </div>
                              <button
                                type="button"
                                className="tag-rules-del"
                                aria-label={`Remove ${item}`}
                                title="Remove"
                                onClick={() =>
                                  setPendingRemoval({ kind: "implication-trigger", trigger: item, implied: active.target })
                                }
                              >
                                <Icon name="close" size={14} />
                              </button>
                            </div>
                          ))}
                        </>
                      )}
                    </>
                  ) : (
                    <p className="tag-rules-empty">No tag or folder triggers yet.</p>
                  )
                ) : active.items.length > 0 ? (
                  active.items.map((item) => (
                    <div key={item} className="tag-rules-source-row">
                      <span className="tag-rules-code">{item}</span>
                      <button
                        type="button"
                        className="tag-rules-del"
                        aria-label={`Remove ${item}`}
                        title="Remove"
                        onClick={() =>
                          setPendingRemoval({ kind: "alias-shorthand", from: item, target: active.target })
                        }
                      >
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                  ))
                ) : (
                  <p className="tag-rules-empty">No shorthands yet.</p>
                )}
              </div>
            </>
          ) : (
            <p className="tag-rules-empty">
              {isImp ? "Add an implied tag to get started." : "Add a target tag to get started."}
            </p>
          )}
        </div>
      </div>
      )}

      <div className="tag-rules-footer">
        {isExcl ? (
          hardConflictsQ.data && hardConflictsQ.data.links > 0 ? (
            <>
              <span className="text-xs text-fg-muted">
                <b>{hardConflictsQ.data.links.toLocaleString()}</b> conflicting{" "}
                {hardConflictsQ.data.links === 1 ? "tag" : "tags"} across{" "}
                <b>{hardConflictsQ.data.files.toLocaleString()}</b>{" "}
                {hardConflictsQ.data.files === 1 ? "image" : "images"}
              </span>
              {onOpenMaintenance && (
                <button type="button" className="btn sm" onClick={onOpenMaintenance}>
                  Clean up in Maintenance →
                </button>
              )}
            </>
          ) : (
            <span className="text-xs text-fg-subtle">
              Existing conflicts on hard rules can be cleaned up in{" "}
              {onOpenMaintenance ? (
                <button type="button" className="text-fg-muted underline hover:text-fg" onClick={onOpenMaintenance}>
                  Backup &amp; maintenance
                </button>
              ) : (
                "Backup & maintenance"
              )}
              .
            </span>
          )
        ) : (
          <>
            <Hint text="Apply current aliases, tag implications, and folder implications to existing files." />
            <button
              type="button"
              className={`btn ${unapplied ? "primary" : ""}`}
              disabled={apply.isPending || !hasAnyRules}
              onClick={() => setConfirmApply(true)}
            >
              {apply.isPending ? "Applying…" : <Highlight text="Apply to existing files" />}
            </button>
          </>
        )}
      </div>

      {pendingRemoval && (
        <ConfirmDialog
          title={
            pendingRemoval.kind === "implication-trigger"
              ? "Remove implication?"
              : pendingRemoval.kind === "implication-folder"
                ? "Remove folder implication?"
                : pendingRemoval.kind === "implication-target"
                  ? "Remove implied tag?"
                  : pendingRemoval.kind === "alias-shorthand"
                    ? "Remove alias?"
                    : pendingRemoval.kind === "exclusivity-rule"
                      ? "Remove exclusivity set?"
                      : "Remove aliases?"
          }
          body={
            pendingRemoval.kind === "implication-trigger" ? (
              <>Remove implication <b>{pendingRemoval.trigger}</b> ⇒ <b>{pendingRemoval.implied}</b>?</>
            ) : pendingRemoval.kind === "implication-folder" ? (
              <>Remove folder implication <code>{pendingRemoval.folder}</code> ⇒ <b>{pendingRemoval.implied}</b>?</>
            ) : pendingRemoval.kind === "implication-target" ? (
              pendingRemoval.count === 0 ? (
                <>Remove <b>{pendingRemoval.implied}</b>?</>
              ) : (
                <>
                  Remove {pendingRemoval.count === 1 ? "the implication" : <>all <b>{pendingRemoval.count}</b> implications</>} targeting <b>{pendingRemoval.implied}</b>?
                </>
              )
            ) : pendingRemoval.kind === "alias-shorthand" ? (
              <>Remove alias <code>{pendingRemoval.from}</code> → <b>{pendingRemoval.target}</b>?</>
            ) : pendingRemoval.kind === "exclusivity-rule" ? (
              <>
                Remove the exclusivity set containing{" "}
                <b>{pendingRemoval.tags.join(", ")}</b>? Existing tags on images are not changed.
              </>
            ) : pendingRemoval.count === 0 ? (
              <>Remove <b>{pendingRemoval.target}</b>?</>
            ) : (
              <>
                Remove {pendingRemoval.count === 1 ? "the alias" : <>all <b>{pendingRemoval.count}</b> aliases</>} pointing to <b>{pendingRemoval.target}</b>?
              </>
            )
          }
          confirmLabel="Remove"
          danger
          onConfirm={() => executeRemoval(pendingRemoval)}
          onClose={() => setPendingRemoval(null)}
        />
      )}

      {confirmApply && (
        <Dialog title="Apply rules to existing files?" onClose={() => setConfirmApply(false)}>
          <p className="text-sm text-fg-muted">
            Tags named like an alias are renamed to its target across the whole library, and implied tags are added to
            every file matching a tag or folder implication. Library files themselves are never changed.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button className="btn" onClick={() => setConfirmApply(false)}>Cancel</button>
            <button className="btn primary" onClick={() => { setConfirmApply(false); apply.mutate(); }}>Apply</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
