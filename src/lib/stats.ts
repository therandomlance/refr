export type TagTreeStatNode = {
  name: string;
  label: string;
  count: number;
  children: TagTreeStatNode[];
};

export type ArchiveYearStat = {
  year: number;
  count: number;
  /** 12 entries (index 0 = Jan .. 11 = Dec). */
  months: number[];
};

export const MONTH_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Build a hierarchical tree from flat `{ name, count }[]` tag-tree rows,
 *  sorted descending by count then alphabetically at every level. */
export function buildTagStatTree(flat: { name: string; count: number }[]): TagTreeStatNode[] {
  const byName = new Map<string, TagTreeStatNode>();
  const sorted = [...flat].sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));

  const ensureNode = (fullName: string, count: number): TagTreeStatNode => {
    const existing = byName.get(fullName);
    if (existing) {
      if (count > existing.count) existing.count = count;
      return existing;
    }
    const slash = fullName.lastIndexOf("/");
    const label = slash === -1 ? fullName : fullName.slice(slash + 1);
    const node: TagTreeStatNode = { name: fullName, label, count, children: [] };
    byName.set(fullName, node);
    if (slash !== -1) {
      const parent = ensureNode(fullName.slice(0, slash), count);
      if (!parent.children.includes(node)) parent.children.push(node);
    }
    return node;
  };

  for (const row of sorted) {
    if (!row.name || row.count <= 0) continue;
    ensureNode(row.name, row.count);
  }

  const roots: TagTreeStatNode[] = [];
  for (const node of byName.values()) {
    if (!node.name.includes("/")) roots.push(node);
  }

  const sortNodes = (list: TagTreeStatNode[]) => {
    list.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    for (const n of list) sortNodes(n.children);
  };
  sortNodes(roots);
  return roots;
}

/** Aggregate `YYYY-MM` count rows into sorted per-year stats with 12 monthly buckets. */
export function buildArchiveTimeline(rows: { ym: string; count: number }[]): ArchiveYearStat[] {
  const byYear = new Map<number, number[]>();
  for (const r of rows) {
    if (!r.ym || r.count <= 0) continue;
    const match = /^(\d{4})-(\d{2})$/.exec(r.ym);
    if (!match) continue;
    const year = Number(match[1]);
    const monthIdx = Number(match[2]) - 1;
    if (!Number.isFinite(year) || monthIdx < 0 || monthIdx > 11) continue;
    let months = byYear.get(year);
    if (!months) {
      months = new Array<number>(12).fill(0);
      byYear.set(year, months);
    }
    months[monthIdx] = (months[monthIdx] ?? 0) + r.count;
  }

  return [...byYear.entries()]
    .sort(([a], [b]) => a - b)
    .map(([year, months]) => ({
      year,
      count: months.reduce((sum, n) => sum + n, 0),
      months,
    }));
}

/** Human-readable binary byte size (e.g. "18.4 MB", "48.6 GB"). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const decimals = idx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}
