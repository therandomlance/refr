"use client";

import { memo, useEffect, useRef, useState } from "react";
import { thumbUrl } from "refr/lib/thumbs";
import { splitHighlightSegments } from "refr/lib/settings-search";
import { TreeRow } from "./tree-row";

export type TreeNodeData = {
  name: string; // display label
  key: string; // full path (folder path or tag path)
  count?: number;
  thumbId?: string; // optional tiny preview thumbnail (used by Visual groups)
  /** Visual distinction for automatically assigned labels (prefixed with `*`). */
  autoLabel?: boolean;
  /** Optional tooltip describing the node or label origin. */
  tooltip?: string;
  children?: TreeNodeData[]; // undefined = not loaded yet
  hasChildren?: boolean;
};

/** Scope `selected` to nodes on the active path so unrelated branches keep
 *  `selected={null}` and skip re-rendering under `React.memo` on every click. */
function selectedForBranch(selected: string | null, key: string): string | null {
  if (selected === null) return null;
  if (selected === key) return selected;
  if (key === "/") return selected.startsWith("/") ? selected : null;
  return selected.startsWith(key + "/") ? selected : null;
}

/**
 * Lazy expandable tree (§10.2). Caller supplies loadChildren(key) → child nodes;
 * results are cached per node until `loadChildren` changes identity, which
 * reloads every already-loaded node (keep it memoized on its data).
 */
export function Tree({
  roots,
  loadChildren,
  selected,
  onSelect,
  onContext,
  highlight,
}: {
  roots: TreeNodeData[];
  loadChildren: (key: string) => Promise<TreeNodeData[]>;
  selected: string | null;
  onSelect: (key: string | null) => void;
  onContext?: (key: string, x: number, y: number) => void;
  /** Active sidebar filter query — highlights matching substrings in node labels. */
  highlight?: string;
}) {
  return (
    <div>
      {roots.map((n) => (
        <TreeNode
          key={n.key}
          node={n}
          depth={0}
          loadChildren={loadChildren}
          selected={selectedForBranch(selected, n.key)}
          onSelect={onSelect}
          onContext={onContext}
          highlight={highlight}
        />
      ))}
    </div>
  );
}

function renderHighlighted(text: string, query: string): React.ReactNode {
  const parts = splitHighlightSegments(text, query);
  if (parts.length === 1 && !parts[0]?.match) return text;
  return (
    <>
      {parts.map((part, i) =>
        part.match ? (
          <mark key={i} className="tree-highlight">
            {part.text}
          </mark>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  );
}

const TreeNode = memo(function TreeNode({
  node,
  depth,
  loadChildren,
  selected,
  onSelect,
  onContext,
  highlight,
}: {
  node: TreeNodeData;
  depth: number;
  loadChildren: (key: string) => Promise<TreeNodeData[]>;
  selected: string | null;
  onSelect: (key: string | null) => void;
  onContext?: (key: string, x: number, y: number) => void;
  highlight?: string;
}) {
  const [open, setOpen] = useState(false);
  const [collapsedControlled, setCollapsedControlled] = useState(false);
  const [loadedChildren, setLoadedChildren] = useState<TreeNodeData[] | null>(null);
  const controlledChildren = node.children;
  const hasControlledChildren = controlledChildren !== undefined && controlledChildren.length > 0;
  const children = hasControlledChildren ? controlledChildren : loadedChildren;
  const expandable = hasControlledChildren || node.hasChildren !== false;
  const isOpen = hasControlledChildren ? !collapsedControlled : open;
  const isSelected = selected === node.key;
  const loadingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset manual collapse overrides whenever the filter changes or turns off
  useEffect(() => {
    setCollapsedControlled(false);
  }, [hasControlledChildren, highlight]);

  // auto-expand the selected node and its ancestors so the full path is
  // visible on page load / URL navigation
  const shouldAutoExpand = selected !== null && expandable;
  useEffect(() => {
    if (!shouldAutoExpand) return;
    if (hasControlledChildren) {
      setCollapsedControlled(false);
      return;
    }
    if (loadedChildren === null && !loadingRef.current) {
      loadingRef.current = true;
      void loadChildren(node.key).then(
        (c) => {
          loadingRef.current = false;
          if (mountedRef.current) setLoadedChildren(c);
        },
        () => {
          loadingRef.current = false;
        },
      );
    }
    if (!open) setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldAutoExpand, hasControlledChildren]);

  // a new loader means the underlying data changed (e.g. a tag was created):
  // refresh already-loaded children so new nodes and counts show up. Unloaded
  // nodes stay lazy.
  const loadedWith = useRef(loadChildren);
  const hasLoaded = loadedChildren !== null;
  useEffect(() => {
    if (loadedWith.current === loadChildren) return;
    loadedWith.current = loadChildren;
    if (!hasLoaded) return;
    let cancelled = false;
    void loadChildren(node.key).then((c) => {
      if (!cancelled && mountedRef.current) setLoadedChildren(c);
    });
    return () => { cancelled = true; };
  }, [loadChildren, hasLoaded, node.key]);

  const toggle = () => {
    if (hasControlledChildren) {
      setCollapsedControlled((c) => !c);
      return;
    }
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (loadedChildren === null && !loadingRef.current) {
      loadingRef.current = true;
      void loadChildren(node.key).then(
        (c) => {
          loadingRef.current = false;
          if (mountedRef.current) setLoadedChildren(c);
        },
        () => {
          loadingRef.current = false;
        },
      );
    }
  };

  const renderedName = highlight ? renderHighlighted(node.name, highlight) : node.name;
  const label = node.autoLabel ? (
    <>
      <span className="mr-0.5 text-fg-subtle" aria-hidden="true">*</span>
      {renderedName}
    </>
  ) : highlight ? renderedName : undefined;

  return (
    <div>
      <TreeRow
        name={node.name}
        label={label}
        tooltip={node.tooltip ?? node.name}
        selected={isSelected}
        expandable={expandable}
        expanded={isOpen}
        onToggle={toggle}
        onSelect={() => onSelect(node.key)}
        leading={
          node.thumbId ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={thumbUrl(node.thumbId)} alt="" className="tree-thumb" loading="lazy" decoding="async" />
          ) : undefined
        }
        muted={node.autoLabel}
        count={node.count}
        closeMobileDrawer
        onContext={onContext ? (x, y) => onContext(node.key, x, y) : undefined}
      />
      {isOpen && children && children.length > 0 && (
        <div className="tkids">
          {children.map((c) => (
            <TreeNode
              key={c.key}
              node={c}
              depth={depth + 1}
              loadChildren={loadChildren}
              selected={selectedForBranch(selected, c.key)}
              onSelect={onSelect}
              onContext={onContext}
              highlight={highlight}
            />
          ))}
        </div>
      )}
    </div>
  );
});

/** Split a path into child segments directly under `prefix`. Used by Browse trees. */
export function childSegments(names: string[], prefix: string | null): TreeNodeData[] {
  const seen = new Map<string, TreeNodeData>();
  for (const name of names) {
    if (prefix !== null && name !== prefix && !name.startsWith(prefix + "/")) continue;
    if (name === prefix) continue;
    const rest = prefix === null ? name : name.slice(prefix.length + 1);
    const seg = rest.split("/")[0]!;
    const key = prefix === null ? seg : prefix + "/" + seg;
    if (!seen.has(key)) {
      seen.set(key, { name: seg, key, hasChildren: names.some((n) => n.startsWith(key + "/")) });
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}
