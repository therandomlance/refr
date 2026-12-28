import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { createTRPCRouter, protectedProcedure } from "refr/server/api/trpc";
import * as config from "refr/server/services/config";
import { tree as tagTreeService } from "refr/server/services/tags";
import { folderFileCount, folderHasIndexedSubdir, subfolderStats } from "refr/server/services/fileQuery";
import { searchFolders } from "refr/server/services/pathComplete";

/** `count` = indexed files anywhere under the folder (recursive). */
export type FolderNode = { name: string; path: string; hasChildren: boolean; count: number };

async function childrenOf(dir: string): Promise<FolderNode[]> {
  let entries;
  let stats: Map<string, { count: number; hasSubdir: boolean }>;
  try {
    [entries, stats] = await Promise.all([
      fsp.readdir(dir, { withFileTypes: true }),
      subfolderStats(dir),
    ]);
  } catch {
    return [];
  }
  const dirs = entries.filter((e) => e.isDirectory());
  const out: FolderNode[] = [];
  const needFsCheck: { name: string; full: string }[] = [];
  for (const e of dirs) {
    const full = path.join(dir, e.name);
    const stat = stats.get(e.name);
    if (stat && stat.count > 0) {
      // Indexed folder: SQLite already knows whether any descendant sits in a subfolder,
      // avoiding N per-subfolder disk/NAS readdir calls.
      out.push({ name: e.name, path: full, hasChildren: stat.hasSubdir, count: stat.count });
    } else {
      needFsCheck.push({ name: e.name, full });
    }
  }
  for (let i = 0; i < needFsCheck.length; i += 8) {
    out.push(
      ...await Promise.all(
        needFsCheck.slice(i, i + 8).map(async ({ name, full }) => ({
          name,
          path: full,
          hasChildren: await hasSubdirFs(full),
          count: 0,
        })),
      ),
    );
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** True if `dir` contains at least one immediate subdirectory; stops on the first match. */
async function hasSubdirFs(dir: string): Promise<boolean> {
  try {
    const handle = await fsp.opendir(dir);
    try {
      for await (const entry of handle) {
        if (entry.isDirectory()) return true;
      }
      return false;
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return false;
  }
}

export const browseRouter = createTRPCRouter({
  /** Top level = configured libraries (shown by alias when set). */
  folderTree: protectedProcedure.query(async (): Promise<FolderNode[]> => {
    const libs = config.get().libraries.map((lib) => ({
      lib,
      root: path.resolve(lib.path),
    }));
    const nodes = await Promise.all(
      libs.map(async ({ lib, root }): Promise<FolderNode | null> => {
        if (!fs.existsSync(root)) return null;
        const count = await folderFileCount(root);
        const hasChildren = count > 0 ? await folderHasIndexedSubdir(root) : await hasSubdirFs(root);
        return {
          name: lib.alias ?? (path.basename(root) || root),
          path: root,
          hasChildren,
          count,
        };
      }),
    );
    return nodes.filter((n): n is FolderNode => n !== null);
  }),

  children: protectedProcedure
    .input(z.object({ path: z.string() }))
    .query(({ input }) => {
      // only allow listing within configured libraries — otherwise this is an
      // arbitrary filesystem browser
      const target = path.resolve(input.path);
      const libs = config.libraryRoots();
      if (!libs.some((l) => target === l || target.startsWith(l + path.sep))) return [];
      return childrenOf(target);
    }),

  /** Search indexed folders (and library roots) for the Browse sidebar filter. */
  searchFolders: protectedProcedure
    .input(z.object({ term: z.string() }))
    .query(({ input }) => {
      const libs = config.get().libraries.map((lib) => ({
        root: path.resolve(lib.path),
        alias: lib.alias,
      }));
      return searchFolders(input.term, libs);
    }),

  /** Tag tree with counts incl. descendants; empty tags hidden client-side. */
  tagTree: protectedProcedure.query(() => tagTreeService()),
});
