"use client";

import { useMemo } from "react";
import { Icon } from "./icon";
import { usePersistentStringSet } from "refr/lib/persistent-state";
import { filterSuggestedTagGroups, type SuggestedTagGroup } from "refr/lib/tag-prompt";

/** Collapsible root-grouped suggested tag chips, shared by the viewer sidebar
 *  and the bulk tag popup. */
export function SuggestedTagGroups({
  groups,
  onPick,
  disabled = false,
  storageKey = "refr:viewer-suggest-collapsed",
  excludeTags,
  excludePrefixes,
  heading,
  className,
}: {
  groups: readonly SuggestedTagGroup[];
  onPick: (tag: string) => void;
  disabled?: boolean;
  storageKey?: string;
  /** Normalized tags (and ancestors) to hide from suggestions. */
  excludeTags?: ReadonlySet<string>;
  /** Normalized tag prefixes (e.g. mutually exclusive tags) to hide from suggestions. */
  excludePrefixes?: ReadonlySet<string>;
  /** Optional heading rendered only when at least one suggestion remains visible. */
  heading?: React.ReactNode;
  className?: string;
}) {
  const [collapsedRoots, setCollapsedRoots] = usePersistentStringSet(storageKey);
  const visible = useMemo(
    () => filterSuggestedTagGroups(groups, excludeTags, excludePrefixes),
    [groups, excludeTags, excludePrefixes],
  );
  if (visible.length === 0) return null;

  const flatOnly = visible.length === 1 && visible[0]!.root === null;
  const toggle = (key: string) => {
    setCollapsedRoots((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <>
      {heading}
      <div className={className ? `flex flex-col gap-3 ${className}` : "flex flex-col gap-3"}>
        {visible.map((group) => {
          const key = group.root ?? "__other__";
          const collapsed = collapsedRoots.has(key);
          const label = group.root ?? "Other";
          const renderChips = () => (
            <div className="flex flex-wrap gap-1.5">
              {group.tags.map((s) => {
                const short = group.root && s.tag.startsWith(`${group.root}/`)
                  ? s.tag.slice(group.root.length + 1)
                  : s.tag;
                return (
                  <button
                    type="button"
                    key={s.tag}
                    title={s.tag}
                    className="chip max-w-full cursor-pointer border border-dashed border-line-strong pr-2.5 transition-colors hover:border-accent hover:bg-accent-soft"
                    onClick={() => onPick(s.tag)}
                    disabled={disabled}
                  >
                    <span className="truncate">+ {short}</span>
                  </button>
                );
              })}
            </div>
          );
          if (flatOnly) return <div key={key}>{renderChips()}</div>;
          return (
            <div key={key} className="rounded-md border border-line bg-surface-2/50 p-2">
              <button
                type="button"
                className="flex w-full items-center gap-1.5 text-left text-xs font-medium text-fg-muted hover:text-fg"
                aria-expanded={!collapsed}
                onClick={() => toggle(key)}
              >
                <Icon name={collapsed ? "right" : "down"} size={12} />
                <span className="min-w-0 flex-1 truncate">{label}</span>
                <span className="text-[11px] font-normal tabular-nums text-fg-subtle">
                  {group.tags.length}
                </span>
              </button>
              {!collapsed && <div className="mt-2">{renderChips()}</div>}
            </div>
          );
        })}
      </div>
    </>
  );
}
