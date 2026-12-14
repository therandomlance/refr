"use client";

import { memo, useEffect, useRef, useState } from "react";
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
          selected={selectedForBranch(selected, n.key)}
          onSelect={onSelect}
          onContext={onContext}
        />
      ))}
    </div>
  );
}

const TreeNode = memo(function TreeNode({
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
  const isSelected = selected === node.key;
  const rowRef = useRef<HTMLDivElement>(null);
  const loadingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // scroll the selected row into view once it mounts or becomes selected
  useEffect(() => {
    if (isSelected && rowRef.current) {
      rowRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [isSelected]);

  // auto-expand the selected node and its ancestors so the full path is
  // visible on page load / URL navigation
  const shouldAutoExpand = selected !== null && expandable;
  useEffect(() => {
    if (!shouldAutoExpand) return;
    if (children === null && !loadingRef.current) {
      loadingRef.current = true;
      void loadChildren(node.key).then(
        (c) => {
          loadingRef.current = false;
          if (mountedRef.current) setChildren(c);
        },
        () => {
          loadingRef.current = false;
        },
      );
    }
    if (!open) setOpen(true);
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
      if (!cancelled && mountedRef.current) setChildren(c);
    });
    return () => { cancelled = true; };
  }, [loadChildren, hasLoaded, node.key]);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (children === null && !loadingRef.current) {
      loadingRef.current = true;
      void loadChildren(node.key).then(
        (c) => {
          loadingRef.current = false;
          if (mountedRef.current) setChildren(c);
        },
        () => {
          loadingRef.current = false;
        },
      );
    }
  };

  return (
    <div>
      <div
        ref={rowRef}
        className={`trow ${isSelected ? "sel" : ""}`}
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          onSelect(node.key);
        }}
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
            if (expandable) toggle();
          }}
        >
          {expandable ? <Icon name={open ? "down" : "right"} /> : null}
        </button>
        <button
          type="button"
          className="tree-select"
          title={node.tooltip ?? node.name}
          onClick={() => onSelect(node.key)}
          aria-current={isSelected ? "true" : undefined}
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
              selected={selectedForBranch(selected, c.key)}
              onSelect={onSelect}
              onContext={onContext}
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
