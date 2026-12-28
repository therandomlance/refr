import type { TreeNodeData } from "refr/app/_components/tree";
import {
  isAutoVisualGroupLabel,
  visualGroupTitle,
  type VisualGroupNode,
  type VisualGroupSummary,
} from "refr/lib/clusters";
import { normalizeSearchTerms } from "refr/lib/settings-search";

export type FolderSearchNode = {
  path: string;
  name: string;
  parentPath: string | null;
  count: number;
  hasChildren: boolean;
};

function matchesAllTerms(text: string, terms: readonly string[]): boolean {
  const low = text.toLowerCase();
  return terms.every((t) => low.includes(t));
}

function matchesAnyTerm(text: string, terms: readonly string[]): boolean {
  const low = text.toLowerCase();
  return terms.some((t) => low.includes(t));
}

/**
 * Filter a hierarchical tag list into a pre-expanded tree containing every
 * matching tag and its ancestors. Descendants that only match via an already-
 * matching ancestor are not force-expanded unless their own segment also
 * matches a term (their parent stays expandable so the user can still open it).
 */
export function filterTagTree(
  tagNames: readonly string[],
  tagCounts: ReadonlyMap<string, number>,
  query: string,
): TreeNodeData[] {
  const terms = normalizeSearchTerms(query);
  if (terms.length === 0) return [];

  // Collect every segment path in the tree and track which paths have children.
  const allPaths = new Set<string>();
  const hasChildrenSet = new Set<string>();
  for (const full of tagNames) {
    const parts = full.split("/");
    let acc = "";
    for (let i = 0; i < parts.length; i++) {
      const prev = acc;
      acc = i === 0 ? parts[i]! : `${acc}/${parts[i]!}`;
      allPaths.add(acc);
      if (prev) hasChildrenSet.add(prev);
    }
  }

  // Find primary matches and mark all their ancestors for inclusion.
  const included = new Set<string>();
  for (const full of allPaths) {
    if (!matchesAllTerms(full, terms)) continue;
    const slash = full.lastIndexOf("/");
    const parent = slash === -1 ? null : full.slice(0, slash);
    const seg = slash === -1 ? full : full.slice(slash + 1);
    if (parent !== null && matchesAllTerms(parent, terms) && !matchesAnyTerm(seg, terms)) {
      continue;
    }
    let cur: string | null = full;
    while (cur !== null && !included.has(cur)) {
      included.add(cur);
      const s = cur.lastIndexOf("/");
      cur = s === -1 ? null : cur.slice(0, s);
    }
  }

  if (included.size === 0) return [];

  // Build parent → sorted child keys map over the included subset.
  const childrenByParent = new Map<string | null, string[]>();
  for (const key of included) {
    const slash = key.lastIndexOf("/");
    const parent = slash === -1 ? null : key.slice(0, slash);
    const list = childrenByParent.get(parent);
    if (list) list.push(key);
    else childrenByParent.set(parent, [key]);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => {
      const an = a.slice(a.lastIndexOf("/") + 1);
      const bn = b.slice(b.lastIndexOf("/") + 1);
      return an.localeCompare(bn);
    });
  }

  const build = (key: string): TreeNodeData => {
    const seg = key.slice(key.lastIndexOf("/") + 1);
    const kids = childrenByParent.get(key);
    return {
      name: seg,
      key,
      count: tagCounts.get(key),
      hasChildren: hasChildrenSet.has(key),
      // Only supply controlled `children` when this node has matching descendants;
      // leaf matches stay undefined so clicking their caret can still lazy-load.
      children: kids && kids.length > 0 ? kids.map(build) : undefined,
    };
  };

  return (childrenByParent.get(null) ?? []).map(build);
}

/**
 * Assemble the server's `browse.searchFolders` flat ancestor+match list into
 * nested `TreeNodeData[]` roots. Leaf matches keep `children: undefined` so
 * their caret can still lazy-load live subfolders on disk.
 */
