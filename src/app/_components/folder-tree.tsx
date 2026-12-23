"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "./icon";
import { ContextMenu, type MenuItem } from "./context-menu";
import { ConfirmDialog, Dialog, PromptDialog } from "./dialog";
import { TreeRow, type DropState } from "./tree-row";
import { usePersistentStringSet } from "refr/lib/persistent-state";
import {
  ancestorPaths,
  folderPathOfLeaf,
  isFolder,
  isValidMoveTarget,
  nodeKeyAt,
  type TreeFolder,
  type TreeLeaf,
  type TreeNode,
} from "refr/lib/folder-tree";

export type FolderTreeOps = {
  move: (v: { key: string; parent: string | null; beforeKey: string | null }) => void;
  createFolder: (v: { name: string; parent: string | null }) => void;
  renameFolder: (v: { path: string; newName: string }) => void;
  deleteFolder: (v: { path: string }) => void;
};

export type ExternalFolderDrop = {
  canDrop: (e: React.DragEvent) => boolean;
  onDrop: (e: React.DragEvent, targetFolder: string | null) => void;
};

type Prompt = { kind: "newFolder"; parent: string | null } | { kind: "renameFolder"; path: string; name: string };
type MoveTarget = { key: string; label: string; currentParent: string | null };

function collectFolderPaths<L extends TreeLeaf>(items: TreeNode<L>[], parent: string | null = null): string[] {
  const out: string[] = [];
  for (const n of items) {
    if (isFolder(n)) {
      const path = parent ? `${parent}/${n.name}` : n.name;
      out.push(path, ...collectFolderPaths(n.children, path));
    }
  }
  return out;
}

/**
 * Shared editable nested folder tree for saved items (Search, Boards, Queue)
 * and folder-filter views (Palettes). Reuses `TreeRow` so visuals, chevrons,
 * counts, actions, and drag/drop feel identical to Browse's `Tree`.
 */
