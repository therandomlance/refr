import "server-only";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { db } from "refr/server/db";
import { matchTier } from "refr/lib/match";
import { normalizeSearchTerms } from "refr/lib/settings-search";

export type PathLib = { root: string; alias?: string };
export type PathRow = { name: string; count?: number };

const LIMIT = 20;

/** Directory names in `dir` whose name starts with `partial`. */
async function dirSuggestions(dir: string, partial: string): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && e.name.toLowerCase().startsWith(partial.toLowerCase()))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

/** Split a full path into its existing parent dir + trailing partial segment. */
async function resolveDir(full: string): Promise<{ dir: string; partial: string }> {
  try {
    const st = await fsp.stat(full);
    if (st.isDirectory()) return { dir: full, partial: "" };
  } catch {
    // doesn't exist yet — treat the last segment as a partial name
  }
  const i = full.lastIndexOf("/");
  return { dir: i <= 0 ? "/" : full.slice(0, i), partial: full.slice(i + 1) };
}

/** `path:` value for a folder: alias form for aliased libraries, else absolute. */
function displayFor(lib: PathLib, dir: string): string {
  if (!lib.alias) return dir;
  const r = path.relative(lib.root, dir);
  return r ? `${lib.alias}/${r}` : lib.alias;
}

/** True iff `target` is `root` itself or strictly underneath it. */
function isUnderRoot(target: string, root: string): boolean {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r === path.sep ? path.sep : r + path.sep);
}

// ---------------------------------------------------------------- folder index

type Folder = {
  name: string;
  key: string;
  dir: string;
  label: string;
  parentDir: string | null;
  hasChildren: boolean;
  count: number;
};
type Index = {
  sig: string;
  at: number;
  folders: Folder[];
  byName: Map<string, Folder>;
  byDir: Map<string, Folder>;
};

const TTL_MS = 60_000;
type PathIndexState = {
  index: Index | null;
  building: { sig: string; promise: Promise<Index> } | null;
};
const globalForPathIndex = globalThis as typeof globalThis & { refrPathIndex?: PathIndexState };
const pathIndexState = (globalForPathIndex.refrPathIndex ??= { index: null, building: null });

/** Every folder (and its ancestors up to the library root) that holds indexed
 *  files, with recursive path counts. Built from FilePath, so it lists what a
 *  `path:` chip can actually find, without walking the disk.
 *  ponytail: rebuilt at most once a minute (stale results are served while it
 *  rebuilds) rather than invalidated by the scanner; counts are FilePath rows,
 *  so a file stored twice under one folder counts twice. */
async function buildIndex(libs: PathLib[], sig: string): Promise<Index> {
  // rtrim(path, <every non-slash char of path>) strips the file name → "<dir>/"
  const rows = await db.$queryRawUnsafe<{ dir: string; c: bigint | number }[]>(
    `SELECT rtrim(path, replace(path, '/', '')) AS dir, COUNT(*) AS c FROM FilePath GROUP BY dir`,
  );
  const counts = new Map<string, { lib: PathLib; libRoot: string; count: number; hasChildren: boolean }>();
  for (const r of rows) {
    const dir = r.dir.length > 1 ? r.dir.replace(/\/+$/, "") : r.dir;
    const lib = libs.find((l) => isUnderRoot(dir, l.root));
    if (!lib) continue;
    const libRoot = path.resolve(lib.root);
    // credit the folder and each ancestor up to (and including) the root
    for (let d = dir, child = false; ; d = path.dirname(d), child = true) {
      const prev = counts.get(d);
      counts.set(d, {
        lib,
        libRoot,
        count: (prev?.count ?? 0) + Number(r.c),
        hasChildren: (prev?.hasChildren ?? false) || child,
      });
      if (d === libRoot || d.length <= libRoot.length) break;
    }
  }
  const folders: Folder[] = [...counts].map(([dir, { lib, libRoot, count, hasChildren }]) => {
    const rel = path.relative(libRoot, dir);
    const head = lib.alias ?? (path.basename(libRoot) || libRoot);
    const label = dir === libRoot ? head : path.basename(dir);
    const parentDir = dir === libRoot ? null : path.dirname(dir);
    return {
      name: displayFor(lib, dir),
      key: rel ? `${head}/${rel}` : head,
      dir,
      label,
      parentDir,
      hasChildren,
      count,
    };
  });
  return {
    sig,
    at: Date.now(),
    folders,
    byName: new Map(folders.map((f) => [f.name, f])),
    byDir: new Map(folders.map((f) => [f.dir, f])),
  };
}

