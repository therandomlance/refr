"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "./icon";
import { thumbUrl } from "refr/lib/thumbs";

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
}: {
  roots: TreeNodeData[];
  loadChildren: (key: string) => Promise<TreeNodeData[]>;
  selected: string | null;
  onSelect: (key: string | null) => void;
  onContext?: (key: string, x: number, y: number) => void;
}) {
  return (
    <div>
      {roots.map((n) => (
        <TreeNode
          key={n.key}
          node={n}
          depth={0}
          loadChildren={loadChildren}
          selected={selected}
          onSelect={onSelect}
          onContext={onContext}
        />
      ))}
    </div>
  );
}

function TreeNode({
  node,
  depth,
  loadChildren,
  selected,
  onSelect,
  onContext,
}: {
  node: TreeNodeData;
  depth: number;
  loadChildren: (key: string) => Promise<TreeNodeData[]>;
  selected: string | null;
  onSelect: (key: string | null) => void;
  onContext?: (key: string, x: number, y: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<TreeNodeData[] | null>(node.children ?? null);
  const expandable = node.hasChildren !== false;
  const rowRef = useRef<HTMLDivElement>(null);

  // scroll the selected row into view once it mounts (ancestors auto-expand and
  // load children async, so the selected node may appear well after page load)
  useEffect(() => {
    if (selected === node.key && rowRef.current) {
      rowRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [selected, node.key]);

  // auto-expand the selected node and its ancestors so the full path is
  // visible on page load / URL navigation
  const shouldAutoExpand =
    selected !== null &&
    expandable &&
    (selected === node.key || selected.startsWith(node.key + "/"));
  useEffect(() => {
    if (!shouldAutoExpand || open) return;
    let cancelled = false;
    if (children === null) {
      void loadChildren(node.key).then((c) => {
        if (!cancelled) setChildren(c);
      });
    }
    setOpen(true);
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldAutoExpand]);

  // a new loader means the underlying data changed (e.g. a tag was created):
  // refresh already-loaded children so new nodes and counts show up. Unloaded
  // nodes stay lazy.
  const loadedWith = useRef(loadChildren);
  const hasLoaded = children !== null;
  useEffect(() => {
    if (loadedWith.current === loadChildren) return;
    loadedWith.current = loadChildren;
    if (!hasLoaded) return;
    let cancelled = false;
    void loadChildren(node.key).then((c) => {
      if (!cancelled) setChildren(c);
    });
    return () => { cancelled = true; };
  }, [loadChildren, hasLoaded, node.key]);

  const toggle = async () => {
    if (!open && children === null) {
      setChildren(await loadChildren(node.key));
    }
    setOpen(!open);
  };

  return (
    <div>
      <div
        ref={rowRef}
        className={`trow ${selected === node.key ? "sel" : ""}`}
        onContextMenu={(e) => {
          if (!onContext) return;
          e.preventDefault();
          onContext(node.key, e.clientX, e.clientY);
        }}
      >
        <button
          type="button"
          className="caret"
          aria-label={`${open ? "Collapse" : "Expand"} ${node.name}`}
          aria-expanded={expandable ? open : undefined}
          disabled={!expandable}
          onClick={(e) => {
            e.stopPropagation();
            if (expandable) void toggle();
          }}
        >
          {expandable ? <Icon name={open ? "down" : "right"} /> : null}
        </button>
        <button
          type="button"
          className="tree-select"
          title={node.tooltip ?? node.name}
          onClick={() => onSelect(node.key)}
          aria-current={selected === node.key ? "true" : undefined}
        >
          {node.thumbId && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={thumbUrl(node.thumbId)} alt="" className="tree-thumb" loading="lazy" decoding="async" />
          )}
          <span className={`min-w-0 truncate ${node.autoLabel ? "text-fg-muted" : ""}`}>
            {node.autoLabel && <span className="mr-0.5 text-fg-subtle" aria-hidden="true">*</span>}
            {node.name}
          </span>
        </button>
        {node.count !== undefined && <span className="count">{node.count}</span>}
        {onContext && <button type="button" className="tree-actions" aria-label={`Actions for ${node.name}`} onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          onContext(node.key, r.left, r.bottom);
        }}><Icon name="more" /></button>}
      </div>
      {open && children && children.length > 0 && (
        <div className="tkids">
          {children.map((c) => (
            <TreeNode
              key={c.key}
              node={c}
              depth={depth + 1}
              loadChildren={loadChildren}
              selected={selected}
              onSelect={onSelect}
              onContext={onContext}
            />
          ))}
        </div>
      )}
    </div>
  );
}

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
