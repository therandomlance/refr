import "server-only";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { db } from "refr/server/db";
import * as config from "./config";
import { paths } from "./dataDir";
import { getRules } from "./tagRules";
import { countFolderRuleMatches, tree as tagTree } from "./tags";
import { listSnapshots } from "./backup";
import * as boards from "./boards";
import * as palettes from "./palettes";
import * as queue from "./queue";
import * as searches from "./searches";
import * as sessions from "./sessions";
import { groupAllImplicationsByImplied } from "refr/lib/tag-rules";
import { buildArchiveTimeline, buildTagStatTree, type ArchiveYearStat, type TagTreeStatNode } from "refr/lib/stats";

export type CatalogStats = {
  media: {
    totalFiles: number;
    images: number;
    videos: number;
    totalBytes: number;
    totalPaths: number;
    duplicateCopies: number;
  };
  tagging: {
    taggedFiles: number;
    untaggedFiles: number;
    tagLinks: number;
    uniqueTags: number;
    avgTagsPerTagged: number;
  };
  curated: {
    favorites: number;
    notes: number;
    sources: number;
    hiddenDuplicates: number;
  };
  libraries: {
    path: string;
    alias?: string;
    files: number;
    bytes: number;
    taggedFiles: number;
  }[];
  formats: {
    label: string;
    count: number;
  }[];
  tagTree: TagTreeStatNode[];
  tagRules: {
    implicationCount: number;
    aliasCount: number;
    exclusivityCount: number;
    targets: {
      target: string;
      ruleCount: number;
      taggedFiles: number;
      folderMatches: number;
    }[];
  };
  storage: {
    totalBytes: number;
    dbBytes: number;
    thumbBytes: number;
    backupBytes: number;
    backupCount: number;
    mlBytes: number;
  };
  workspace: {
    boards: number;
    palettes: number;
    queues: number;
    searches: number;
    sessions: number;
  };
  timeline: ArchiveYearStat[];
};

function fileSizeSafe(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

async function dirSizeAsync(dir: string): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const subdirs: string[] = [];
  const files: string[] = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) subdirs.push(full);
    else if (e.isFile()) files.push(full);
  }
  for (let i = 0; i < files.length; i += 64) {
    const chunk = files.slice(i, i + 64);
    const stats = await Promise.all(
      chunk.map((f) => fsp.stat(f).then((s) => s.size).catch(() => 0)),
    );
    for (const s of stats) total += s;
  }
  for (const sub of subdirs) {
    total += await dirSizeAsync(sub);
  }
  return total;
}

function countSavedSearches(nodes: ReturnType<typeof searches.list>): number {
  let n = 0;
  for (const node of nodes) {
    if (node.t === "folder") n += countSavedSearches(node.children);
    else n += 1;
  }
  return n;
}

