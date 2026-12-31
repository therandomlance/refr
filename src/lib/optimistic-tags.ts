import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { KEYWORD_NAMES, parseValueKeyword } from "./keywords";
import { ancestors, isUnder, normalize } from "./tag-names";
import {
  conflictingExclusiveTags,
  EMPTY_RULES,
  expandImplications,
  resolveAlias,
  resolveExplicitTagsBatch,
  type TagRules,
} from "./tag-rules";
import {
  excludedSuggestionPrefixSet,
  excludedSuggestionSet,
  filterSuggestedTagGroups,
  type SuggestedTagGroup,
} from "./tag-prompt";
import type { TimelineBucket } from "./timeline";
import type { FileSummary, ListResult, Token } from "refr/server/services/search";

export type OptimisticTagChange = { fileId: string; before: string[]; after: string[] };

type InfiniteListData = {
  pages: ListResult[];
  pageParams: unknown[];
};

type FilesListInput = {
  pathPrefix?: string;
  tag?: string;
  clusterId?: number;
  untaggedOnly?: boolean;
  ids?: string[];
  recursive?: boolean;
  month?: { year: number; month: number };
};

type SearchQueryInput = {
  tokens?: Token[];
  timelineFilter?: boolean;
  month?: { year: number; month: number };
};

type TreeNode = { name: string; count: number };

const KEYWORD_SET = new Set<string>(KEYWORD_NAMES);

/** Client-side mirror of server `setTags` (`src/server/services/tags.ts`).
 *  Resolves aliases, skips additions already covered by a descendant, expands
 *  implications (only for uncovered files), removes redundant strict ancestors
 *  and hard-exclusivity conflicts, and applies removals. */
export function computeOptimisticTags(
  current: readonly string[],
  add: readonly string[],
  remove: readonly string[],
  rules: TagRules = EMPTY_RULES,
): string[] {
  const rawExplicit = add.map((name) => resolveAlias(rules, name)).filter(Boolean);
  const explicit = resolveExplicitTagsBatch(rules, rawExplicit);
  const explicitHardConflicts = conflictingExclusiveTags(rules, explicit, { mode: "hard" });
  const implied = expandImplications(rules, explicit).filter(
    (t) => !explicit.some((e) => isUnder(e, t)) && !explicitHardConflicts.some((p) => isUnder(t, p)),
  );
  const hardConflictPrefixes = conflictingExclusiveTags(rules, [...explicit, ...implied], { mode: "hard" });
  const removeSet = new Set(remove.map(normalize).filter(Boolean));
  const set = new Set<string>();
  for (const t of current) {
    const n = normalize(t);
    if (!n || removeSet.has(n)) continue;
    if (hardConflictPrefixes.length > 0 && hardConflictPrefixes.some((p) => isUnder(n, p))) continue;
    set.add(n);
  }

  const isCovered = (tag: string) => {
    for (const existing of set) {
      if (isUnder(existing, tag)) return true;
    }
    return false;
  };

  for (const n of explicit) {
    if (!removeSet.has(n) && !isCovered(n)) set.add(n);
    for (const anc of ancestors(n).slice(0, -1)) set.delete(anc);
  }
  for (const n of implied) {
    if (!removeSet.has(n) && !isCovered(n)) {
      set.add(n);
      for (const anc of ancestors(n).slice(0, -1)) set.delete(anc);
    }
  }
  return [...set].sort();
}

/** Resolve timeline-excluded tags through tag-rule aliases, matching `mainTimelineWhere`. */
export function resolveExcludedTimelineTags(
  excludedTags: readonly string[] | undefined,
  rules: TagRules = EMPTY_RULES,
): string[] {
  if (!excludedTags || excludedTags.length === 0) return [];
  return [...new Set(excludedTags.map((t) => resolveAlias(rules, t)).filter(Boolean))];
}

function matchesMainTimeline(tags: readonly string[], excludedTimelineTags: readonly string[]): boolean {
  if (excludedTimelineTags.length === 0) return true;
  return !tags.some((t) => excludedTimelineTags.some((ex) => isUnder(t, ex)));
}

