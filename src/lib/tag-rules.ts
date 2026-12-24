import { ancestors, isUnder, normalize } from "./tag-names";

/**
 * Tag aliases and implications (Hydrus-style), stored as `data/tag-rules.json`.
 * Pure + client-safe: the server applies them in `setTags`, scanning, and search,
 * and Settings → Tags validates edits with the same functions.
 *
 * - alias `from → to`: typing/searching `from` (or `from/...`) means `to` (or `to/...`).
 * - implication `tag ⇒ [implied]`: adding `tag` (or any descendant) also adds
 *   `implied`, transitively.
 * - folderImplication `folder ⇒ [implied]`: files in `folder` (or a subfolder)
 *   get `implied` (and its transitive implications) on scan and backfill.
 *
 * Tags hidden from the main timeline live in config (`timelineExclude`), not here.
 */
export type TagRules = {
  aliases: Record<string, string>;
  implications: Record<string, string[]>;
  folderImplications: Record<string, string[]>;
};

export const EMPTY_RULES: TagRules = { aliases: {}, implications: {}, folderImplications: {} };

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
  return { aliases, implications, folderImplications };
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
 *  folder-implication values). `map` returns the new name, or the input unchanged.
 *  Alias *sources* and folder paths aren't tags, so they're left alone. */
export function rewriteRuleTags(rules: TagRules, map: (name: string) => string): TagRules {
  const aliases = Object.fromEntries(Object.entries(rules.aliases).map(([f, t]) => [f, map(t)]));
  const implications: Record<string, string[]> = {};
  for (const [k, vs] of Object.entries(rules.implications)) {
    const key = map(k);
    implications[key] = [...(implications[key] ?? []), ...vs.map(map)];
  }
  const folderImplications: Record<string, string[]> = {};
  for (const [folder, vs] of Object.entries(rules.folderImplications ?? {})) {
    folderImplications[folder] = [...(folderImplications[folder] ?? []), ...vs.map(map)];
  }
  return sanitizeRules({ aliases, implications, folderImplications });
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
