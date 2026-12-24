import { ancestors, isUnder, normalize } from "./tag-names";

/**
 * Tag aliases and implications (Hydrus-style), stored as `data/tag-rules.json`.
 * Pure + client-safe: the server applies them in `setTags` and search, the
 * Tagging → Rules tab validates edits with the same functions.
 *
 * - alias `from → to`: typing/searching `from` (or `from/...`) means `to` (or `to/...`).
 * - implication `tag ⇒ [implied]`: adding `tag` (or any descendant) also adds
 *   `implied`, transitively.
 *
 * Tags hidden from the main timeline live in config (`timelineExclude`), not here.
 */
export type TagRules = {
  aliases: Record<string, string>;
  implications: Record<string, string[]>;
};

export const EMPTY_RULES: TagRules = { aliases: {}, implications: {} };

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
export function sanitizeRules(rules: TagRules): TagRules {
  const aliases: Record<string, string> = {};
  for (const [f, t] of Object.entries(rules.aliases)) {
    const from = normalize(f);
    const to = normalize(t);
    if (from && to && from !== to) aliases[from] = to;
  }
  const implications: Record<string, string[]> = {};
  for (const [k, vs] of Object.entries(rules.implications)) {
    const key = normalize(k);
    if (!key) continue;
    const list = [...new Set([...(implications[key] ?? []), ...vs.map(normalize)])]
      .filter((v) => v && v !== key)
      .sort();
    if (list.length) implications[key] = list;
  }
  return { aliases, implications };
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

/** Rewrite every tag reference (alias targets, implication keys and values).
 *  `map` returns the new name, or the input unchanged. Alias *sources* are
 *  typed shorthands, not tags, so they're left alone. */
export function rewriteRuleTags(rules: TagRules, map: (name: string) => string): TagRules {
  const aliases = Object.fromEntries(Object.entries(rules.aliases).map(([f, t]) => [f, map(t)]));
  const implications: Record<string, string[]> = {};
  for (const [k, vs] of Object.entries(rules.implications)) {
    const key = map(k);
    implications[key] = [...(implications[key] ?? []), ...vs.map(map)];
  }
  return sanitizeRules({ aliases, implications });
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

export function removeImpliedTarget(rules: TagRules, implied: string): TagRules {
  const next: Record<string, string[]> = {};
  for (const [trigger, list] of Object.entries(rules.implications)) {
    const kept = list.filter((x) => x !== implied);
    if (kept.length > 0) next[trigger] = kept;
  }
  return { ...rules, implications: next };
}

export function removeAliasTarget(rules: TagRules, target: string): TagRules {
  const next: Record<string, string> = {};
  for (const [from, to] of Object.entries(rules.aliases)) {
    if (to !== target) next[from] = to;
  }
  return { ...rules, aliases: next };
}
