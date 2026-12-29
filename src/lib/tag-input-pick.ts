/** Pure decision logic for TagInput's Enter key (kept free of tRPC for tests). */
import { KEYWORD_GROUPS, KEYWORD_HINTS, parseValueKeyword } from "./keywords";
import { isStrongMatch } from "./match";

export function stripModifiers(raw: string): string {
  return raw.replace(/^[-~=]+/, "").trim();
}

/** Attach typed -/~/= prefixes onto the committed tag name. */
export function applyModifiers(raw: string, tag: string): string {
  const m = /^[-~=]+/.exec(raw);
  return (m?.[0] ?? "") + tag;
}

/** Rows that fill the input (more typing expected) rather than commit a chip. */
export const FILL_ROWS = ["suggest:", "path:", ...KEYWORD_HINTS, ...KEYWORD_GROUPS] as const;
export const isFillRow = (name: string) => (FILL_ROWS as readonly string[]).includes(name);

/** Keyword autocomplete rows for `typed` (modifiers already stripped). Every
 *  namespaced keyword (`tagged:`, `filetype:`, `wallpaper:`, `orient:`, `is:`, `has:`)
 *  collapses into its namespace fill row initially and while typing toward the
 *  namespace; its options appear once that namespace is typed or tabbed in. */
export function keywordRowsFor(keywords: readonly string[], typed: string): { groups: string[]; keywords: string[] } {
  const t = typed.toLowerCase();
  // Collect all namespaces present in `keywords` (in order) so new namespaced keywords
  // automatically collapse to their namespace without drifting from KEYWORD_GROUPS.
  const namespaces: string[] = [];
  for (const k of keywords) {
    const colon = k.indexOf(":");
    if (colon > 0) {
      const ns = k.slice(0, colon + 1);
      if (!namespaces.includes(ns)) namespaces.push(ns);
    }
  }
  const collapsed = namespaces.filter((g) => g.includes(t) && !t.startsWith(g));
  return {
    groups: collapsed,
    keywords: keywords.filter((k) => {
      const colon = k.indexOf(":");
      if (colon > 0) {
        const ns = k.slice(0, colon + 1);
        // Only reveal namespaced options once the user has typed/tabbed in the namespace.
        if (!t.startsWith(ns)) return false;
      }
      return k.toLowerCase().includes(t);
    }),
  };
}

/** Completion-mode prefixes whose rows carry the same prefix as the input. */
const MODE_PREFIXES = ["path:", "suggest:", "filetype:"];

/** Whether a row is a good enough match for `typed` that bare Enter may take
 *  it: exact, prefix, or a segment/word start — never a mid-word substring
 *  (typing a new tag `red` must not pick `tired`). Alias rows also match by alias. */
export function rowMatches(row: { name: string; alias?: string }, typed: string): boolean {
  const mode = MODE_PREFIXES.find((p) => typed.toLowerCase().startsWith(p) && row.name.toLowerCase().startsWith(p));
  const [name, term] = mode ? [row.name.slice(mode.length), typed.slice(mode.length)] : [row.name, typed];
  return isStrongMatch(name, term) || (row.alias !== undefined && isStrongMatch(row.alias, typed));
}

/** Whether the current typed input is eligible for a semantic text search row. */
export function canShowSemantic({
  enabled,
  raw,
  modeActive,
  keywords,
}: {
  enabled: boolean;
  raw: string;
  /** true when inside path:, suggest:, or filetype: completion mode */
  modeActive: boolean;
  keywords: readonly string[];
}): boolean {
  if (!enabled || modeActive) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // Tag modifiers (-not, ~or, =exact) and wildcards don't apply to semantic text chips
  if (/^[-~=]/.test(trimmed) || trimmed.includes("*")) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("color:") || isFillRow(lower)) return false;
  if (parseValueKeyword(trimmed)) return false;
  if (keywords.some((k) => k.includes(":") && k.toLowerCase() === lower)) return false;
  return true;
}

/** Initial highlight once rows describe `typed`: the semantic row when editing an
 *  existing semantic chip, else the exact row, else the first strong match, else
 *  the semantic row (when eligible), else none (-1 → Enter commits the typed text).
 *  While results are still loading nothing is highlighted (unless editing a
 *  semantic chip), so a keyword or semantic row can't beat pending tag rows. */
export function defaultHighlight({
  rows,
  typed,
  pending,
  showSemantic,
  preferSemantic = false,
}: {
  rows: readonly { name: string; alias?: string }[];
  typed: string;
  pending: boolean;
  showSemantic: boolean;
  preferSemantic?: boolean;
}): number {
  if (preferSemantic && showSemantic) return rows.length;
  if (pending) return -1;
  const exact = rows.findIndex((r) => r.name.toLowerCase() === typed.toLowerCase());
  if (exact >= 0) return exact;
  const strong = rows.findIndex((r) => rowMatches(r, typed));
  if (strong >= 0) return strong;
  return showSemantic ? rows.length : -1;
}

export type EnterAction =
  | { kind: "none" }
  | { kind: "literal"; value: string }
  | { kind: "semantic" }
  | { kind: "fill"; prefix: string }
  | { kind: "pick"; name: string };

export function resolveEnter({
  raw,
  debounced,
  open,
  rows,
  highlight,
  showSemantic,
  navigated,
  pending = false,
  shiftKey = false,
  preferSemantic = false,
}: {
  raw: string;
  /** the (debounced) term the visible rows were built from */
  debounced: string;
  open: boolean;
  rows: readonly { name: string }[];
  highlight: number;
  showSemantic: boolean;
  /** the user moved the highlight (arrows / hover) since the rows last changed */
  navigated: boolean;
  /** server results for the current term haven't arrived yet */
  pending?: boolean;
  /** Shift+Enter forces a semantic search whenever eligible */
  shiftKey?: boolean;
  /** true while editing an existing semantic chip */
  preferSemantic?: boolean;
}): EnterAction {
  const typed = raw.trim();
  if (shiftKey && showSemantic && typed) return { kind: "semantic" };
  const literal: EnterAction = typed ? { kind: "literal", value: typed } : { kind: "none" };
  // dropdown closed (Esc / outside click) → keep semantic when editing one, else literal
  if (!open) return preferSemantic && showSemantic && typed ? { kind: "semantic" } : literal;
  // rows still describe an older prefix → never let a stale tag row win
  // (the semantic row always reflects live `raw`, so picking it stays valid)
  if (stripModifiers(raw) !== debounced) {
    if (showSemantic && typed && ((navigated && highlight === rows.length) || (preferSemantic && !navigated))) {
      return { kind: "semantic" };
    }
    return literal;
  }
  // tag/path rows not back yet → the visible rows are incomplete (keywords only)
  if (pending && !navigated) {
    return preferSemantic && showSemantic && typed ? { kind: "semantic" } : literal;
  }
  if (!navigated) {
    // bare Enter on an empty box shouldn't fill a keyword row
    if (!typed) return { kind: "none" };
    // keep a typed wildcard / complete value keyword (w>2000, added:7d) unless a
    // row was explicitly chosen — never let the semantic row swallow it
    if (typed.includes("*") || parseValueKeyword(stripModifiers(typed))) return literal;
  }
  if (showSemantic && highlight === rows.length) return { kind: "semantic" };
  const pick = rows[highlight];
  if (pick && isFillRow(pick.name)) return { kind: "fill", prefix: pick.name };
  if (pick) return { kind: "pick", name: pick.name };
  return literal;
}