export function FolderTree<L extends TreeLeaf>({
  nodes,
  ops,
  storageKey,
  onOpen,
  leafMenu,
  isSelected,
  selectedLeafName,
  leafCount,
  onSelectFolder,
  selectedFolder,
  folderCount,
  folderOnly = false,
  deleteFolderBody,
  newFolderOpen = false,
  onNewFolderClose,
  externalDrop,
  header,
  empty,
}: {
  nodes: TreeNode<L>[];
  ops: FolderTreeOps;
  /** localStorage namespace for remembering collapsed folders (e.g. "boards"). */
  storageKey?: string;
  onOpen?: (leaf: L) => void;
  leafMenu?: (leaf: L) => MenuItem[];
  isSelected?: (leaf: L) => boolean;
  /** Optional selected leaf name; expands its ancestor folders when it changes. */
  selectedLeafName?: string | null;
  leafCount?: (leaf: L) => number | undefined;
  /** When provided, clicking a folder selects it while the caret toggles expand/collapse. */
  onSelectFolder?: (path: string) => void;
  selectedFolder?: string | null;
  /** Custom count badge on folder rows; defaults to `folder.children.length`. */
  folderCount?: (folder: TreeFolder<L>, path: string) => number | undefined;
  /** Folder-filter mode: hides carets & "Drop here" rows on folders with no subfolders. */
  folderOnly?: boolean;
  deleteFolderBody?: (path: string) => React.ReactNode;
  /** Controlled trigger from a sidebar header button to create a root folder. */
  newFolderOpen?: boolean;
  onNewFolderClose?: () => void;
  /** Accept external draggable items (e.g. palette cards) onto folders or root empty space. */
  externalDrop?: ExternalFolderDrop;
  /** Optional pinned rows rendered above the folder tree inside the same scroll body. */
  header?: React.ReactNode;
  /** Shown when the tree has no nodes at all. */
  empty?: React.ReactNode;
}) {
  const [closed, setClosed] = usePersistentStringSet(storageKey ? `refr:tree:${storageKey}:closed` : null);
  const toggleFolder = (path: string) =>
    setClosed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  // Reveal ancestors when the active folder or leaf selection changes (without
  // preventing the user from manually collapsing a folder afterwards).
  const prevTargetRef = useRef<string | null>(null);
  const activeFolderPath = selectedFolder ?? (selectedLeafName ? folderPathOfLeaf(nodes, selectedLeafName) : null);
  useEffect(() => {
    if (!activeFolderPath || activeFolderPath === prevTargetRef.current) return;
    prevTargetRef.current = activeFolderPath;
    const toOpen = selectedFolder ? ancestorPaths(activeFolderPath) : [...ancestorPaths(activeFolderPath), activeFolderPath];
    if (toOpen.length === 0) return;
    setClosed((prev) => {
      if (toOpen.every((p) => !prev.has(p))) return prev as Set<string>;
      const next = new Set(prev);
      for (const p of toOpen) next.delete(p);
      return next;
    });
  }, [activeFolderPath, selectedFolder, setClosed]);

  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [moveTarget, setMoveTarget] = useState<MoveTarget | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const allFolderPaths = collectFolderPaths(nodes);

  // -------- drag state (internal reorder/reparent + optional external card drop)
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ parent: string | null; beforeKey: string | null } | null>(null);
  const [extDropFolder, setExtDropFolder] = useState<string | null>(null);

  const resetDrag = () => {
    setDragging(null);
    setDropAt(null);
    setExtDropFolder(null);
  };
  const dropInternal = () => {
    if (dragging && dropAt && isValidMoveTarget(dragging, dropAt.parent)) {
      ops.move({ key: dragging, parent: dropAt.parent, beforeKey: dropAt.beforeKey });
    }
    resetDrag();
  };
  const dragStart = (key: string) => (e: React.DragEvent) => {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", key);
    setDragging(key);
  };

  // top/bottom half of a leaf row → insert before/after it within its parent
  const leafDragOver = (parent: string | null, key: string, nextKey: string | null) => (e: React.DragEvent) => {
    if (!dragging || dragging === key || !isValidMoveTarget(dragging, parent)) return;
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    const before = e.clientY < r.top + r.height / 2;
    setDropAt({ parent, beforeKey: before ? key : nextKey });
  };

  const rowDropState = (parent: string | null, key: string, nextKey: string | null, folderPath?: string): DropState => {
    if (folderPath !== undefined && extDropFolder === folderPath) return "inside";
    if (!dragging || !dropAt) return null;
    if (folderPath !== undefined && dropAt.parent === folderPath && dropAt.beforeKey === null) return "inside";
    if (dropAt.parent !== parent) return null;
    if (dropAt.beforeKey === key) return "before";
    if (dropAt.beforeKey === null && nextKey === null) return "after";
    return null;
  };

  const canMoveTo = (key: string, currentParent: string | null): (string | null)[] => {
    const targets: (string | null)[] = [];
    if (currentParent !== null && isValidMoveTarget(key, null)) targets.push(null);
    for (const p of allFolderPaths) {
      if (p !== currentParent && isValidMoveTarget(key, p)) targets.push(p);
    }
    return targets;
  };

  const folderMenu = (path: string, key: string, parent: string | null): MenuItem[] => {
    const moveTargets = canMoveTo(key, parent);
    return [
      { label: "New folder…", onClick: () => setPrompt({ kind: "newFolder", parent: path }) },
      { label: "Rename…", onClick: () => setPrompt({ kind: "renameFolder", path, name: path.split("/").pop()! }) },
      ...(moveTargets.length > 0
        ? [{ label: "Move to folder…", onClick: () => setMoveTarget({ key, label: path.split("/").pop()!, currentParent: parent }) }]
        : []),
      { label: "Delete…", onClick: () => setConfirmDelete(path), danger: true },
    ];
  };

  const renderNodes = (items: TreeNode<L>[], parent: string | null): React.ReactNode[] =>
    items.map((n, i) => {
      const key = nodeKeyAt(n, parent);
      const next = items[i + 1] ? nodeKeyAt(items[i + 1]!, parent) : null;
      if (!isFolder(n)) {
        const selected = isSelected?.(n) ?? false;
        const count = leafCount?.(n);
        const rawMenu = leafMenu?.(n);
        const moveTargets = canMoveTo(key, parent);
        const menuItems = rawMenu
          ? moveTargets.length > 0
            ? [
                ...rawMenu,
                ...(rawMenu.length > 0 ? (["sep"] as const) : []),
                { label: "Move to folder…", onClick: () => setMoveTarget({ key, label: n.name, currentParent: parent }) },
              ]
            : rawMenu
          : moveTargets.length > 0
            ? [{ label: "Move to folder…", onClick: () => setMoveTarget({ key, label: n.name, currentParent: parent }) }]
            : undefined;
        return (
          <TreeRow
            key={key}
            name={n.name}
            selected={selected}
            expandable={false}
            onSelect={() => onOpen?.(n)}
            count={count}
            closeMobileDrawer
            onContext={menuItems ? (x, y) => setMenu({ x, y, items: menuItems }) : undefined}
            draggable
            dragging={dragging === key}
            dropState={rowDropState(parent, key, next)}
            onDragStart={dragStart(key)}
            onDragEnd={resetDrag}
            onDragOver={leafDragOver(parent, key, next)}
            onDrop={(e) => {
              e.stopPropagation();
              dropInternal();
            }}
          />
        );
      }

      const path = parent ? `${parent}/${n.name}` : n.name;
      const hasChildren = n.children.length > 0;
      const expandable = folderOnly ? hasChildren : true;
      const open = expandable && !closed.has(path);
      const count = folderCount ? folderCount(n, path) : n.children.length;
      const isFolderSelected = selectedFolder === path;

      return (
        <div key={key}>
          <TreeRow
            name={n.name}
            tooltip={path}
            selected={isFolderSelected}
            expandable={expandable}
            expanded={open}
            onToggle={() => toggleFolder(path)}
            onSelect={() => (onSelectFolder ? onSelectFolder(path) : toggleFolder(path))}
            closeMobileDrawer={!!onSelectFolder}
            leading={<span className="tree-icon"><Icon name="folder" size={14} /></span>}
            count={count}
            onContext={(x, y) => setMenu({ x, y, items: folderMenu(path, key, parent) })}
            draggable
            dragging={dragging === key}
            dropState={rowDropState(parent, key, next, path)}
            onDragStart={dragStart(key)}
            onDragEnd={resetDrag}
            onDragOver={(e) => {
              if (!dragging && externalDrop?.canDrop(e)) {
                e.preventDefault();
                setExtDropFolder(path);
                return;
              }
              if (!dragging || dragging === key) return;
              const r = e.currentTarget.getBoundingClientRect();
              const rel = (e.clientY - r.top) / r.height;
              if (rel > 0.3 && rel < 0.7) {
                if (!isValidMoveTarget(dragging, path)) return;
                e.preventDefault();
                setDropAt({ parent: path, beforeKey: null });
              } else {
                if (!isValidMoveTarget(dragging, parent)) return;
                e.preventDefault();
                setDropAt({ parent, beforeKey: rel <= 0.3 ? key : next });
              }
            }}
            onDragLeave={() => {
              setExtDropFolder((cur) => (cur === path ? null : cur));
            }}
            onDrop={(e) => {
              e.stopPropagation();
              if (!dragging && externalDrop?.canDrop(e)) {
                e.preventDefault();
                setExtDropFolder(null);
                externalDrop.onDrop(e, path);
                return;
              }
              dropInternal();
            }}
          />
          {open && (
            <div className="tkids">
              {hasChildren ? (
                renderNodes(n.children, path)
              ) : (
                <div
                  className={`tree-empty-drop${dragging && dropAt?.parent === path && dropAt.beforeKey === null ? " drop-inside" : ""}`}
                  onDragOver={(e) => {
                    if (!dragging || !isValidMoveTarget(dragging, path)) return;
                    e.preventDefault();
                    setDropAt({ parent: path, beforeKey: null });
                  }}
                  onDrop={(e) => {
                    e.stopPropagation();
                    dropInternal();
                  }}
                >
                  Drop here
                </div>
              )}
            </div>
          )}
        </div>
      );
    });

  const activeNewFolderParent = prompt?.kind === "newFolder" ? prompt.parent : newFolderOpen ? null : undefined;
  const closeNewFolder = () => {
    setPrompt(null);
    onNewFolderClose?.();
  };

  return (
    <div
      className="flex-1 px-2 pb-4"
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY, items: [{ label: "New folder…", onClick: () => setPrompt({ kind: "newFolder", parent: null }) }] });
      }}
      onDragOver={(e) => {
        if (e.target !== e.currentTarget) return;
        if (!dragging && externalDrop?.canDrop(e)) {
          e.preventDefault();
          setExtDropFolder(null);
          return;
        }
        if (dragging) {
          e.preventDefault();
          setDropAt({ parent: null, beforeKey: null });
        }
      }}
      onDrop={(e) => {
        if (!dragging && externalDrop?.canDrop(e)) {
          e.preventDefault();
          setExtDropFolder(null);
          externalDrop.onDrop(e, null);
          return;
        }
        dropInternal();
      }}
      onDragLeave={(e) => {
        if (e.target === e.currentTarget) {
          setDropAt(null);
          setExtDropFolder(null);
        }
      }}
    >
      {header}
      {renderNodes(nodes, null)}
      {nodes.length === 0 && empty}

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}

      {activeNewFolderParent !== undefined && (
        <PromptDialog
          title="New folder"
          label="Folder name"
          onSubmit={(name) => ops.createFolder({ name, parent: activeNewFolderParent })}
          onClose={closeNewFolder}
        />
      )}
      {prompt?.kind === "renameFolder" && (
        <PromptDialog
          title="Rename folder"
          label="New name"
          initial={prompt.name}
          onSubmit={(newName) => ops.renameFolder({ path: prompt.path, newName })}
          onClose={() => setPrompt(null)}
        />
      )}
      {moveTarget && (
        <Dialog title={`Move “${moveTarget.label}” to`} onClose={() => setMoveTarget(null)}>
          <div className="scroll-thin flex max-h-72 flex-col gap-1.5 overflow-y-auto">
            {canMoveTo(moveTarget.key, moveTarget.currentParent).map((dest) => (
              <button
                key={dest ?? "__root__"}
                type="button"
                className="btn justify-start text-left"
                onClick={() => {
                  ops.move({ key: moveTarget.key, parent: dest, beforeKey: null });
                  setMoveTarget(null);
                }}
              >
                {dest ?? "(top level)"}
              </button>
            ))}
          </div>
          <div className="mt-3 flex justify-end">
            <button type="button" className="btn" onClick={() => setMoveTarget(null)}>Cancel</button>
          </div>
        </Dialog>
      )}
      {confirmDelete !== null && (
        <ConfirmDialog
          title="Delete folder"
          body={
            deleteFolderBody
              ? deleteFolderBody(confirmDelete)
              : <>Delete <b>{confirmDelete}</b>? Contents move up to the parent folder.</>
          }
          confirmLabel="Delete"
          danger
          onConfirm={() => ops.deleteFolder({ path: confirmDelete })}
          onClose={() => setConfirmDelete(null)}
        />
      )}
    </div>
  );
}
