import "server-only";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { paths } from "./dataDir";
import { listJson, readJson, safeName, writeJson } from "./jsonStore";
import { createReconciledTreeStore } from "./folderTreeStore";
import { db } from "refr/server/db";
import { BOARD_GAP, BOARD_ITEM_WIDTH, boardSchema, paletteItemSchema, type Board, type BoardTreeNode, type ImageItem, type PaletteItem } from "refr/lib/boards";

/**
 * Moodboards: one plaintext JSON file per board in data/boards/. Sidebar
 * folders and order live separately in data/boards.json; the board files are
 * the source of truth for which boards exist (see `tree()`).
 */

const fileFor = (name: string) => path.join(paths.boards, safeName(name) + ".json");

export function list(): { name: string; count: number; hidden: number; mtime: number }[] {
  return listJson(paths.boards)
    .map((name) => {
      const file = path.join(paths.boards, name + ".json");
      const board = readJson(file, boardSchema);
      const count = board?.items.filter((i) => i.kind === "image").length ?? 0;
      return { name, count, hidden: board?.hidden.length ?? 0, mtime: fs.statSync(file).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

export function get(name: string): Board {
  const board = readJson(fileFor(name), boardSchema);
  if (!board) throw new Error(`board '${name}' not found`);
  return board;
}

/** Whole-document setter (the canvas autosaves its full state). */
export function save(name: string, board: Board) {
  if (!fs.existsSync(fileFor(name))) throw new Error(`board '${name}' not found`);
  writeJson(fileFor(name), boardSchema.parse(board));
}

/** Returns the stored (filename-safe) name. */
export function create(name: string): string {
  const file = fileFor(name);
  if (fs.existsSync(file)) throw new Error(`a board named '${safeName(name)}' already exists`);
  writeJson(file, boardSchema.parse({}));
  return safeName(name);
}

export function rename(from: string, to: string): string {
  const src = fileFor(from);
  const dst = fileFor(to);
  if (!fs.existsSync(src)) throw new Error(`board '${from}' not found`);
  if (src !== dst && fs.existsSync(dst)) throw new Error(`a board named '${safeName(to)}' already exists`);
  // read the tree while the old file still exists, so the entry keeps its place
  const snapshot = tree();
  fs.renameSync(src, dst);
  const stored = safeName(to);
  treeStore.renameLeaf(safeName(from), stored, snapshot);
  return stored;
}

/** Clear the board's hidden-suggestions list. */
export function resetHidden(name: string) {
  writeJson(fileFor(name), { ...get(name), hidden: [] });
}

export function remove(name: string) {
  fs.rmSync(fileFor(name), { force: true });
  treeStore.reconcileAndPersist();
}

// ---------------------------------------------------------------- sidebar tree

const treeStore = createReconciledTreeStore({
  indexPath: paths.boardsIndex,
  leafTag: "board",
  listDiskNames: () => list().map((b) => b.name),
});

/**
 * The stored tree reconciled with the board files: entries whose file is gone
 * are dropped, and boards missing from the tree (new, or pre-folder installs)
 * are appended to the root, most recently changed first.
 */
export function tree(): BoardTreeNode[] {
  return treeStore.tree();
}

export function createFolder(name: string, parent: string | null) {
  treeStore.createFolder(name, parent);
}

export function renameFolder(folderPath: string, newName: string) {
  treeStore.renameFolder(folderPath, newName);
}

export function deleteFolder(folderPath: string) {
  treeStore.deleteFolder(folderPath);
}

export function move(key: string, parent: string | null, beforeKey: string | null) {
  treeStore.move(key, parent, beforeKey);
}

/**
 * Append files as a row to the right of the existing content, top-aligned with
 * it. Files already on the board are skipped. Returns how many were added.
 * ponytail: read-modify-write without locking — a canvas autosave racing this
 * (same board open in another tab) can drop one side's change.
 */
export async function addFiles(name: string, fileIds: string[]): Promise<{ added: number; skipped: number }> {
  const board = get(name);
  const onBoard = new Set(board.items.flatMap((i) => (i.kind === "image" ? [i.fileId] : [])));
  const fresh = [...new Set(fileIds)].filter((id) => !onBoard.has(id));
  const known = new Set(
    (await db.file.findMany({ where: { hash: { in: fresh } }, select: { hash: true } })).map((f) => f.hash),
  );
  const toAdd = fresh.filter((id) => known.has(id));
  let x = board.items.length ? Math.max(...board.items.map((i) => i.x + i.w)) + BOARD_GAP : 0;
  const y = board.items.length ? Math.min(...board.items.map((i) => i.y)) : 0;
  const items: ImageItem[] = toAdd.map((fileId) => {
    const item: ImageItem = { kind: "image", id: crypto.randomUUID(), fileId, x, y, w: BOARD_ITEM_WIDTH, rot: 0, flipX: false };
    x += BOARD_ITEM_WIDTH + BOARD_GAP;
    return item;
  });
  writeJson(fileFor(name), { ...board, items: [...board.items, ...items] });
  return { added: items.length, skipped: fileIds.length - items.length };
}

/**
 * Append a color palette swatch strip to the right of existing board content,
 * matching the default dimensions used by the board canvas's "Pin palette…" action.
 */
export function addPalette(
  name: string,
  palette: { name: string; colors: string[] },
): PaletteItem {
  const board = get(name);
  const x = board.items.length ? Math.max(...board.items.map((i) => i.x + i.w)) + BOARD_GAP : 0;
  const y = board.items.length ? Math.min(...board.items.map((i) => i.y)) : 0;
  const w = Math.max(320, palette.colors.length * 88);
  const h = 112;
  const item = paletteItemSchema.parse({
    kind: "palette",
    id: crypto.randomUUID(),
    x,
    y,
    w,
    h,
    name: palette.name,
    colors: palette.colors,
    layout: "horizontal",
    showHex: true,
  });
  writeJson(fileFor(name), { ...board, items: [...board.items, item] });
  return item;
}