/** Whether a file with `tags` still belongs to a `files.list` query. */
export function fileMatchesFilesListInput(
  tags: readonly string[],
  input: FilesListInput | undefined,
  excludedTimelineTags: readonly string[] = [],
): boolean {
  if (!input) return matchesMainTimeline(tags, excludedTimelineTags);
  if (input.ids) return true;
  if (input.untaggedOnly && tags.length > 0) return false;
  if (input.tag !== undefined) {
    const target = normalize(input.tag);
    const recursive = input.recursive ?? true;
    if (recursive) {
      if (!tags.some((t) => isUnder(t, target))) return false;
    } else if (!tags.includes(target)) {
      return false;
    }
  }
  // Unfiltered main timeline (no pathPrefix / tag / clusterId)
  if (input.pathPrefix === undefined && input.tag === undefined && input.clusterId === undefined) {
    return matchesMainTimeline(tags, excludedTimelineTags);
  }
  return true;
}

function compareOp(actual: number, op: "=" | "<" | "<=" | ">" | ">=", expected: number): boolean {
  switch (op) {
    case "=": return actual === expected;
    case "<": return actual < expected;
    case "<=": return actual <= expected;
    case ">": return actual > expected;
    case ">=": return actual >= expected;
  }
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`, "i");
}

/** Evaluate a single tag-dependent search token; returns `null` for non-tag tokens. */
function evalTagToken(tags: readonly string[], token: Token, rules: TagRules): boolean | null {
  if (token.kind !== "tag") return null;
  if (token.tag.startsWith("path:")) return null;
  if (!token.wildcard) {
    const vk = parseValueKeyword(token.tag);
    if (vk) {
      if (vk.kind !== "tags") return null;
      const hit = compareOp(tags.length, vk.op, vk.n);
      return token.negate ? !hit : hit;
    }
    if (!token.exact) {
      if (token.tag === "tagged:yes") {
        const hit = tags.length > 0;
        return token.negate ? !hit : hit;
      }
      if (token.tag === "tagged:no") {
        const hit = tags.length === 0;
        return token.negate ? !hit : hit;
      }
      if (KEYWORD_SET.has(token.tag)) return null;
    }
  }
  let matched: boolean;
  if (token.wildcard) {
    const re = wildcardToRegex(token.tag);
    matched = tags.some((t) => re.test(t));
  } else {
    const target = resolveAlias(rules, token.tag);
    matched = token.exact ? tags.includes(target) : tags.some((t) => isUnder(t, target));
  }
  return token.negate ? !matched : matched;
}

/** Whether a file with `tags` still belongs to a `search.query` result set. */
export function fileMatchesSearchTokens(
  tags: readonly string[],
  tokens: readonly Token[] | undefined,
  rules: TagRules = EMPTY_RULES,
  excludedTimelineTags: readonly string[] = [],
  timelineFilter = false,
): boolean {
  if (!tokens || tokens.length === 0) {
    return matchesMainTimeline(tags, excludedTimelineTags);
  }
  // `suggest:<tag>` searches manage visibility via `hiddenIds` ("Hide reviewed thumbnails").
  if (tokens.some((t) => t.kind === "tag" && t.tag.startsWith("suggest:"))) {
    return true;
  }
  if (timelineFilter && !matchesMainTimeline(tags, excludedTimelineTags)) {
    return false;
  }
  const filterTokens = tokens.filter((t) => t.kind === "tag" || t.kind === "cluster");
  const positive = filterTokens.filter((t) => !t.negate && !t.or);
  const negated = filterTokens.filter((t) => t.negate);
  const ors = filterTokens.filter((t) => !t.negate && t.or);

  for (const t of [...positive, ...negated]) {
    if (evalTagToken(tags, t, rules) === false) return false;
  }
  if (ors.length > 0) {
    const results = ors.map((t) => evalTagToken(tags, t, rules));
    // Only filter on the OR group when every branch is tag-evaluable; otherwise
    // a non-tag branch (e.g. `~fav`, `~color:...`) may still satisfy the OR.
    if (results.every((r): r is boolean => r !== null) && !results.some(Boolean)) {
      return false;
    }
  }
  return true;
}

/** Apply exact per-file tag diffs to a cached tag tree (`browse.tagTree` / `tags.tree`). */
export function applyTagTreeDeltas(
  tree: readonly TreeNode[],
  changes: readonly OptimisticTagChange[],
): TreeNode[] {
  if (changes.length === 0) return [...tree];
  const deltas = new Map<string, number>();
  for (const c of changes) {
    const beforePrefixes = new Set(c.before.flatMap((n) => ancestors(n)));
    const afterPrefixes = new Set(c.after.flatMap((n) => ancestors(n)));
    for (const p of afterPrefixes) {
      if (!beforePrefixes.has(p)) deltas.set(p, (deltas.get(p) ?? 0) + 1);
    }
    for (const p of beforePrefixes) {
      if (!afterPrefixes.has(p)) deltas.set(p, (deltas.get(p) ?? 0) - 1);
    }
  }
  if (deltas.size === 0) return [...tree];
  const counts = new Map(tree.map((n) => [n.name, n.count]));
  for (const [name, delta] of deltas) {
    const next = (counts.get(name) ?? 0) + delta;
    if (next > 0) counts.set(name, next);
    else counts.delete(name);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function queryInputOf<T>(key: QueryKey): T | undefined {
  const meta = key[1];
  if (meta && typeof meta === "object" && "input" in meta) {
    return (meta as { input?: T }).input;
  }
  return undefined;
}

function isInfiniteListData(data: unknown): data is InfiniteListData {
  return Boolean(data && typeof data === "object" && "pages" in data && Array.isArray((data as InfiniteListData).pages));
}

function isListResult(data: unknown): data is ListResult {
  return Boolean(data && typeof data === "object" && "items" in data && Array.isArray((data as ListResult).items));
}

function filesFilterKey(input: FilesListInput | undefined): string {
  return JSON.stringify({
    p: input?.pathPrefix ?? null,
    t: input?.tag ?? null,
    c: input?.clusterId ?? null,
    u: input?.untaggedOnly ?? false,
    r: input?.recursive ?? true,
  });
}

function patchItems(
  items: readonly FileSummary[],
  nextTagsFor: (f: FileSummary) => string[] | null,
  matches: (tags: readonly string[]) => boolean,
  removedOut?: Map<string, number>,
): { items: FileSummary[]; changed: boolean } {
  let changed = false;
  const out: FileSummary[] = [];
  for (const item of items) {
    const nextTags = nextTagsFor(item);
    if (nextTags === null) {
      out.push(item);
      continue;
    }
    if (!matches(nextTags)) {
      changed = true;
      removedOut?.set(item.id, item.mtime);
      continue;
    }
    const prev = item.tags ?? [];
    if (prev.length !== nextTags.length || prev.some((t, i) => t !== nextTags[i])) {
      changed = true;
      out.push({ ...item, tags: nextTags });
    } else {
      out.push(item);
    }
  }
  return { items: changed ? out : (items as FileSummary[]), changed };
}

function decrementBuckets(
  buckets: readonly TimelineBucket[],
  removedById: ReadonlyMap<string, number>,
): { buckets: TimelineBucket[]; changed: boolean } {
  if (removedById.size === 0 || buckets.length === 0) {
    return { buckets: buckets as TimelineBucket[], changed: false };
  }
  const counts = buckets.map((b) => b.count);
  let changed = false;
  for (const mtime of removedById.values()) {
    const idx = buckets.findIndex((b) => mtime >= b.minMtime && mtime <= b.maxMtime);
    if (idx >= 0 && counts[idx]! > 0) {
      counts[idx]!--;
      changed = true;
    }
  }
  if (!changed) return { buckets: buckets as TimelineBucket[], changed: false };
  const next: TimelineBucket[] = [];
  for (let i = 0; i < buckets.length; i++) {
    if (counts[i]! > 0) next.push({ ...buckets[i]!, count: counts[i]! });
  }
  return { buckets: next, changed: true };
}

export type OptimisticPatchResult = {
  rollback: () => void;
  removedFromAnyGrid: boolean;
};

/** Synchronously apply an optimistic tag edit across all relevant TanStack Query
 *  caches (`tags.forFiles`, `files.list`, `search.query`, `files.timeline`,
 *  `search.timeline`, `browse.tagTree`, `tags.tree`, `ml.suggestTagGroupsForFile`).
 *  Returns a `rollback()` function that restores every touched cache entry. */
export function patchOptimisticTagCaches(
  queryClient: QueryClient,
  opts: {
    fileIds: readonly string[];
    add: readonly string[];
    remove: readonly string[];
    rules?: TagRules;
    excludedTimelineTags?: readonly string[];
  },
): OptimisticPatchResult {
  const rules = opts.rules ?? EMPTY_RULES;
  const excludedTimelineTags = resolveExcludedTimelineTags(opts.excludedTimelineTags, rules);
  const fileIdSet = new Set(opts.fileIds);
  if (fileIdSet.size === 0) return { rollback: () => undefined, removedFromAnyGrid: false };

  const snapshots = new Map<QueryKey, unknown>();
  const saveAndSet = <T,>(key: QueryKey, prev: T, next: T) => {
    if (!snapshots.has(key)) snapshots.set(key, prev);
    queryClient.setQueryData(key, next);
  };

  // Track known per-file before/after pairs so we can patch tagTree counts & suggestions accurately.
  const knownChanges = new Map<string, OptimisticTagChange>();
  const recordChange = (fileId: string, before: readonly string[], after: string[]) => {
    if (knownChanges.has(fileId)) return;
    const b = [...before].sort();
    if (b.length !== after.length || b.some((t, i) => t !== after[i])) {
      knownChanges.set(fileId, { fileId, before: b, after });
    }
  };

  // 1. tags.forFiles (viewer sidebar current tag list + fallback tile tags)
  for (const [key, data] of queryClient.getQueriesData<string[]>({ queryKey: [["tags", "forFiles"]] })) {
    if (!Array.isArray(data)) continue;
    const input = queryInputOf<{ fileIds?: string[] }>(key);
    const qIds = input?.fileIds;
    if (!qIds || qIds.length === 0) continue;
    if (qIds.length === 1 && fileIdSet.has(qIds[0]!)) {
      const next = computeOptimisticTags(data, opts.add, opts.remove, rules);
      recordChange(qIds[0]!, data, next);
      if (next.length !== data.length || next.some((t, i) => t !== data[i])) {
        saveAndSet(key, data, next);
      }
    } else if (qIds.every((id) => fileIdSet.has(id))) {
      const next = computeOptimisticTags(data, opts.add, opts.remove, rules);
      if (next.length !== data.length || next.some((t, i) => t !== data[i])) {
        saveAndSet(key, data, next);
      }
    }
  }

  // 2. files.list (browse tags/folders/visual/untagged, queue/ids, timeline months)
  const removedFilesByFilter = new Map<string, Map<string, number>>();
  let removedFromAnyGrid = false;
  for (const [key, data] of queryClient.getQueriesData({ queryKey: [["files", "list"]] })) {
    if (!data) continue;
    const input = queryInputOf<FilesListInput>(key);
    const fKey = filesFilterKey(input);
    let removedMap = removedFilesByFilter.get(fKey);
    if (!removedMap) {
      removedMap = new Map<string, number>();
      removedFilesByFilter.set(fKey, removedMap);
    }
    const nextFor = (f: FileSummary): string[] | null => {
      if (!fileIdSet.has(f.id)) return null;
      const before = f.tags ?? [];
      const after = computeOptimisticTags(before, opts.add, opts.remove, rules);
      recordChange(f.id, before, after);
      return after;
    };
    const matches = (tags: readonly string[]) => fileMatchesFilesListInput(tags, input, excludedTimelineTags);

    if (isInfiniteListData(data)) {
      let anyChanged = false;
      const pages = data.pages.map((p) => {
        const res = patchItems(p.items, nextFor, matches, removedMap);
        if (res.changed) anyChanged = true;
        return res.changed ? { ...p, items: res.items } : p;
      });
      if (anyChanged) {
        saveAndSet(key, data, { ...data, pages });
        if (removedMap.size > 0) removedFromAnyGrid = true;
      }
    } else if (isListResult(data)) {
      const res = patchItems(data.items, nextFor, matches, removedMap);
      if (res.changed) {
        saveAndSet(key, data, { ...data, items: res.items });
        if (removedMap.size > 0) removedFromAnyGrid = true;
      }
    }
  }

  // 3. files.timeline (keep month bucket counts in sync with removed thumbnails)
  for (const [key, data] of queryClient.getQueriesData<TimelineBucket[]>({ queryKey: [["files", "timeline"]] })) {
    if (!Array.isArray(data)) continue;
    const input = queryInputOf<FilesListInput>(key);
    const removedMap = removedFilesByFilter.get(filesFilterKey(input));
    if (!removedMap || removedMap.size === 0) continue;
    const res = decrementBuckets(data, removedMap);
    if (res.changed) saveAndSet(key, data, res.buckets);
  }

  // 4. search.query (search results + main timeline)
  const removedSearchByTokens = new Map<string, Map<string, number>>();
  for (const [key, data] of queryClient.getQueriesData({ queryKey: [["search", "query"]] })) {
    if (!data) continue;
    const input = queryInputOf<SearchQueryInput>(key);
    const tKey = JSON.stringify({ tokens: input?.tokens ?? [], timelineFilter: Boolean(input?.timelineFilter) });
    let removedMap = removedSearchByTokens.get(tKey);
    if (!removedMap) {
      removedMap = new Map<string, number>();
      removedSearchByTokens.set(tKey, removedMap);
    }
    const nextFor = (f: FileSummary): string[] | null => {
      if (!fileIdSet.has(f.id)) return null;
      const before = f.tags ?? [];
      const after = computeOptimisticTags(before, opts.add, opts.remove, rules);
      recordChange(f.id, before, after);
      return after;
    };
    const matches = (tags: readonly string[]) =>
      fileMatchesSearchTokens(tags, input?.tokens, rules, excludedTimelineTags, Boolean(input?.timelineFilter));

    if (isInfiniteListData(data)) {
      let anyChanged = false;
      const pages = data.pages.map((p) => {
        const res = patchItems(p.items, nextFor, matches, removedMap);
        if (res.changed) anyChanged = true;
        return res.changed ? { ...p, items: res.items } : p;
      });
      if (anyChanged) {
        saveAndSet(key, data, { ...data, pages });
        if (removedMap.size > 0) removedFromAnyGrid = true;
      }
    } else if (isListResult(data)) {
      const res = patchItems(data.items, nextFor, matches, removedMap);
      if (res.changed) {
        saveAndSet(key, data, { ...data, items: res.items });
        if (removedMap.size > 0) removedFromAnyGrid = true;
      }
    }
  }

  // 5. search.timeline
  for (const [key, data] of queryClient.getQueriesData<TimelineBucket[]>({ queryKey: [["search", "timeline"]] })) {
    if (!Array.isArray(data)) continue;
    const input = queryInputOf<{ tokens?: Token[]; timelineFilter?: boolean }>(key);
    const removedMap = removedSearchByTokens.get(
      JSON.stringify({ tokens: input?.tokens ?? [], timelineFilter: Boolean(input?.timelineFilter) }),
    );
    if (!removedMap || removedMap.size === 0) continue;
    const res = decrementBuckets(data, removedMap);
    if (res.changed) saveAndSet(key, data, res.buckets);
  }

  // 6. browse.tagTree & tags.tree (sidebar tag counts & newly created tags)
  const changes = [...knownChanges.values()];
  if (changes.length > 0) {
    for (const prefix of [[["browse", "tagTree"]], [["tags", "tree"]]] as const) {
      for (const [key, data] of queryClient.getQueriesData<TreeNode[]>({ queryKey: prefix })) {
        if (!Array.isArray(data)) continue;
        const next = applyTagTreeDeltas(data, changes);
        saveAndSet(key, data, next);
      }
    }
  }

  // 7. ml.suggestTagGroupsForFile (immediately hide newly added tags, ancestors, and exclusive peers)
  if (opts.add.length > 0) {
    const effectiveAdded = computeOptimisticTags([], opts.add, [], rules);
    const addedSet = excludedSuggestionSet(effectiveAdded);
    const exclusivePrefixes = excludedSuggestionPrefixSet(effectiveAdded, rules);
    if (addedSet.size > 0 || exclusivePrefixes.size > 0) {
      for (const [key, data] of queryClient.getQueriesData<SuggestedTagGroup[]>({
        queryKey: [["ml", "suggestTagGroupsForFile"]],
      })) {
        if (!Array.isArray(data)) continue;
        const input = queryInputOf<{ fileId?: string }>(key);
        if (!input?.fileId || !fileIdSet.has(input.fileId)) continue;
        const next = filterSuggestedTagGroups(data, addedSet, exclusivePrefixes);
        saveAndSet(key, data, next);
      }
    }
  }

  return {
    removedFromAnyGrid,
    rollback: () => {
      for (const [key, prev] of snapshots) {
        queryClient.setQueryData(key, prev);
      }
    },
  };
}

/** Reconcile exact per-file `after` tag lists (from server `setTags` response or
 *  an optimistic Undo) across `tags.forFiles`, `files.list`, `search.query`,
 *  and `ml.suggestTagGroupsForFile`. */
export function applyExactTagChangesToCaches(
  queryClient: QueryClient,
  changes: readonly OptimisticTagChange[],
  opts: {
    rules?: TagRules;
    excludedTimelineTags?: readonly string[];
    updateTagTree?: boolean;
  } = {},
) {
  if (changes.length === 0) return;
  const rules = opts.rules ?? EMPTY_RULES;
  const excludedTimelineTags = resolveExcludedTimelineTags(opts.excludedTimelineTags, rules);
  const byFile = new Map(changes.map((c) => [c.fileId, [...c.after].sort()]));

  for (const [key, data] of queryClient.getQueriesData<string[]>({ queryKey: [["tags", "forFiles"]] })) {
    if (!Array.isArray(data)) continue;
    const input = queryInputOf<{ fileIds?: string[] }>(key);
    const qIds = input?.fileIds;
    if (qIds?.length === 1 && byFile.has(qIds[0]!)) {
      const next = byFile.get(qIds[0]!)!;
      if (next.length !== data.length || next.some((t, i) => t !== data[i])) {
        queryClient.setQueryData(key, next);
      }
    }
  }

  const nextFor = (f: FileSummary): string[] | null => byFile.get(f.id) ?? null;

  for (const [key, data] of queryClient.getQueriesData({ queryKey: [["files", "list"]] })) {
    if (!data) continue;
    const input = queryInputOf<FilesListInput>(key);
    const matches = (tags: readonly string[]) => fileMatchesFilesListInput(tags, input, excludedTimelineTags);
    if (isInfiniteListData(data)) {
      let anyChanged = false;
      const pages = data.pages.map((p) => {
        const res = patchItems(p.items, nextFor, matches);
        if (res.changed) anyChanged = true;
        return res.changed ? { ...p, items: res.items } : p;
      });
      if (anyChanged) queryClient.setQueryData(key, { ...data, pages });
    } else if (isListResult(data)) {
      const res = patchItems(data.items, nextFor, matches);
      if (res.changed) queryClient.setQueryData(key, { ...data, items: res.items });
    }
  }

  for (const [key, data] of queryClient.getQueriesData({ queryKey: [["search", "query"]] })) {
    if (!data) continue;
    const input = queryInputOf<SearchQueryInput>(key);
    const matches = (tags: readonly string[]) =>
      fileMatchesSearchTokens(tags, input?.tokens, rules, excludedTimelineTags, Boolean(input?.timelineFilter));
    if (isInfiniteListData(data)) {
      let anyChanged = false;
      const pages = data.pages.map((p) => {
        const res = patchItems(p.items, nextFor, matches);
        if (res.changed) anyChanged = true;
        return res.changed ? { ...p, items: res.items } : p;
      });
      if (anyChanged) queryClient.setQueryData(key, { ...data, pages });
    } else if (isListResult(data)) {
      const res = patchItems(data.items, nextFor, matches);
      if (res.changed) queryClient.setQueryData(key, { ...data, items: res.items });
    }
  }

  if (opts.updateTagTree) {
    for (const prefix of [[["browse", "tagTree"]], [["tags", "tree"]]] as const) {
      for (const [key, data] of queryClient.getQueriesData<TreeNode[]>({ queryKey: prefix })) {
        if (!Array.isArray(data)) continue;
        queryClient.setQueryData(key, applyTagTreeDeltas(data, changes));
      }
    }
  }

  for (const [key, data] of queryClient.getQueriesData<SuggestedTagGroup[]>({
    queryKey: [["ml", "suggestTagGroupsForFile"]],
  })) {
    if (!Array.isArray(data)) continue;
    const input = queryInputOf<{ fileId?: string }>(key);
    const after = input?.fileId ? byFile.get(input.fileId) : undefined;
    if (!after || after.length === 0) continue;
    const excluded = excludedSuggestionSet(after);
    const exclusivePrefixes = excludedSuggestionPrefixSet(after, rules);
    queryClient.setQueryData(key, filterSuggestedTagGroups(data, excluded, exclusivePrefixes));
  }
}
