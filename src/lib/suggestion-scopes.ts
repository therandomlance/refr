export const SUGGESTION_SCOPES = [
  "global",
  "withinParent",
  "siblings",
  "excludeParent",
  "excludeRoot",
] as const;

export type SuggestionScope = (typeof SUGGESTION_SCOPES)[number];

export type SuggestionScopeOption = {
  value: SuggestionScope;
  label: string;
};

/** Available image suggestion scopes for a given tag, in display order.
 *  - Top-level tags (no parent): Global only.
 *  - Depth-2 tags (parent === root): Global, Parent tag only, Sibling tags only, Exclude root tag.
 *  - Depth >= 3 tags (parent !== root): all 5 scopes, including Exclude parent tag. */
export function availableSuggestionScopes(tag: string | null): SuggestionScopeOption[] {
  const opts: SuggestionScopeOption[] = [{ value: "global", label: "Global" }];
  if (!tag) return opts;
  const slash = tag.lastIndexOf("/");
  if (slash <= 0) return opts;
  const parent = tag.slice(0, slash);
  const root = tag.slice(0, tag.indexOf("/"));
  opts.push(
    { value: "withinParent", label: "Parent tag only" },
    { value: "siblings", label: "Sibling tags only" },
  );
  if (parent !== root) {
    opts.push({ value: "excludeParent", label: "Exclude parent tag" });
  }
  opts.push({ value: "excludeRoot", label: "Exclude root tag" });
  return opts;
}

/** Resolve a persisted scope preference to one that applies to `tag`.
 *  On depth-2 tags where parent === root, `excludeParent` falls back to `excludeRoot`.
 *  On top-level tags, any non-global scope falls back to `global`. */
export function resolveSuggestionScope(preferred: SuggestionScope, tag: string | null): SuggestionScope {
  const available = availableSuggestionScopes(tag);
  if (available.some((o) => o.value === preferred)) return preferred;
  if (preferred === "excludeParent" && available.some((o) => o.value === "excludeRoot")) {
    return "excludeRoot";
  }
  return "global";
}
