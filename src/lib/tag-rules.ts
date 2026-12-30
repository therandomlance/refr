import { ancestors, isUnder, normalize } from "./tag-names";

/**
 * Tag aliases, implications, and mutual exclusivity (Hydrus-style), stored as `data/tag-rules.json`.
 * Pure + client-safe: the server applies them in `setTags`, scanning, suggestions, and search,
 * and Settings → Tags validates edits with the same functions.
 *
 * - alias `from → to`: typing/searching `from` (or `from/...`) means `to` (or `to/...`).
 * - implication `tag ⇒ [implied]`: adding `tag` (or any descendant) also adds
 *   `implied`, transitively.
 * - folderImplication `folder ⇒ [implied]`: files in `folder` (or a subfolder)
 *   get `implied` (and its transitive implications) on scan and backfill.
 * - exclusivity `{ id, mode, tags }`: unordered set of mutually exclusive tags
 *   (and their descendants). Images carrying one member are not suggested for
 *   another; `hard` rules also overwrite conflicting tags on manual add.
 *
 * Tags hidden from the main timeline live in config (`timelineExclude`), not here.
 */
export type ExclusivityMode = "hard" | "soft";

export type ExclusivityRule = {
  id: string;
  mode: ExclusivityMode;
  tags: string[];
};

export type TagRules = {
  aliases: Record<string, string>;
  implications: Record<string, string[]>;
  folderImplications: Record<string, string[]>;
  exclusivities: ExclusivityRule[];
};

export const EMPTY_RULES: TagRules = {
  aliases: {},
  implications: {},
  folderImplications: {},
  exclusivities: [],
};

/** Normalize a folder rule path: strip optional `path:` prefix, collapse slashes, drop trailing `/`.
 *  Preserves case so case-sensitive filesystems match accurately. */