async function folderIndex(libs: PathLib[]): Promise<Index> {
  const sig = JSON.stringify(libs);
  if (pathIndexState.index?.sig === sig && Date.now() - pathIndexState.index.at < TTL_MS) return pathIndexState.index;
  if (pathIndexState.building?.sig !== sig) {
    const p = buildIndex(libs, sig).then((i) => {
      if (pathIndexState.building?.promise === p) pathIndexState.index = i;
      return i;
    });
    const entry = { sig, promise: p };
    pathIndexState.building = entry;
    void p.catch(() => undefined).finally(() => {
      if (pathIndexState.building === entry) pathIndexState.building = null;
    });
  }
  // same libraries, just stale → answer from the old index while rebuilding
  if (pathIndexState.index?.sig === sig) return pathIndexState.index;
  return pathIndexState.building.promise;
}

/** Pre-warm the folder autocomplete index at server boot. */
export async function warmPathIndex(libs: PathLib[]): Promise<void> {
  if (libs.length === 0) return;
  await folderIndex(libs);
}

/** Test hook: drop the cached folder index. */
export function resetFolderIndex() {
  pathIndexState.index = null;
  pathIndexState.building = null;
}

/** Folders whose `alias/rel` (or `libname/rel`) contains `term` — ranked like
 *  tags: prefix/segment matches first, then by file count. */
