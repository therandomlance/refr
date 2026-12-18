import "server-only";
import { z } from "zod";
import { readJson, writeJson } from "./jsonStore";
import {
  addFolder,
  deleteFolderIn,
  filterLeaves,
  findLeaf,
  leaves,
  moveNode,
  renameFolderIn,
  type TreeNode,
} from "refr/lib/folder-tree";

/**
 * Sidebar folder tree reconciled with a directory of per-item JSON files.
 * Files on disk are the source of truth for which leaves exist; the index JSON
 * stores folder membership and display order. Shared by boards and saved queues.
 */
export function createReconciledTreeStore<T extends string>({
  indexPath,
  leafTag,
  listDiskNames,
}: {
  indexPath: string;
  leafTag: T;
  listDiskNames: () => string[];
}) {
  type Leaf = { t: T; name: string };
  type Node = TreeNode<Leaf>;

  const leafSchema: z.ZodType<Leaf, z.ZodTypeDef, unknown> = z
    .object({ t: z.literal(leafTag), name: z.string().min(1) })
    .transform((o): Leaf => ({ t: leafTag, name: o.name }));
  const nodeSchema: z.ZodType<Node, z.ZodTypeDef, unknown> = z.lazy(() =>
    z.union([
      z.object({ t: z.literal("folder"), name: z.string().min(1), children: z.array(nodeSchema) }),
      leafSchema,
    ]),
  );
  const storeSchema = z.object({ items: z.array(nodeSchema) });

  const tree = (): Node[] => {
    const onDisk = listDiskNames();
    const exists = new Set(onDisk);
    const items = filterLeaves(readJson(indexPath, storeSchema)?.items ?? [], (l) => exists.has(l.name));
    const placed = new Set(leaves(items).map((l) => l.name));
    for (const name of onDisk) {
      if (!placed.has(name)) items.push({ t: leafTag, name });
    }
    return items;
  };

  const persist = (items: Node[]) => {
    writeJson(indexPath, { items });
  };

  return {
    tree,
    persist,
    reconcileAndPersist() {
      persist(tree());
    },
    renameLeaf(from: string, to: string, snapshot?: Node[]) {
      const items = snapshot ?? tree();
      const leaf = findLeaf(items, from);
      if (leaf && leaf.name !== to) {
        leaf.name = to;
        persist(items);
      }
    },
    createFolder(name: string, parent: string | null) {
      const items = tree();
      if (addFolder(items, name, parent)) persist(items);
    },
    renameFolder(folderPath: string, newName: string) {
      const items = tree();
      if (renameFolderIn(items, folderPath, newName)) persist(items);
    },
    deleteFolder(folderPath: string) {
      const items = tree();
      if (deleteFolderIn(items, folderPath)) persist(items);
    },
    move(key: string, parent: string | null, beforeKey: string | null) {
      persist(moveNode(tree(), key, parent, beforeKey));
    },
  };
}