export function normalizeFolderPath(raw: string): string {
  const trimmed = raw.trim().replace(/^path:/i, "").trim();
  if (!trimmed) return "";
  const collapsed = trimmed.replace(/\/+/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

/** Rewrite `name` through the alias whose source is the longest prefix of it. One hop. */
export function resolveAlias(rules: TagRules, name: string): string {
  const n = normalize(name);
  let best: string | null = null;
  for (const from of Object.keys(rules.aliases)) {
    if (isUnder(n, from) && (best === null || from.length > best.length)) best = from;
  }
  return best === null ? n : rules.aliases[best] + n.slice(best.length);
}

/** Direct implications of a tag: those of itself and of each of its ancestors. */
function directImplied(rules: TagRules, name: string): string[] {
  return ancestors(name).flatMap((a) => rules.implications[a] ?? []);
}

/** Every tag implied (transitively) by `names`, excluding `names` themselves. */
export function expandImplications(rules: TagRules, names: string[]): string[] {
  const start = new Set(names.map(normalize));
  const seen = new Set<string>();
  const stack = [...start];
  while (stack.length) {
    for (const next of directImplied(rules, stack.pop()!)) {
      if (seen.has(next) || start.has(next)) continue;
      seen.add(next);
      stack.push(next);
    }
  }
  return [...seen];
}

/** Normalize names, drop empty/self/duplicate entries. Never throws. */
export function sanitizeRules(rules: Partial<TagRules>): TagRules {
  const aliases: Record<string, string> = {};
  for (const [f, t] of Object.entries(rules.aliases ?? {})) {
    const from = normalize(f);
    const to = normalize(t);
    if (from && to && from !== to) aliases[from] = to;
  }
  const implications: Record<string, string[]> = {};
  for (const [k, vs] of Object.entries(rules.implications ?? {})) {
    const key = normalize(k);
    if (!key) continue;
    const list = [...new Set([...(implications[key] ?? []), ...vs.map(normalize)])]
      .filter((v) => v && v !== key)
      .sort();
    if (list.length) implications[key] = list;
  }
  const folderImplications: Record<string, string[]> = {};
  for (const [f, vs] of Object.entries(rules.folderImplications ?? {})) {
    const folder = normalizeFolderPath(f);
    if (!folder) continue;
    const list = [...new Set([...(folderImplications[folder] ?? []), ...vs.map(normalize)])]
      .filter(Boolean)
      .sort();
    if (list.length) folderImplications[folder] = list;
  }
  const exclusivities: ExclusivityRule[] = [];
  const usedIds = new Set<string>();
  let fallbackIdx = 1;
  for (const raw of rules.exclusivities ?? []) {
    const tags = [...new Set((raw?.tags ?? []).map(normalize).filter(Boolean))].sort();
    if (tags.length === 0) continue;
    const mode: ExclusivityMode = raw?.mode === "hard" ? "hard" : "soft";
    let id = (raw?.id ?? "").trim();
    while (!id || usedIds.has(id)) {
      id = `ex-${fallbackIdx++}`;
    }
    usedIds.add(id);
    exclusivities.push({ id, mode, tags });
  }
  return { aliases, implications, folderImplications, exclusivities };
}

/** Problems that make a rule set ambiguous or loop. Empty = valid. Expects sanitized rules. */
export function validateRules(rules: TagRules): string[] {
  const errors: string[] = [];
  for (const [from, to] of Object.entries(rules.aliases)) {
    if (isUnder(to, from)) errors.push(`Alias "${from}" can't point inside itself ("${to}").`);
    else if (resolveAlias(rules, to) !== to) errors.push(`Alias "${from}" points to "${to}", which is itself an alias. Point it at the final tag.`);
  }
  for (const [tag, implied] of Object.entries(rules.implications)) {
    if (resolveAlias(rules, tag) !== tag) errors.push(`"${tag}" is an alias; put its implications on "${resolveAlias(rules, tag)}".`);
    for (const t of implied) {
      if (isUnder(tag, t)) errors.push(`"${tag}" already implies its parent "${t}" through the hierarchy.`);
      else if (isUnder(t, tag)) errors.push(`"${tag}" can't imply its own child "${t}".`);
      else if (resolveAlias(rules, t) !== t) errors.push(`"${tag}" implies "${t}", which is an alias. Use "${resolveAlias(rules, t)}".`);
    }
    if (reachesUnder(rules, implied, tag)) errors.push(`Implications starting at "${tag}" loop back to it.`);
  }
  for (const [folder, implied] of Object.entries(rules.folderImplications ?? {})) {
    for (const t of implied) {
      if (resolveAlias(rules, t) !== t) {
        errors.push(`Folder "${folder}" implies "${t}", which is an alias. Use "${resolveAlias(rules, t)}".`);
      }
    }
  }
  for (const rule of rules.exclusivities ?? []) {
    for (const t of rule.tags) {
      if (resolveAlias(rules, t) !== t) {
        errors.push(`Exclusivity tag "${t}" is an alias. Use "${resolveAlias(rules, t)}".`);
      }
    }
    for (let i = 0; i < rule.tags.length; i++) {
      const a = rule.tags[i]!;
      for (let j = i + 1; j < rule.tags.length; j++) {
        const b = rule.tags[j]!;
        if (isUnder(b, a)) {
          errors.push(`"${b}" and "${a}" can't be mutually exclusive because "${b}" is under "${a}".`);
        } else if (isUnder(a, b)) {
          errors.push(`"${a}" and "${b}" can't be mutually exclusive because "${a}" is under "${b}".`);
        }
      }
    }
    if (rule.tags.length >= 2) {
      for (const a of rule.tags) {
        const implied = expandImplications(rules, [a]);
        for (const imp of implied) {
          for (const b of rule.tags) {
            if (b !== a && isUnder(imp, b)) {
              errors.push(`"${a}" implies "${imp}", which conflicts with mutually exclusive tag "${b}".`);
            }
          }
        }
      }
      for (const trig of Object.keys(rules.implications)) {
        const matched = rule.tags.find((a) => trig !== a && isUnder(trig, a));
        if (!matched) continue;
        const implied = expandImplications(rules, [trig]);
        for (const imp of implied) {
          for (const b of rule.tags) {
            if (b !== matched && isUnder(imp, b)) {
              errors.push(`"${trig}" implies "${imp}", which conflicts with mutually exclusive tags "${matched}" and "${b}".`);
            }
          }
        }
      }
    }
  }
  return [...new Set(errors)];
}

/** Following implications from `start` arrives back at `root` or beneath it. */
function reachesUnder(rules: TagRules, start: string[], root: string): boolean {
  const seen = new Set<string>();
  const stack = [...start];
  while (stack.length) {
    const n = stack.pop()!;
    if (isUnder(n, root)) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    stack.push(...directImplied(rules, n));
  }
  return false;
}

/** Rewrite every tag reference (alias targets, implication keys and values,
 *  folder-implication values, exclusivity members). `map` returns the new name,
 *  or the input unchanged. Alias *sources* and folder paths aren't tags, so
 *  they're left alone. Degenerate or conflicting rules introduced by a rename
 *  or merge (self/chained aliases, parent↔child implications, cycles, or
 *  exclusivity contradictions) are collapsed or dropped so the result stays
 *  valid under `validateRules`. */
export function rewriteRuleTags(rules: TagRules, map: (name: string) => string): TagRules {
  const resolveAliasInMap = (mapObj: Record<string, string>, name: string): string => {
    const n = normalize(name);
    let best: string | null = null;
    for (const from of Object.keys(mapObj)) {
      if (isUnder(n, from) && (best === null || from.length > best.length)) best = from;
    }
    return best === null ? n : mapObj[best] + n.slice(best.length);
  };

  // 1. Rewrite alias targets, dropping self-aliases and aliases pointing inside themselves.
  const aliases: Record<string, string> = {};
  for (const [f, t] of Object.entries(rules.aliases ?? {})) {
    const from = normalize(f);
    const to = normalize(map(t));
    if (from && to && from !== to && !isUnder(to, from)) aliases[from] = to;
  }

  // Collapse any alias chains introduced by renaming a target onto another alias
  // (dropping cycles or targets that end up inside their own source).
  for (let changed = true; changed; ) {
    changed = false;
    for (const from of Object.keys(aliases)) {
      let cur = aliases[from]!;
      const seen = new Set<string>([from, cur]);
      let ok = true;
      for (;;) {
        const next = resolveAliasInMap(aliases, cur);
        if (next === cur) break;
        if (seen.has(next) || isUnder(next, from)) {
          ok = false;
          break;
        }
        seen.add(next);
        cur = next;
      }
      if (!ok || cur === from || isUnder(cur, from)) {
        delete aliases[from];
        changed = true;
      } else if (cur !== aliases[from]) {
        aliases[from] = cur;
        changed = true;
      }
    }
  }

  // Map any tag and resolve through surviving aliases so rules never point at an alias source.
  const mapTag = (name: string): string => {
    const mapped = normalize(map(name));
    return mapped ? resolveAliasInMap(aliases, mapped) : "";
  };

  // 2. Folder implications
  const folderImplications: Record<string, string[]> = {};
  for (const [folder, vs] of Object.entries(rules.folderImplications ?? {})) {
    const list = [...new Set(vs.map(mapTag).filter(Boolean))].sort();
    if (list.length) folderImplications[folder] = list;
  }

  // 3. Exclusivities
  const exclusivities: ExclusivityRule[] = [];
  for (const rule of rules.exclusivities ?? []) {
    const mapped = [...new Set(rule.tags.map(mapTag).filter(Boolean))].sort();
    // Drop any tag that became a descendant of another member in the same set
    const cleaned = mapped.filter((t) => !mapped.some((other) => other !== t && isUnder(t, other)));
    if (cleaned.length > 0) exclusivities.push({ id: rule.id, mode: rule.mode, tags: cleaned });
  }

  // 4. Implications: drop hierarchy-redundant (child ⇒ parent) and invalid (parent ⇒ child) edges,
  //    then add surviving edges while rejecting any that create a cycle or contradict exclusivity.
  const rawImplications: Record<string, string[]> = {};
  for (const [k, vs] of Object.entries(rules.implications ?? {})) {
    const key = mapTag(k);
    if (!key) continue;
    const list = [...new Set([...(rawImplications[key] ?? []), ...vs.map(mapTag)])]
      .filter((v) => v && !isUnder(key, v) && !isUnder(v, key))
      .sort();
    if (list.length) rawImplications[key] = list;
  }

  const implications: Record<string, string[]> = {};
  const hasExclusivityContradiction = (candidate: TagRules): boolean => {
    for (const rule of candidate.exclusivities) {
      if (rule.tags.length < 2) continue;
      for (const a of rule.tags) {
        const implied = expandImplications(candidate, [a]);
        for (const imp of implied) {
          for (const b of rule.tags) {
            if (b !== a && isUnder(imp, b)) return true;
          }
        }
      }
      for (const trig of Object.keys(candidate.implications)) {
        const matched = rule.tags.find((a) => trig !== a && isUnder(trig, a));
        if (!matched) continue;
        const implied = expandImplications(candidate, [trig]);
        for (const imp of implied) {
          for (const b of rule.tags) {
            if (b !== matched && isUnder(imp, b)) return true;
          }
        }
      }
    }
    return false;
  };

  for (const key of Object.keys(rawImplications).sort()) {
    for (const v of rawImplications[key]!) {
      const prev = implications[key];
      implications[key] = prev ? [...prev, v] : [v];
      const candidate: TagRules = { aliases, implications, folderImplications, exclusivities };
      const createsCycle = Object.entries(implications).some(([k, list]) => reachesUnder(candidate, list, k));
      if (createsCycle || hasExclusivityContradiction(candidate)) {
        if (prev) implications[key] = prev;
        else delete implications[key];
      }
    }
  }

  return sanitizeRules({ aliases, implications, folderImplications, exclusivities });
}

/** Group tag + folder implications as many triggers → one implied tag, sorted alphabetically. */
export function groupAllImplicationsByImplied(
  implications: Record<string, string[]>,
  folderImplications: Record<string, string[]> = {},
): { implied: string; triggers: string[]; folders: string[] }[] {
  const byImplied = new Map<string, { triggers: string[]; folders: string[] }>();
  const ensure = (implied: string) => {
    let group = byImplied.get(implied);
    if (!group) {
      group = { triggers: [], folders: [] };
      byImplied.set(implied, group);
    }
    return group;
  };
  for (const [trigger, list] of Object.entries(implications)) {
    for (const implied of list) ensure(implied).triggers.push(trigger);
  }
  for (const [folder, list] of Object.entries(folderImplications)) {
    for (const implied of list) ensure(implied).folders.push(folder);
  }
  return [...byImplied.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([implied, { triggers, folders }]) => ({
      implied,
      triggers: triggers.sort((a, b) => a.localeCompare(b)),
      folders: folders.sort((a, b) => a.localeCompare(b)),
    }));
}

/** Group implications as many triggers → one implied tag, sorted alphabetically. */
export function groupImplicationsByImplied(
  implications: Record<string, string[]>,
): { implied: string; triggers: string[] }[] {
  const byImplied = new Map<string, string[]>();
  for (const [trigger, list] of Object.entries(implications)) {
    for (const implied of list) {
      const group = byImplied.get(implied);
      if (group) group.push(trigger);
      else byImplied.set(implied, [trigger]);
    }
  }
  return [...byImplied.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([implied, triggers]) => ({
      implied,
      triggers: triggers.sort((a, b) => a.localeCompare(b)),
    }));
}

/** Group aliases as many shorthands → one target tag, sorted alphabetically. */
export function groupAliasesByTarget(
  aliases: Record<string, string>,
): { target: string; shorthands: string[] }[] {
  const byTarget = new Map<string, string[]>();
  for (const [from, to] of Object.entries(aliases)) {
    const group = byTarget.get(to);
    if (group) group.push(from);
    else byTarget.set(to, [from]);
  }
  return [...byTarget.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([target, shorthands]) => ({
      target,
      shorthands: shorthands.sort((a, b) => a.localeCompare(b)),
    }));
}

export function addImplication(rules: TagRules, trigger: string, implied: string): TagRules {
  const t = normalize(trigger);
  const i = normalize(implied);
  if (!t || !i) return rules;
  const current = rules.implications[t] ?? [];
  if (current.includes(i)) return rules;
  return { ...rules, implications: { ...rules.implications, [t]: [...current, i] } };
}

export function removeImplication(rules: TagRules, trigger: string, implied: string): TagRules {
  const current = rules.implications[trigger];
  if (!current) return rules;
  const nextList = current.filter((x) => x !== implied);
  const next = { ...rules.implications };
  if (nextList.length === 0) delete next[trigger];
  else next[trigger] = nextList;
  return { ...rules, implications: next };
}

export function addFolderImplication(rules: TagRules, folder: string, implied: string): TagRules {
  const f = normalizeFolderPath(folder);
  const i = normalize(implied);
  if (!f || !i) return rules;
  const current = rules.folderImplications[f] ?? [];
  if (current.includes(i)) return rules;
  return { ...rules, folderImplications: { ...rules.folderImplications, [f]: [...current, i] } };
}

export function removeFolderImplication(rules: TagRules, folder: string, implied: string): TagRules {
  const current = rules.folderImplications[folder];
  if (!current) return rules;
  const nextList = current.filter((x) => x !== implied);
  const next = { ...rules.folderImplications };
  if (nextList.length === 0) delete next[folder];
  else next[folder] = nextList;
  return { ...rules, folderImplications: next };
}

export function removeImpliedTarget(rules: TagRules, implied: string): TagRules {
  const nextImp: Record<string, string[]> = {};
  for (const [trigger, list] of Object.entries(rules.implications)) {
    const kept = list.filter((x) => x !== implied);
    if (kept.length > 0) nextImp[trigger] = kept;
  }
  const nextFolders: Record<string, string[]> = {};
  for (const [folder, list] of Object.entries(rules.folderImplications ?? {})) {
    const kept = list.filter((x) => x !== implied);
    if (kept.length > 0) nextFolders[folder] = kept;
  }
  return { ...rules, implications: nextImp, folderImplications: nextFolders };
}

export function removeAliasTarget(rules: TagRules, target: string): TagRules {
  const next: Record<string, string> = {};
  for (const [from, to] of Object.entries(rules.aliases)) {
    if (to !== target) next[from] = to;
  }
  return { ...rules, aliases: next };
}

/** Member prefixes mutually exclusive with `tags` (and optionally their
 *  transitive implications). A tag matches a rule member `m` when `isUnder(t, m)`,
 *  which excludes every other member of that rule (and their descendants). */
export function conflictingExclusiveTags(
  rules: TagRules,
  tags: string | readonly string[],
  opts: { mode?: ExclusivityMode; includeImplications?: boolean } = {},
): string[] {
  const list = (typeof tags === "string" ? [tags] : tags).map(normalize).filter(Boolean);
  if (list.length === 0) return [];
  const effective = opts.includeImplications
    ? [...new Set([...list, ...expandImplications(rules, list)])]
    : list;
  const out = new Set<string>();
  for (const rule of rules.exclusivities ?? []) {
    if (rule.tags.length < 2) continue;
    if (opts.mode && rule.mode !== opts.mode) continue;
    for (const t of effective) {
      for (const member of rule.tags) {
        if (isUnder(t, member)) {
          for (const other of rule.tags) {
            if (other !== member) out.add(other);
          }
        }
      }
    }
  }
  return [...out].sort();
}

/** Implication triggers whose transitive implications hit any tag in `forbiddenPrefixes`.
 *  Used so suggesting a trigger (e.g. `sunrise ⇒ time/day`) is also suppressed when
 *  `time/day` is mutually exclusive with an existing tag (`time/night`). */
export function exclusiveImplicationTriggers(
  rules: TagRules,
  forbiddenPrefixes: readonly string[],
): string[] {
  if (forbiddenPrefixes.length === 0) return [];
  const triggers: string[] = [];
  for (const trigger of Object.keys(rules.implications ?? {})) {
    const implied = expandImplications(rules, [trigger]);
    if (implied.some((imp) => forbiddenPrefixes.some((p) => isUnder(imp, p)))) {
      triggers.push(trigger);
    }
  }
  return triggers.sort();
}

/** Whether `candidateTag` (or anything it implies, when `includeImplications` is true)
 *  is mutually exclusive with any tag in `existingTags`. */
export function isExcludedByExclusivity(
  rules: TagRules,
  candidateTag: string,
  existingTags: readonly string[],
  opts: { mode?: ExclusivityMode; includeImplications?: boolean } = {},
): boolean {
  const cand = normalize(candidateTag);
  if (!cand || existingTags.length === 0) return false;
  const forbidden = conflictingExclusiveTags(rules, existingTags, opts);
  if (forbidden.length === 0) return false;
  if (forbidden.some((p) => isUnder(cand, p))) return true;
  if (opts.includeImplications) {
    const implied = expandImplications(rules, [cand]);
    if (implied.some((imp) => forbidden.some((p) => isUnder(imp, p)))) return true;
  }
  return false;
}

/** Resolve an ordered batch of explicit (already alias-resolved) tags against both
 *  hierarchy redundancy and hard exclusivity rules. Later tags overwrite conflicting
 *  earlier tags from the same hard exclusivity set. */
export function resolveExplicitTagsBatch(rules: TagRules, tagsInOrder: readonly string[]): string[] {
  let kept: string[] = [];
  for (const raw of tagsInOrder) {
    const t = normalize(raw);
    if (!t) continue;
    // Already covered by a kept tag (exact or more specific descendant)
    if (kept.some((existing) => isUnder(existing, t))) continue;
    const hardConflicts = conflictingExclusiveTags(rules, [t], { mode: "hard", includeImplications: true });
    kept = kept.filter(
      (existing) => !isUnder(t, existing) && !hardConflicts.some((p) => isUnder(existing, p)),
    );
    kept.push(t);
  }
  return kept;
}

/** Generate a fresh ID for a new exclusivity rule. */
export function createExclusivityRuleId(rules: TagRules): string {
  const existing = new Set((rules.exclusivities ?? []).map((r) => r.id));
  let n = (rules.exclusivities?.length ?? 0) + 1;
  while (existing.has(`ex-${n}`)) n++;
  return `ex-${n}`;
}

export function setExclusivityMode(rules: TagRules, id: string, mode: ExclusivityMode): TagRules {
  return {
    ...rules,
    exclusivities: (rules.exclusivities ?? []).map((r) => (r.id === id ? { ...r, mode } : r)),
  };
}

export function addTagToExclusivityRule(
  rules: TagRules,
  id: string,
  tag: string,
  defaultMode: ExclusivityMode = "soft",
): TagRules {
  const n = normalize(tag);
  if (!n) return rules;
  const list = rules.exclusivities ?? [];
  const exists = list.some((r) => r.id === id);
  if (!exists) {
    return {
      ...rules,
      exclusivities: [{ id, mode: defaultMode, tags: [n] }, ...list],
    };
  }
  return {
    ...rules,
    exclusivities: list.map((r) =>
      r.id === id ? { ...r, tags: r.tags.includes(n) ? r.tags : [...r.tags, n].sort() } : r,
    ),
  };
}

export function removeTagFromExclusivityRule(rules: TagRules, id: string, tag: string): TagRules {
  const next: ExclusivityRule[] = [];
  for (const r of rules.exclusivities ?? []) {
    if (r.id !== id) {
      next.push(r);
      continue;
    }
    const tags = r.tags.filter((t) => t !== tag);
    if (tags.length > 0) next.push({ ...r, tags });
  }
  return { ...rules, exclusivities: next };
}

export function removeExclusivityRule(rules: TagRules, id: string): TagRules {
  return {
    ...rules,
    exclusivities: (rules.exclusivities ?? []).filter((r) => r.id !== id),
  };
}