function fuzzy(idx: Index, term: string): Folder[] {
  return idx.folders
    .map((f) => ({ f, r: matchTier(f.key, term) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || b.f.count - a.f.count || a.f.name.length - b.f.name.length)
    .map((x) => x.f);
}

// ---------------------------------------------------------------- completion

/** Exact navigation rows: alias/absolute prefix → that folder, then its
 *  subfolders from disk (so unscanned folders still complete). */
async function navigate(typed: string, libs: PathLib[]): Promise<string[]> {
  const slash = typed.indexOf("/");
  const head = slash === -1 ? typed : typed.slice(0, slash);
  const aliasLib = libs.find((l) => l.alias?.toLowerCase() === head.toLowerCase());

  if (aliasLib) {
    const rest = slash === -1 ? "" : typed.slice(slash + 1);
    const full = rest ? path.resolve(aliasLib.root, rest) : path.resolve(aliasLib.root);
    if (!isUnderRoot(full, aliasLib.root)) return [];
    const { dir, partial } = await resolveDir(full);
    if (!isUnderRoot(dir, aliasLib.root)) return [];
    // an existing folder lists itself first, so Enter on a complete path
    // commits that folder instead of its first subfolder
    const self = partial === "" ? [displayFor(aliasLib, path.resolve(dir))] : [];
    const kids = (await dirSuggestions(dir, partial)).map((n) => displayFor(aliasLib, path.join(dir, n)));
    return [...self, ...kids];
  }

  if (typed.startsWith("/")) {
    const t = path.normalize(typed);
    const trimmed = t.length > 1 ? t.replace(/\/+$/, "") : t;
    const lib = libs.find((l) => isUnderRoot(trimmed, l.root));
    if (lib) {
      const { dir, partial } = await resolveDir(t);
      if (!isUnderRoot(dir, lib.root)) return [];
      const self = partial === "" ? [path.resolve(dir)] : [];
      return [...self, ...(await dirSuggestions(dir, partial)).map((n) => path.join(dir, n))];
    }
    return libs.map((l) => l.root).filter((r) => r.startsWith(t));
  }

  // partial alias (no slash) — listed even when the library has no files yet
  return libs
    .filter((l) => l.alias?.toLowerCase().startsWith(typed.toLowerCase()))
    .map((l) => l.alias!);
}

/** `path:` autocomplete: aliases/roots, exact folder navigation, then fuzzy
 *  substring matches over every indexed folder. Alias-form rows stay in alias
 *  form so the chip keeps working if the library moves. */
export async function pathComplete(typed: string, libs: PathLib[]): Promise<PathRow[]> {
  const idx = await folderIndex(libs);
  const withCount = (name: string): PathRow => {
    const count = idx.byName.get(name)?.count;
    return count === undefined ? { name } : { name, count };
  };
  if (!typed) return libs.map((l) => withCount(l.alias ?? l.root)).slice(0, LIMIT);

  const names = new Set(await navigate(typed, libs));
  if (!typed.startsWith("/")) {
    for (const f of fuzzy(idx, typed)) {
      if (names.size >= LIMIT) break;
      names.add(f.name);
    }
  }
  return [...names].slice(0, LIMIT).map(withCount);
}

export type FolderSearchNode = {
  path: string;
  name: string;
  parentPath: string | null;
  count: number;
  hasChildren: boolean;
};

export type FolderSearchResult = {
  nodes: FolderSearchNode[];
  truncated: boolean;
};

/** Search indexed folders (plus configured library roots) for the Browse sidebar
 *  filter. Returns matched folders along with their ancestor chain up to each
 *  library root so the client can render a filtered folder tree without walking disk. */
export async function searchFolders(
  term: string,
  libs: PathLib[],
  limit = 150,
): Promise<FolderSearchResult> {
  const terms = normalizeSearchTerms(term);
  if (terms.length === 0) return { nodes: [], truncated: false };

  const idx = await folderIndex(libs);
  const byDir = new Map(idx.byDir);
  const candidates: Folder[] = [...idx.folders];

  // Include configured library roots that exist on disk even if they have 0 indexed files.
  for (const lib of libs) {
    const libRoot = path.resolve(lib.root);
    if (byDir.has(libRoot) || !fs.existsSync(libRoot)) continue;
    const head = lib.alias ?? (path.basename(libRoot) || libRoot);
    const rootFolder: Folder = {
      name: displayFor(lib, libRoot),
      key: head,
      dir: libRoot,
      label: head,
      parentDir: null,
      hasChildren: false,
      count: 0,
    };
    byDir.set(libRoot, rootFolder);
    candidates.push(rootFolder);
  }

  const matchesAll = (f: Folder) => {
    const keyLow = f.key.toLowerCase();
    const dirLow = f.dir.toLowerCase();
    return terms.every((t) => keyLow.includes(t) || dirLow.includes(t));
  };
  const ownMatchesAny = (f: Folder) => {
    const low = f.label.toLowerCase();
    return terms.some((t) => low.includes(t));
  };

  const joined = terms.join(" ");
  const ranked: { f: Folder; tier: number }[] = [];
  for (const f of candidates) {
    if (!matchesAll(f)) continue;
    const parent = f.parentDir ? byDir.get(f.parentDir) : undefined;
    // Skip descendants that only match via an already-matching ancestor unless
    // their own segment also contains a query term.
    if (parent && matchesAll(parent) && !ownMatchesAny(f)) continue;
    const labelTier = matchTier(f.label, joined);
    const keyTier = matchTier(f.key, joined);
    const tier = labelTier >= 0 ? labelTier : keyTier >= 0 ? keyTier : 2;
    ranked.push({ f, tier });
  }

  ranked.sort((a, b) => a.tier - b.tier || b.f.count - a.f.count || a.f.key.length - b.f.key.length);
  const truncated = ranked.length > limit;
  const kept = ranked.slice(0, limit);

  const included = new Map<string, FolderSearchNode>();
  for (const { f } of kept) {
    let cur: Folder | undefined = f;
    while (cur && !included.has(cur.dir)) {
      included.set(cur.dir, {
        path: cur.dir,
        name: cur.label,
        parentPath: cur.parentDir,
        count: cur.count,
        hasChildren: cur.hasChildren,
      });
      cur = cur.parentDir ? byDir.get(cur.parentDir) : undefined;
    }
  }

  return { nodes: [...included.values()], truncated };
}
