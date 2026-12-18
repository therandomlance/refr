import "server-only";
import path from "node:path";
import fs from "node:fs";
import { z } from "zod";
import { paths } from "./dataDir";
import { listJson, readJson, safeName, writeJson } from "./jsonStore";
import { createReconciledTreeStore } from "./folderTreeStore";
import type { QueueTreeNode } from "refr/lib/queue-order";

const queueSchema = z.object({ fileIds: z.array(z.string()) });

const ACTIVE = path.join(paths.queues, "active.json");

function savedName(name: string): string {
  const stored = safeName(name);
  if (stored === "active") throw new Error("'active' is reserved");
  return stored;
}

function fileFor(name: string): string {
  return path.join(paths.queues, savedName(name) + ".json");
}

export function getQueue(): string[] {
  return readJson(ACTIVE, queueSchema)?.fileIds ?? [];
}

export function setQueue(fileIds: string[]) {
  writeJson(ACTIVE, { fileIds: [...new Set(fileIds)] });
}

export function clearQueue() {
  fs.rmSync(ACTIVE, { force: true });
}

export function saveQueue(name: string): string {
  const stored = savedName(name);
  const ids = getQueue();
  writeJson(path.join(paths.queues, stored + ".json"), { fileIds: ids });
  return stored;
}

export function listSaved(): string[] {
  return listJson(paths.queues).filter((n) => n !== "active");
}

export function listSavedMeta(): { name: string; count: number; mtime: number }[] {
  return listSaved()
    .map((name) => {
      const file = path.join(paths.queues, name + ".json");
      const data = readJson(file, queueSchema);
      return { name, count: data?.fileIds.length ?? 0, mtime: fs.statSync(file).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

export function loadQueue(name: string): string[] {
  const data = readJson(fileFor(name), queueSchema);
  if (!data) throw new Error(`queue '${name}' not found`);
  writeJson(ACTIVE, data);
  return data.fileIds;
}

export function renameSaved(from: string, to: string): string {
  const srcName = savedName(from);
  const dstName = savedName(to);
  const src = path.join(paths.queues, srcName + ".json");
  const dst = path.join(paths.queues, dstName + ".json");
  if (!fs.existsSync(src)) throw new Error(`queue '${from}' not found`);
  if (src !== dst && fs.existsSync(dst)) throw new Error(`a queue named '${dstName}' already exists`);
  const snapshot = tree();
  fs.renameSync(src, dst);
  treeStore.renameLeaf(srcName, dstName, snapshot);
  return dstName;
}

export function deleteSaved(name: string) {
  fs.rmSync(fileFor(name), { force: true });
  treeStore.reconcileAndPersist();
}

// ---------------------------------------------------------------- sidebar tree

const treeStore = createReconciledTreeStore({
  indexPath: paths.queuesIndex,
  leafTag: "queue",
  listDiskNames: () => listSavedMeta().map((q) => q.name),
});

export function tree(): QueueTreeNode[] {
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
