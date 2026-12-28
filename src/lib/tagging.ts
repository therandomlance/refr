/** Short label for a hierarchical tag: the last two segments. */
export function tagLabel(name: string) {
  const parts = name.split("/");
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : name;
}

/** Bottom-level (most specific) segment of a hierarchical tag. */
export function leafTagLabel(name: string) {
  const i = name.lastIndexOf("/");
  return i >= 0 ? name.slice(i + 1) : name;
}

/** Tag badges for a thumbnail. `context` = the tag being browsed: it and its
 *  ancestors are dropped (every file there has them), and its descendants are
 *  shown relative to it ("reference/figure/arms" in reference/figure → "arms").
 *  With `leafOnly` (mobile), every visible tag is reduced to its bottom-level
 *  segment regardless of page or context. */
export function tileTagBadges(
  names: string[],
  context?: string | null,
  opts?: { leafOnly?: boolean },
): { label: string; full: string }[] {
  const out: { label: string; full: string }[] = [];
  for (const full of names) {
    if (context && (full === context || context.startsWith(full + "/"))) continue;
    const label = opts?.leafOnly
      ? leafTagLabel(full)
      : context && full.startsWith(context + "/")
        ? full.slice(context.length + 1)
        : tagLabel(full);
    out.push({ label, full });
  }
  return out;
}

export type TileTagPill = {
  key: string;
  /** Muted parent prefix rendered before `label` in tier 2 (e.g. "marathon"). */
  prefix?: string;
  label: string;
  title: string;
  overflow?: boolean;
};

export type TileTagGroup = {
  /** Parent path for the hover panel (relative to context if browsing a tag), or null for flat tags. */
  parent: string | null;
  items: { leaf: string; full: string; hidden?: boolean }[];
};

export type TileTagLayout = {
  /** 1 = prefix-grouped compound pills (default), 2 = no-prefix grouped pills, 3 = no-prefix grouped + overflow */
  tier: 1 | 2 | 3;
  pills: TileTagPill[];
  /** Full grouped breakdown for the hover panel (empty when tier === 1 and no tags were blacklisted). */
  groups: TileTagGroup[];
  overflowCount: number;
  /** Number of tags hidden from the thumbnail pills by the blacklist (still shown in `groups`). */
  hiddenCount: number;
};

export type TagBlacklist = {
  exact: ReadonlySet<string>;
  prefixes: readonly string[];
};

/** Pre-compile a list of blacklisted tags for fast exact + descendant matching. */
export function compileTagBlacklist(tags?: readonly string[]): TagBlacklist | null {
  if (!tags?.length) return null;
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const raw of tags) {
    const t = raw.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
    if (!t || exact.has(t)) continue;
    exact.add(t);
    prefixes.push(`${t}/`);
  }
  return exact.size > 0 ? { exact, prefixes } : null;
}

/** True if `full` matches a blacklisted tag or is a descendant beneath one. */
export function isTagBlacklisted(full: string, blacklist: TagBlacklist | null | undefined): boolean {
  if (!blacklist) return false;
  const low = full.toLowerCase();
  if (blacklist.exact.has(low)) return true;
  for (const p of blacklist.prefixes) {
    if (low.startsWith(p)) return true;
  }
  return false;
}

const PILL_PAD_X = 16; // 8px left + 8px right
const OVERFLOW_PAD_X = 14;
const PILL_GAP = 4;

function estimateTextWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    if ("ilI1.,:;/|!'` ".includes(ch)) w += 3.1;
    else if ("fjrt()-[]".includes(ch)) w += 4.0;
    else if ("mwMW…@#%&".includes(ch)) w += 8.1;
    else if (ch >= "A" && ch <= "Z") w += 6.7;
    else w += 5.5;
  }
  return Math.ceil(w * 1.02);
}

function estimatePillWidth(pill: Pick<TileTagPill, "prefix" | "label" | "overflow">): number {
  const pad = pill.overflow ? OVERFLOW_PAD_X : PILL_PAD_X;
  const text = pill.prefix ? `${pill.prefix}/${pill.label}` : pill.label;
  return estimateTextWidth(text) + pad;
}

/** True when every pill fits horizontally without clipping and packs into `<= maxRows`. */
function fitsCleanly(widths: number[], availW: number, maxRows: number): boolean {
  let rows = 1;
  let rowW = 0;
  for (const w of widths) {
    if (w > availW) return false;
    if (rowW > 0 && rowW + PILL_GAP + w > availW) {
      rows++;
      if (rows > maxRows) return false;
      rowW = w;
    } else {
      rowW = rowW > 0 ? rowW + PILL_GAP + w : w;
    }
  }
  return true;
}

