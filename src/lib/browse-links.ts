/** Pure helpers for building /browse/… URLs and resolving a file's folder. */

export function encodeBrowsePath(p: string): string {
  return p.split("/").map(encodeURIComponent).join("/");
}

export function tagBrowseUrl(tag: string): string {
  return `/browse/tags/${encodeBrowsePath(tag)}`;
}

export function folderBrowseUrl(dir: string): string {
  return `/browse/folders/${encodeBrowsePath(dir.replace(/^\//, ""))}`;
}

/** Parent directory of a POSIX file path, or null when no directory separator exists. */
export function parentDirOf(filePath: string): string | null {
  const idx = filePath.lastIndexOf("/");
  if (idx < 0) return null;
  return idx === 0 ? "/" : filePath.slice(0, idx);
}

/**
 * Pick the containing folder of the most recent file path (largest `mtime`,
 * breaking ties by largest `id` then lexicographic path).
 */
export function mostRecentFolder(
  paths: readonly { path: string; mtime: number; id?: number }[],
): string | null {
  let best: { dir: string; mtime: number; id: number; path: string } | null = null;
  for (const p of paths) {
    const dir = parentDirOf(p.path);
    if (!dir) continue;
    const id = p.id ?? 0;
    if (
      !best ||
      p.mtime > best.mtime ||
      (p.mtime === best.mtime && (id > best.id || (id === best.id && p.path > best.path)))
    ) {
      best = { dir, mtime: p.mtime, id, path: p.path };
    }
  }
  return best?.dir ?? null;
}