export async function getCatalogStats(): Promise<CatalogStats> {
  const cfg = config.get();

  const [
    mediaRows,
    pathRows,
    taggedRows,
    tagLinkRows,
    uniqueTagRows,
    metaRows,
    formatRows,
    timelineRows,
    flatTagTree,
    thumbBytes,
  ] = await Promise.all([
    db.$queryRawUnsafe<{
      total: bigint | number;
      images: bigint | number | null;
      videos: bigint | number | null;
      bytes: bigint | number | null;
    }[]>(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN mediaType = 'image' THEN 1 ELSE 0 END) AS images,
         SUM(CASE WHEN mediaType = 'video' THEN 1 ELSE 0 END) AS videos,
         COALESCE(SUM(size), 0) AS bytes
       FROM File`,
    ),
    db.$queryRawUnsafe<{ c: bigint | number }[]>(`SELECT COUNT(*) AS c FROM FilePath`),
    db.$queryRawUnsafe<{ c: bigint | number }[]>(`SELECT COUNT(DISTINCT fileId) AS c FROM FileTag`),
    db.$queryRawUnsafe<{ c: bigint | number }[]>(`SELECT COUNT(*) AS c FROM FileTag`),
    db.$queryRawUnsafe<{ c: bigint | number }[]>(`SELECT COUNT(*) AS c FROM Tag`),
    db.$queryRawUnsafe<{
      favorites: bigint | number | null;
      notes: bigint | number | null;
      sources: bigint | number | null;
      hiddenDuplicates: bigint | number | null;
    }[]>(
      `SELECT
         SUM(CASE WHEN favorite = 1 THEN 1 ELSE 0 END) AS favorites,
         SUM(CASE WHEN note IS NOT NULL AND TRIM(note) != '' THEN 1 ELSE 0 END) AS notes,
         SUM(CASE WHEN source IS NOT NULL AND TRIM(source) != '' THEN 1 ELSE 0 END) AS sources,
         SUM(CASE WHEN duplicateOf IS NOT NULL THEN 1 ELSE 0 END) AS hiddenDuplicates
       FROM FileMeta`,
    ),
    db.$queryRawUnsafe<{ format: string; count: bigint | number }[]>(
      `SELECT
         CASE
           WHEN f.mediaType = 'video' THEN 'Video'
           WHEN f.ext = 'jpg' THEN 'JPG'
           WHEN f.ext = 'png' THEN 'PNG'
           WHEN f.ext = 'webp' THEN 'WebP'
           WHEN f.ext = 'gif' THEN 'GIF'
           WHEN f.ext = 'avif' THEN 'AVIF/HEIC'
           WHEN f.ext IS NULL THEN (
             SELECT CASE
               WHEN LOWER(MIN(fp.path)) LIKE '%.jpg' OR LOWER(MIN(fp.path)) LIKE '%.jpeg' THEN 'JPG'
               WHEN LOWER(MIN(fp.path)) LIKE '%.png' THEN 'PNG'
               WHEN LOWER(MIN(fp.path)) LIKE '%.webp' THEN 'WebP'
               WHEN LOWER(MIN(fp.path)) LIKE '%.gif' THEN 'GIF'
               WHEN LOWER(MIN(fp.path)) LIKE '%.avif' OR LOWER(MIN(fp.path)) LIKE '%.heic' OR LOWER(MIN(fp.path)) LIKE '%.heif' THEN 'AVIF/HEIC'
               ELSE 'Other'
             END FROM FilePath fp WHERE fp.fileId = f.id
           )
           ELSE 'Other'
         END AS format,
         COUNT(*) AS count
       FROM File f
       GROUP BY format
       ORDER BY count DESC`,
    ),
    db.$queryRawUnsafe<{ ym: string | null; count: bigint | number }[]>(
      `SELECT
         CASE
           WHEN typeof(mtime) IN ('integer', 'real')
             THEN strftime('%Y-%m', mtime / 1000.0, 'unixepoch', 'localtime')
           ELSE substr(CAST(mtime AS TEXT), 1, 7)
         END AS ym,
         COUNT(*) AS count
       FROM File
       GROUP BY ym`,
    ),
    tagTree(),
    dirSizeAsync(paths.thumbnails),
  ]);

  const m = mediaRows[0];
  const totalFiles = Number(m?.total ?? 0);
  const images = Number(m?.images ?? 0);
  const videos = Number(m?.videos ?? 0);
  const totalBytes = Number(m?.bytes ?? 0);
  const totalPaths = Number(pathRows[0]?.c ?? 0);
  const duplicateCopies = Math.max(0, totalPaths - totalFiles);

  const taggedFiles = Number(taggedRows[0]?.c ?? 0);
  const untaggedFiles = Math.max(0, totalFiles - taggedFiles);
  const tagLinks = Number(tagLinkRows[0]?.c ?? 0);
  const uniqueTags = Number(uniqueTagRows[0]?.c ?? 0);
  const avgTagsPerTagged = taggedFiles > 0 ? tagLinks / taggedFiles : 0;

  const meta = metaRows[0];
  const curated = {
    favorites: Number(meta?.favorites ?? 0),
    notes: Number(meta?.notes ?? 0),
    sources: Number(meta?.sources ?? 0),
    hiddenDuplicates: Number(meta?.hiddenDuplicates ?? 0),
  };

  // Per-library breakdown (indexed range scans on FilePath.path)
  const libraries = await Promise.all(
    cfg.libraries.map(async (lib) => {
      const resolved = path.resolve(lib.path);
      const prefix = resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
      const hi = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
      const [row] = await db.$queryRawUnsafe<{
        files: bigint | number;
        bytes: bigint | number | null;
        tagged: bigint | number | null;
      }[]>(
        `WITH lib_files AS (
           SELECT DISTINCT fp.fileId AS id
           FROM FilePath fp
           WHERE fp.path >= ? AND fp.path < ?
         )
         SELECT
           COUNT(*) AS files,
           COALESCE(SUM(f.size), 0) AS bytes,
           SUM(CASE WHEN EXISTS (SELECT 1 FROM FileTag ft WHERE ft.fileId = f.id) THEN 1 ELSE 0 END) AS tagged
         FROM lib_files lf
         JOIN File f ON f.id = lf.id`,
        prefix,
        hi,
      );
      return {
        path: lib.path,
        alias: lib.alias,
        files: Number(row?.files ?? 0),
        bytes: Number(row?.bytes ?? 0),
        taggedFiles: Number(row?.tagged ?? 0),
      };
    }),
  );
  libraries.sort((a, b) => b.files - a.files || (a.alias ?? a.path).localeCompare(b.alias ?? b.path));

  // Tag rules coverage (reuses tagTree map for O(1) tagged file counts)
  const rules = getRules();
  const impGroups = groupAllImplicationsByImplied(rules.implications, rules.folderImplications);
  const tagCountByName = new Map(flatTagTree.map((n) => [n.name, n.count]));
  const targets = await Promise.all(
    impGroups.map(async (g) => ({
      target: g.implied,
      ruleCount: g.triggers.length + g.folders.length,
      taggedFiles: tagCountByName.get(g.implied) ?? 0,
      folderMatches: await countFolderRuleMatches(g.folders),
    })),
  );
  targets.sort((a, b) => b.taggedFiles - a.taggedFiles || a.target.localeCompare(b.target));

  const implicationCount = impGroups.reduce((sum, g) => sum + g.triggers.length + g.folders.length, 0);
  const aliasCount = Object.keys(rules.aliases).length;
  const exclusivityCount = (rules.exclusivities ?? []).filter((r) => r.tags.length >= 2).length;

  // Storage & workspace
  const dbBytes =
    fileSizeSafe(paths.db) + fileSizeSafe(`${paths.db}-wal`) + fileSizeSafe(`${paths.db}-shm`);
  const snapshots = listSnapshots();
  const backupBytes = snapshots.reduce((sum, s) => sum + s.size, 0);
  const mlBytes = fileSizeSafe(paths.mlSharedModel) + fileSizeSafe(paths.mlKnnGraph);
  const totalDataBytes = dbBytes + thumbBytes + backupBytes + mlBytes;

  const workspace = {
    boards: boards.list().length,
    palettes: palettes.list().items.length,
    queues: queue.listSaved().length,
    searches: countSavedSearches(searches.list()),
    sessions: sessions.stats().totals.sessions,
  };

  return {
    media: { totalFiles, images, videos, totalBytes, totalPaths, duplicateCopies },
    tagging: { taggedFiles, untaggedFiles, tagLinks, uniqueTags, avgTagsPerTagged },
    curated,
    libraries,
    formats: formatRows.map((r) => ({ label: r.format, count: Number(r.count) })).filter((r) => r.count > 0),
    tagTree: buildTagStatTree(flatTagTree),
    tagRules: { implicationCount, aliasCount, exclusivityCount, targets },
    storage: {
      totalBytes: totalDataBytes,
      dbBytes,
      thumbBytes,
      backupBytes,
      backupCount: snapshots.length,
      mlBytes,
    },
    workspace,
    timeline: buildArchiveTimeline(
      timelineRows
        .filter((r): r is { ym: string; count: bigint | number } => Boolean(r.ym))
        .map((r) => ({ ym: r.ym, count: Number(r.count) })),
    ),
  };
}