/**
 * Return `pills` ordered so CSS `flex-wrap` fits them into `<= maxRows` without
 * clipping, or `null` if they cannot fit. Keeps original order whenever it fits;
 * otherwise tries 2-row bin-packing (widest-first, restoring original order within
 * each row) so a wide middle pill doesn't strand a short pill onto row 3.
 */
function fitPillsInRows(pills: TileTagPill[], availW: number, maxRows: number): TileTagPill[] | null {
  const widths = pills.map(estimatePillWidth);
  if (fitsCleanly(widths, availW, maxRows)) return pills;
  if (widths.some((w) => w > availW)) return null;

  const indexed = pills.map((pill, idx) => ({ pill, idx, w: widths[idx]! }));
  indexed.sort((a, b) => b.w - a.w || a.idx - b.idx);

  const buckets: { items: typeof indexed; width: number }[] = Array.from({ length: maxRows }, () => ({
    items: [],
    width: 0,
  }));
  for (const item of indexed) {
    const target = buckets.find((b) => (b.width === 0 ? item.w : b.width + PILL_GAP + item.w) <= availW);
    if (!target) return null;
    target.width = target.width === 0 ? item.w : target.width + PILL_GAP + item.w;
    target.items.push(item);
  }

  // Restore natural order within each bucket, and order buckets by their earliest tag.
  const nonEmpty = buckets.filter((b) => b.items.length > 0);
  for (const b of nonEmpty) b.items.sort((a, b2) => a.idx - b2.idx);
  nonEmpty.sort((a, b) => a.items[0]!.idx - b.items[0]!.idx);

  const reordered = nonEmpty.flatMap((b) => b.items.map((x) => x.pill));
  return fitsCleanly(reordered.map(estimatePillWidth), availW, maxRows) ? reordered : null;
}

type ParsedEntry = {
  full: string;
  leaf: string;
  parentFull: string | null;
  parentShort: string | null;
  hidden: boolean;
};

type PillGroup = {
  key: string;
  parentFull: string | null;
  parentShort: string | null;
  items: ParsedEntry[];
};

function buildHoverGroups(entries: ParsedEntry[]): TileTagGroup[] {
  const hoverGroups: TileTagGroup[] = [];
  const byParent = new Map<string, TileTagGroup>();
  let flatSection: TileTagGroup | null = null;
  for (const e of entries) {
    const item = e.hidden ? { leaf: e.leaf, full: e.full, hidden: true } : { leaf: e.leaf, full: e.full };
    if (e.parentFull === null) {
      if (!flatSection) {
        flatSection = { parent: null, items: [] };
        hoverGroups.push(flatSection);
      }
      flatSection.items.push(item);
    } else {
      let g = byParent.get(e.parentFull);
      if (!g) {
        g = { parent: e.parentFull, items: [] };
        byParent.set(e.parentFull, g);
        hoverGroups.push(g);
      }
      g.items.push(item);
    }
  }
  return hoverGroups;
}

/**
 * Progressive 3-tier thumbnail tag layout targeting at most `maxRows` (default 2) rows:
 *   1. Prefix-grouped compound pills (default, no overflow)
 *   2. Grouped pills with no prefix (no overflow)
 *   3. Grouped pills with no prefix, with `+N` overflow
 *
 * Blacklisted tags (and their descendants) are omitted from thumbnail pills,
 * while remaining visible in `groups` for the hover panel.
 */
