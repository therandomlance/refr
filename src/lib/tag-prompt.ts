import { ancestors, normalize } from "./tag-names";

export type SuggestedTagGroup = {
  /** Top-level tag name, or null for standalone top-level tags with no children. */
  root: string | null;
  tags: { tag: string; score: number }[];
};

/** Normalize a tag entered into a tag prompt (strips leading search modifiers `-`, `~`, `=`). */
export function cleanPromptTag(raw: string): string {
  return normalize(raw.trim().replace(/^[-~=]+/, ""));
}

/** Append a normalized tag to a staged list without duplicates. */
export function appendStagedTag(staged: readonly string[], raw: string): string[] {
  const tag = cleanPromptTag(raw);
  if (!tag || staged.includes(tag)) return [...staged];
  return [...staged, tag];
}

/** Combine staged tags with any non-empty draft currently in the text input. */
export function collectPendingTags(staged: readonly string[], draft: string): string[] {
  return appendStagedTag(staged, draft);
}

/** Set of normalized tags (and their ancestors) already staged, to hide from suggestions. */
export function excludedSuggestionSet(staged: readonly string[]): Set<string> {
  const excluded = new Set<string>();
  for (const t of staged) {
    for (const a of ancestors(t)) excluded.add(a);
  }
  return excluded;
}

/** Drop suggestions already covered by `excludeTags` and prune now-empty sections. */
export function filterSuggestedTagGroups(
  groups: readonly SuggestedTagGroup[],
  excludeTags?: ReadonlySet<string>,
): SuggestedTagGroup[] {
  if (!excludeTags || excludeTags.size === 0) return groups.filter((g) => g.tags.length > 0);
  const out: SuggestedTagGroup[] = [];
  for (const group of groups) {
    const tags = group.tags.filter((s) => !excludeTags.has(normalize(s.tag)));
    if (tags.length > 0) out.push({ root: group.root, tags });
  }
  return out;
}

/** Dedupe, sort (for stable cache keys), and evenly sample large file selections
 *  so group tag-suggestion requests stay compact and well under URL / Zod limits. */
export function sampleSuggestFileIds(fileIds: readonly string[] | undefined, max = 64): string[] {
  if (!fileIds || fileIds.length === 0) return [];
  const unique = [...new Set(fileIds)].sort();
  if (unique.length <= max) return unique;
  const out: string[] = [];
  const step = unique.length / max;
  for (let i = 0; i < max; i++) {
    out.push(unique[Math.floor(i * step)]!);
  }
  return out;
}