export function buildFolderSearchTree(nodes: readonly FolderSearchNode[]): TreeNodeData[] {
  if (nodes.length === 0) return [];
  const byPath = new Map(nodes.map((n) => [n.path, n]));
  const childrenByParent = new Map<string | null, FolderSearchNode[]>();

  for (const n of nodes) {
    const parentKey = n.parentPath !== null && byPath.has(n.parentPath) ? n.parentPath : null;
    const list = childrenByParent.get(parentKey);
    if (list) list.push(n);
    else childrenByParent.set(parentKey, [n]);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name));
  }

  const build = (n: FolderSearchNode): TreeNodeData => {
    const kids = childrenByParent.get(n.path);
    return {
      name: n.name,
      key: n.path,
      count: n.count,
      hasChildren: n.hasChildren || Boolean(kids && kids.length > 0),
      children: kids && kids.length > 0 ? kids.map(build) : undefined,
    };
  };

  return (childrenByParent.get(null) ?? []).map(build);
}

/**
 * Filter visual group nodes (plus Unclustered) into a pre-expanded tree
 * preserving sibling order, thumbnails, counts, and label metadata.
 */
export function filterVisualTree(
  nodes: readonly VisualGroupNode[],
  summary: VisualGroupSummary | undefined,
  query: string,
  labelHintFor: (n: VisualGroupNode) => string,
): TreeNodeData[] {
  const terms = normalizeSearchTerms(query);
  if (terms.length === 0) return [];

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const titleOf = (n: VisualGroupNode) => visualGroupTitle(n.label, "Untitled group", n.labelSource);
  const ownTextOf = (n: VisualGroupNode) => {
    const t = titleOf(n);
    return n.label && n.label !== t ? `${t} ${n.label}` : t;
  };

  const chainCache = new Map<number, string>();
  const chainTextOf = (id: number): string => {
    const cached = chainCache.get(id);
    if (cached !== undefined) return cached;
    const parts: string[] = [];
    let cur: number | null = id;
    const seen = new Set<number>();
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const node = byId.get(cur);
      if (!node) break;
      parts.unshift(ownTextOf(node));
      cur = node.parentId;
    }
    const text = parts.join(" / ");
    chainCache.set(id, text);
    return text;
  };

  const included = new Set<number>();
  for (const n of nodes) {
    const chain = chainTextOf(n.id);
    if (!matchesAllTerms(chain, terms)) continue;
    const parentMatches = n.parentId !== null && matchesAllTerms(chainTextOf(n.parentId), terms);
    if (parentMatches && !matchesAnyTerm(ownTextOf(n), terms)) continue;
    let cur: number | null = n.id;
    const seen = new Set<number>();
    while (cur !== null && !seen.has(cur) && !included.has(cur)) {
      seen.add(cur);
      included.add(cur);
      cur = byId.get(cur)?.parentId ?? null;
    }
  }

  const build = (n: VisualGroupNode, keyPrefix: string): TreeNodeData => {
    const key = keyPrefix ? `${keyPrefix}/${n.id}` : String(n.id);
    const title = titleOf(n);
    const kids = n.childIds
      .filter((cid) => included.has(cid))
      .map((cid) => byId.get(cid))
      .filter((c): c is VisualGroupNode => c !== undefined)
      .map((c) => build(c, key));
    return {
      name: title,
      key,
      count: n.size,
      thumbId: n.previewIds[0],
      autoLabel: isAutoVisualGroupLabel(n.labelSource),
      tooltip: `${isAutoVisualGroupLabel(n.labelSource) ? "*" : ""}${title} — ${labelHintFor(n)}`,
      hasChildren: n.childIds.length > 0,
      children: kids.length > 0 ? kids : undefined,
    };
  };

  const out: TreeNodeData[] = nodes
    .filter((n) => n.parentId === null && included.has(n.id))
    .map((n) => build(n, ""));

  if (summary && summary.unclusteredCount > 0 && matchesAllTerms("Unclustered", terms)) {
    out.push({
      name: "Unclustered",
      key: "unclustered",
      count: summary.unclusteredCount,
      thumbId: summary.unclusteredPreviewIds[0],
      hasChildren: false,
    });
  }

  return out;
}