export function layoutTileTags(
  names: string[],
  context?: string | null,
  opts?: {
    leafOnly?: boolean;
    availableWidth?: number;
    maxRows?: number;
    blacklist?: TagBlacklist | readonly string[] | null;
  },
): TileTagLayout {
  const blacklist = Array.isArray(opts?.blacklist)
    ? compileTagBlacklist(opts.blacklist)
    : (opts?.blacklist as TagBlacklist | null | undefined) ?? null;

  if (opts?.leafOnly) {
    const badges = tileTagBadges(names, context, { leafOnly: true });
    const visible = blacklist ? badges.filter((b) => !isTagBlacklisted(b.full, blacklist)) : badges;
    return {
      tier: 1,
      pills: visible.map((b) => ({ key: b.full, label: b.label, title: b.full })),
      groups: [],
      overflowCount: 0,
      hiddenCount: badges.length - visible.length,
    };
  }

  const allEntries: ParsedEntry[] = [];
  for (const full of names) {
    if (context && (full === context || context.startsWith(full + "/"))) continue;
    const relative = context && full.startsWith(context + "/") ? full.slice(context.length + 1) : full;
    const parts = relative.split("/");
    const leaf = parts[parts.length - 1] ?? relative;
    const parentFull = parts.length >= 2 ? parts.slice(0, -1).join("/") : null;
    const parentShort = parts.length >= 2 ? parts[parts.length - 2]! : null;
    const hidden = isTagBlacklisted(full, blacklist);
    allEntries.push({ full, leaf, parentFull, parentShort, hidden });
  }

  const entries = blacklist ? allEntries.filter((e) => !e.hidden) : allEntries;
  const hiddenCount = allEntries.length - entries.length;

  if (entries.length === 0) {
    return { tier: 1, pills: [], groups: [], overflowCount: 0, hiddenCount };
  }

  const maxRows = opts?.maxRows ?? 2;
  const availW = opts?.availableWidth;

  // Group visible siblings that share an exact parent path; flat tags stay individual pills.
  const pillGroups: PillGroup[] = [];
  const byParent = new Map<string, PillGroup>();
  for (const e of entries) {
    if (e.parentFull === null) {
      pillGroups.push({ key: e.full, parentFull: null, parentShort: null, items: [e] });
    } else {
      let g = byParent.get(e.parentFull);
      if (!g) {
        g = { key: `g:${e.parentFull}`, parentFull: e.parentFull, parentShort: e.parentShort, items: [] };
        byParent.set(e.parentFull, g);
        pillGroups.push(g);
      }
      g.items.push(e);
    }
  }

  // Hover panel always includes all context-matching tags (including blacklisted ones).
  const hoverGroups = buildHoverGroups(allEntries);
  const tier1Groups = hiddenCount > 0 ? hoverGroups : [];

  // Tier 1 (Default): Prefix-grouped compound pills (no overflow)
  const tier1Pills: TileTagPill[] = pillGroups.map((g) => ({
    key: g.key,
    prefix: g.parentShort ?? undefined,
    label: g.items.map((i) => i.leaf).join(", "),
    title: g.items.map((i) => i.full).join(", "),
  }));

  if (availW === undefined || !Number.isFinite(availW) || availW <= 0) {
    return { tier: 1, pills: tier1Pills, groups: tier1Groups, overflowCount: 0, hiddenCount };
  }

  // If there is only a single flat tag (no parent to strip), keep Tier 1 even on ultra-narrow tiles.
  if (entries.length === 1 && entries[0]!.parentFull === null) {
    return { tier: 1, pills: tier1Pills, groups: tier1Groups, overflowCount: 0, hiddenCount };
  }

  const tier1Fit = fitPillsInRows(tier1Pills, availW, maxRows);
  if (tier1Fit) {
    return { tier: 1, pills: tier1Fit, groups: tier1Groups, overflowCount: 0, hiddenCount };
  }

  // Tier 2: Grouped pills with no prefix (no overflow)
  const tier2Pills: TileTagPill[] = pillGroups.map((g) => ({
    key: g.key,
    label: g.items.map((i) => i.leaf).join(", "),
    title: g.items.map((i) => i.full).join(", "),
  }));
  const tier2Fit = fitPillsInRows(tier2Pills, availW, maxRows);
  if (tier2Fit) {
    return { tier: 2, pills: tier2Fit, groups: hoverGroups, overflowCount: 0, hiddenCount };
  }

  // Tier 3: Grouped pills with no prefix, with `+N` overflow (strictly <= maxRows)
  const pills: TileTagPill[] = [];
  let row = 1;
  let rowW = 0;
  let shownTags = 0;
  const totalTags = entries.length;

  const moreWidthFor = (count: number) =>
    count > 0 ? estimatePillWidth({ label: `+${count}`, overflow: true }) : 0;

  // Suffix tag count after group index `gi`
  const laterCounts = new Array<number>(pillGroups.length).fill(0);
  for (let i = pillGroups.length - 2; i >= 0; i--) {
    laterCounts[i] = laterCounts[i + 1]! + pillGroups[i + 1]!.items.length;
  }

  /** Trim a multi-leaf group to the longest whole-leaf prefix fitting within `budgetW`. */
  const fitLeaves = (g: PillGroup, budgetW: number, reserveMoreFor: (omittedFromGroup: number) => number) => {
    let bestCount = 0;
    let bestLabel = "";
    let bestW = 0;
    for (let k = 1; k <= g.items.length; k++) {
      const label = g.items.slice(0, k).map((i) => i.leaf).join(", ");
      const w = estimatePillWidth({ label });
      const needMore = reserveMoreFor(g.items.length - k);
      const totalNeeded = needMore > 0 ? w + PILL_GAP + needMore : w;
      if (totalNeeded <= budgetW) {
        bestCount = k;
        bestLabel = label;
        bestW = w;
      } else {
        break;
      }
    }
    return { count: bestCount, label: bestLabel, width: bestW };
  };

  for (let gi = 0; gi < pillGroups.length; gi++) {
    const g = pillGroups[gi]!;
    const later = laterCounts[gi]!;
    const fullLabel = g.items.map((i) => i.leaf).join(", ");
    const fullW = estimatePillWidth({ label: fullLabel });

    // Try placing the whole group cleanly first.
    const tryWholeOnRow = (r: number, curW: number): boolean => {
      const spaceLeft = curW > 0 ? availW - curW - PILL_GAP : availW;
      const omittedIfStopAfter = totalTags - (shownTags + g.items.length);
      // On the last row (or if there are no later groups), make sure any `+N` fits right alongside.
      const needMore = r === maxRows || later === 0 ? moreWidthFor(omittedIfStopAfter) : 0;
      const needed = needMore > 0 ? fullW + PILL_GAP + needMore : fullW;
      return needed <= spaceLeft;
    };

    if (tryWholeOnRow(row, rowW)) {
      pills.push({ key: g.key, label: fullLabel, title: g.items.map((i) => i.full).join(", ") });
      rowW = rowW > 0 ? rowW + PILL_GAP + fullW : fullW;
      shownTags += g.items.length;
      continue;
    }

    // If the whole group doesn't fit on the current row, try advancing to the next row first.
    if (rowW > 0 && row < maxRows && tryWholeOnRow(row + 1, 0)) {
      row++;
      rowW = 0;
      pills.push({ key: g.key, label: fullLabel, title: g.items.map((i) => i.full).join(", ") });
      rowW = fullW;
      shownTags += g.items.length;
      continue;
    }

    // Otherwise, if this is a multi-leaf group, try fitting a trimmed prefix of its leaves.
    if (g.items.length > 1) {
      const reserve = (omittedFromGroup: number) => {
        const omittedTotal = totalTags - (shownTags + (g.items.length - omittedFromGroup));
        return row === maxRows || later === 0 ? moreWidthFor(omittedTotal) : 0;
      };
      const curSpace = rowW > 0 ? availW - rowW - PILL_GAP : availW;
      let fit = fitLeaves(g, curSpace, reserve);
      if (fit.count === 0 && rowW > 0 && row < maxRows) {
        row++;
        rowW = 0;
        const nextReserve = (omittedFromGroup: number) => {
          const omittedTotal = totalTags - (shownTags + (g.items.length - omittedFromGroup));
          return row === maxRows || later === 0 ? moreWidthFor(omittedTotal) : 0;
        };
        fit = fitLeaves(g, availW, nextReserve);
      }
      if (fit.count > 0) {
        const chosen = g.items.slice(0, fit.count);
        pills.push({ key: g.key, label: fit.label, title: chosen.map((i) => i.full).join(", ") });
        rowW = rowW > 0 ? rowW + PILL_GAP + fit.width : fit.width;
        shownTags += fit.count;
        // If we are on the final row and had to trim this group, stop here so `+N` sits cleanly next to it.
        if (row === maxRows) break;
        continue;
      }
    }

    // Group doesn't fit on current row or next row -> stop packing (remaining go into `+N`).
    break;
  }

  // Fallback for ultra-narrow tiles: always show at least the first leaf (CSS ellipsis handles clipping).
  if (pills.length === 0) {
    const first = entries[0]!;
    pills.push({ key: first.full, label: first.leaf, title: first.full });
    shownTags = 1;
  }

  const overflowCount = Math.max(0, totalTags - shownTags);
  if (overflowCount > 0) {
    pills.push({
      key: "__overflow__",
      label: `+${overflowCount}`,
      title: `${overflowCount} more ${overflowCount === 1 ? "tag" : "tags"}`,
      overflow: true,
    });
  }

  return {
    tier: 3,
    pills,
    groups: hoverGroups,
    overflowCount,
    hiddenCount,
  };
}
