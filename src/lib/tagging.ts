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
