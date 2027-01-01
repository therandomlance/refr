import { isUnder, normalize } from "./tag-names";
import { resolveAlias, type TagRules } from "./tag-rules";

export type SuggestionBlacklistEntry = {
  tag: string;
  includeChildren: boolean;
};

export type RawSuggestionBlacklistEntry =
  | string
  | {
      tag: string;
      includeChildren?: boolean;
    };

/** Normalize, deduplicate (broader `includeChildren: true` wins on collision),
 *  and sort suggestion blacklist entries alphabetically by tag name. */
export function normalizeSuggestionBlacklist(
  entries: readonly RawSuggestionBlacklistEntry[] | undefined,
): SuggestionBlacklistEntry[] {
  if (!entries?.length) return [];
  const byTag = new Map<string, boolean>();
  for (const raw of entries) {
    const tag = normalize(typeof raw === "string" ? raw : raw.tag);
    if (!tag) continue;
    const includeChildren = typeof raw === "string" ? true : (raw.includeChildren ?? true);
    byTag.set(tag, (byTag.get(tag) ?? false) || includeChildren);
  }
  return [...byTag.entries()]
    .map(([tag, includeChildren]) => ({ tag, includeChildren }))
    .sort((a, b) => a.tag.localeCompare(b.tag));
}

/** Resolve blacklist entry tags through tag-rule aliases, then re-normalize. */
export function resolveSuggestionBlacklist(
  entries: readonly SuggestionBlacklistEntry[] | undefined,
  rules?: TagRules,
): SuggestionBlacklistEntry[] {
  if (!entries?.length) return [];
  if (!rules || Object.keys(rules.aliases).length === 0) {
    return normalizeSuggestionBlacklist(entries);
  }
  return normalizeSuggestionBlacklist(
    entries.map((entry) => ({
      tag: resolveAlias(rules, entry.tag),
      includeChildren: entry.includeChildren,
    })),
  );
}

/** Return the blacklist entry blocking `tagName`, or null if allowed.
 *  Exact matches take precedence over ancestor `includeChildren` matches;
 *  among ancestors, the most specific (deepest) parent entry wins. */
export function matchSuggestionBlacklist(
  tagName: string,
  blacklist: readonly SuggestionBlacklistEntry[] | undefined,
): SuggestionBlacklistEntry | null {
  if (!blacklist?.length) return null;
  const n = normalize(tagName);
  if (!n) return null;
  let ancestorMatch: SuggestionBlacklistEntry | null = null;
  for (const entry of blacklist) {
    const t = normalize(entry.tag);
    if (!t) continue;
    if (n === t) return { tag: t, includeChildren: entry.includeChildren };
    if (entry.includeChildren && isUnder(n, t)) {
      if (!ancestorMatch || t.length > ancestorMatch.tag.length) {
        ancestorMatch = { tag: t, includeChildren: true };
      }
    }
  }
  return ancestorMatch;
}

/** True when `tagName` is blocked from suggestions by `blacklist`. */
export function isTagSuggestionBlacklisted(
  tagName: string,
  blacklist: readonly SuggestionBlacklistEntry[] | undefined,
): boolean {
  return matchSuggestionBlacklist(tagName, blacklist) !== null;
}

/** Split blacklist entries into exact-tag and prefix-match sets for client filtering. */
export function splitSuggestionBlacklist(
  blacklist: readonly SuggestionBlacklistEntry[] | undefined,
): { exact: Set<string>; prefixes: Set<string> } {
  const exact = new Set<string>();
  const prefixes = new Set<string>();
  if (!blacklist?.length) return { exact, prefixes };
  for (const entry of blacklist) {
    const t = normalize(entry.tag);
    if (!t) continue;
    if (entry.includeChildren) prefixes.add(t);
    else exact.add(t);
  }
  return { exact, prefixes };
}

/** Short status message explaining why a `suggest:<tag>` search returned no results. */
export function suggestionBlacklistNotice(
  tagName: string,
  match: SuggestionBlacklistEntry,
): string {
  const n = normalize(tagName) || match.tag;
  if (n === match.tag) {
    return `Suggestions for “${match.tag}” are disabled — blacklisted in Settings.`;
  }
  return `Suggestions for “${n}” are disabled — “${match.tag}” and its children are blacklisted in Settings.`;
}
