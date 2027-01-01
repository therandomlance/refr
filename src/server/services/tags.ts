import "server-only";
import path from "node:path";
import { db } from "refr/server/db";
import type { Prisma } from "../../../generated/prisma";
import { finishTagVectorInvalidation, invalidateAllTagVectors, invalidateTagVectorsInTx } from "./ml";

import { ancestors, isUnder, normalize } from "refr/lib/tag-names";
import { matchTier } from "refr/lib/match";
import {
  conflictingExclusiveTags,
  expandImplications,
  resolveAlias,
  resolveExplicitTagsBatch,
  rewriteRuleTags,
  type TagRules,
} from "refr/lib/tag-rules";
import { resolveAliasedPath } from "refr/lib/timeline";
import { getRules, updateRules } from "./tagRules";
import * as config from "./config";
import { resolveFileIds } from "./fileIds";

export { ancestors, normalize };

export type TagChange = { fileId: string; before: string[]; after: string[] };
export class TagUndoConflict extends Error {}

function changedTagNames(changes: TagChange[]): string[] {
  const out = new Set<string>();
  for (const c of changes) {
    const before = new Set(c.before);
    const after = new Set(c.after);
    for (const t of before) if (!after.has(t)) out.add(t);
    for (const t of after) if (!before.has(t)) out.add(t);
  }
  return [...out];
}

function finishTagMutations(changes: TagChange[]) {
  applyChangesToTreeCache(changes);
  finishTagVectorInvalidation(affectedAncestors(changes));
}

function affectedAncestors(changes: TagChange[]): string[] {
  return [...new Set(changedTagNames(changes).flatMap((name) => ancestors(name)))];
}

async function resolveIdsInTx(tx: Prisma.TransactionClient, hashes: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  for (let i = 0; i < hashes.length; i += 400) {
    const batch = hashes.slice(i, i + 400);
    const rows = await tx.$queryRawUnsafe<{ id: number | bigint; hash: string }[]>(
      `SELECT id, hash FROM File WHERE hash IN (${batch.map(() => "?").join(",")})`,
      ...batch,
    );
    for (const r of rows) map.set(r.hash, Number(r.id));
  }
  return map;
}

async function namesFor(tx: Prisma.TransactionClient, fileIds: number[]) {
  const names = new Map(fileIds.map((id) => [id, [] as string[]]));
  for (let i = 0; i < fileIds.length; i += 400) {
    const batch = fileIds.slice(i, i + 400);
    const rows = await tx.$queryRawUnsafe<{ fileId: number | bigint; name: string }[]>(
      `SELECT ft.fileId AS fileId, t.name AS name
       FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
       WHERE ft.fileId IN (${batch.map(() => "?").join(",")})
       ORDER BY t.name ASC`,
      ...batch,
    );
    for (const r of rows) names.get(Number(r.fileId))?.push(r.name);
  }
  return names;
}

/** Resolve tag IDs for normalized names in 1 SELECT (plus 1 batched INSERT only
 *  when any tag doesn't exist yet), avoiding per-tag Prisma upsert round-trips. */
async function resolveTagIds(tx: Prisma.TransactionClient, names: string[]): Promise<Map<string, number>> {
  const unique = [...new Set(names.map(normalize).filter(Boolean))];
  const ids = new Map<string, number>();
  if (unique.length === 0) return ids;
  for (let i = 0; i < unique.length; i += 400) {
    const batch = unique.slice(i, i + 400);
    const rows = await tx.$queryRawUnsafe<{ id: number; name: string }[]>(
      `SELECT id, name FROM Tag WHERE name IN (${batch.map(() => "?").join(",")})`,
      ...batch,
    );
    for (const r of rows) ids.set(normalize(r.name), Number(r.id));
  }
  const missing = unique.filter((n) => !ids.has(n));
  if (missing.length > 0) {
    for (let i = 0; i < missing.length; i += 400) {
      const batch = missing.slice(i, i + 400);
      await tx.$executeRawUnsafe(
        `INSERT OR IGNORE INTO Tag (name) VALUES ${batch.map(() => "(?)").join(",")}`,
        ...batch,
      );
      const rows = await tx.$queryRawUnsafe<{ id: number; name: string }[]>(
        `SELECT id, name FROM Tag WHERE name IN (${batch.map(() => "?").join(",")})`,
        ...batch,
      );
      for (const r of rows) ids.set(normalize(r.name), Number(r.id));
    }
  }
  return ids;
}

/** Refresh a stale tree cache timestamp before a write if SQLite hasn't drifted,
 *  so `applyChangesToTreeCache` can patch it in O(1) instead of forcing a full
 *  recursive-CTE scan after 5s of idle browsing. */
async function refreshFreshTreeCacheBeforeWrite() {
  const cached = tagTreeState.cache;
  if (!cached || tagTreeState.pending || Date.now() - cached.checkedAt < TREE_STAMP_INTERVAL) return;
  if (!cached.stamp) return;
  const stamp = await readTreeStamp(tagTreeState.generation);
  if (tagTreeState.cache === cached && cached.stamp === stamp) {
    cached.checkedAt = Date.now();
  }
}

async function getOrCreateTag(name: string): Promise<number> {
  const n = normalize(name);
  const row = await db.tag.upsert({ where: { name: n }, create: { name: n }, update: {} });
  return row.id;
}

/** Bulk add/remove tags on files. Added names go through the tag-rule aliases,
 *  pull in their implications, and overwrite conflicting tags from any hard
 *  mutual-exclusivity rule (src/lib/tag-rules.ts). Adding a tag skips files
 *  that already carry it or a more specific descendant, and removes any
 *  now-redundant ancestor tags from the affected files (a child implies its
 *  parents). */
export async function setTags(fileIds: string[], add: string[], remove: string[]) {
  const rules = getRules();
  const rawExplicit = add.map((name) => resolveAlias(rules, name)).filter(Boolean);
  const explicit = resolveExplicitTagsBatch(rules, rawExplicit);
  const explicitHardConflicts = conflictingExclusiveTags(rules, explicit, { mode: "hard" });
  // an implied tag that's an ancestor of an explicit one is already covered,
  // and shouldn't contradict an explicitly added hard-exclusive tag
  const implied = expandImplications(rules, explicit).filter(
    (t) => !explicit.some((e) => isUnder(e, t)) && !explicitHardConflicts.some((p) => isUnder(t, p)),
  );
  const hardConflictPrefixes = conflictingExclusiveTags(rules, [...explicit, ...implied], { mode: "hard" });
  return applyTags(fileIds, explicit, remove, implied, {
    rules,
    hardConflictPrefixes,
    overwriteHardConflicts: true,
  });
}

/** Explicit and implied tags are only added to files that don't already carry
 *  them or a more specific descendant (after accounting for `remove`), so bulk
 *  tagging and rules never stack a redundant parent onto an already-tagged file.
 *  When `overwriteHardConflicts` is true (manual `setTags`), existing tags that
 *  conflict with added/implied tags under a hard exclusivity rule are removed;
 *  otherwise (scan/backfill implications) conflicting implied tags are skipped. */
async function applyTags(
  fileIds: string[],
  add: string[],
  remove: string[],
  implied: string[],
  opts: {
    rules?: TagRules;
    hardConflictPrefixes?: string[];
    overwriteHardConflicts?: boolean;
  } = {},
) {
  if (fileIds.length === 0) return { changes: [] as TagChange[] };
  fileIds = [...new Set(fileIds)];
  const rawAddNorm = [...new Set(add.map(normalize).filter(Boolean))];
  const addNorm = rawAddNorm.filter((t) => !rawAddNorm.some((other) => other !== t && isUnder(other, t)));
  const impliedNorm = [...new Set(implied.map(normalize).filter(Boolean))];
  const removeNorm = [...new Set(remove.map(normalize).filter(Boolean))];
  const rules = opts.rules ?? getRules();
  const overwriteHardConflicts = opts.overwriteHardConflicts ?? false;
  const hardConflictPrefixes = overwriteHardConflicts ? (opts.hardConflictPrefixes ?? []) : [];
  if (addNorm.length === 0 && impliedNorm.length === 0 && removeNorm.length === 0) {
    return { changes: [] as TagChange[] };
  }
  await refreshFreshTreeCacheBeforeWrite();
  const changes = await db.$transaction(async (tx) => {
    const hashToInt = await resolveIdsInTx(tx, fileIds);
    const intToHash = new Map<number, string>();
    const intIds: number[] = [];
    let hasMissing = false;
    for (const h of fileIds) {
      const id = hashToInt.get(h);
      if (id !== undefined) {
        intIds.push(id);
        intToHash.set(id, h);
      } else {
        hasMissing = true;
      }
    }
    if (hasMissing && addNorm.length > 0) {
      // Preserve FK rollback semantics when explicitly tagging a non-existent file.
      const tid = (await resolveTagIds(tx, [addNorm[0]!])).get(addNorm[0]!)!;
      await tx.$executeRawUnsafe(`INSERT INTO FileTag (fileId, tagId) VALUES (-1, ?)`, tid);
    }
    if (intIds.length === 0) return [] as TagChange[];

    const before = await namesFor(tx, intIds);
    const removeSet = new Set(removeNorm);
    const presentNames = new Set<string>();
    const overwrittenByTag = new Map<string, number[]>();
    // Track surviving tags per file (excluding tags being removed or overwritten
    // by hard exclusivity rules in this call) so neither explicit nor implied
    // additions stack a redundant parent onto a file that already carries a
    // more specific descendant.
    const effectiveByFile = new Map<number, Set<string>>();
    for (const [fid, tags] of before) {
      const s = new Set<string>();
      for (const t of tags) {
        presentNames.add(t);
        if (removeSet.has(t)) continue;
        if (hardConflictPrefixes.length > 0 && hardConflictPrefixes.some((p) => isUnder(t, p))) {
          const list = overwrittenByTag.get(t);
          if (list) list.push(fid);
          else overwrittenByTag.set(t, [fid]);
          continue;
        }
        s.add(t);
      }
      effectiveByFile.set(fid, s);
    }

    const explicitTargets = new Map<string, number[]>();
    for (const n of addNorm) {
      const uncovered: number[] = [];
      for (const fid of intIds) {
        const cur = effectiveByFile.get(fid)!;
        let covered = false;
        for (const existing of cur) {
          if (isUnder(existing, n)) { covered = true; break; }
        }
        if (!covered) {
          uncovered.push(fid);
          cur.add(n);
        }
      }
      if (uncovered.length > 0) explicitTargets.set(n, uncovered);
    }

    const impliedTargets = new Map<string, number[]>();
    for (const n of impliedNorm) {
      const impliedHardConflicts = overwriteHardConflicts
        ? []
        : conflictingExclusiveTags(rules, [n], { mode: "hard" });
      const uncovered: number[] = [];
      for (const fid of intIds) {
        const cur = effectiveByFile.get(fid)!;
        let skip = false;
        for (const existing of cur) {
          if (isUnder(existing, n)) { skip = true; break; }
          if (impliedHardConflicts.length > 0 && impliedHardConflicts.some((p) => isUnder(existing, p))) {
            skip = true;
            break;
          }
        }
        if (!skip) {
          uncovered.push(fid);
          cur.add(n);
        }
      }
      if (uncovered.length > 0) impliedTargets.set(n, uncovered);
    }

    const tagIds = await resolveTagIds(tx, [...explicitTargets.keys(), ...impliedTargets.keys()]);

    // Batch all explicit (fileId, tagId) inserts; FK errors roll back the entire tx.
    if (explicitTargets.size > 0) {
      const pairs: [number, number][] = [];
      for (const [n, uncovered] of explicitTargets) {
        const tid = tagIds.get(n);
        if (tid === undefined) continue;
        for (const fid of uncovered) pairs.push([fid, tid]);
        presentNames.add(n);
      }
      for (let i = 0; i < pairs.length; i += 400) {
        const batch = pairs.slice(i, i + 400);
        await tx.$executeRawUnsafe(
          `INSERT INTO FileTag (fileId, tagId) VALUES ${batch.map(() => "(?, ?)").join(",")}
           ON CONFLICT (fileId, tagId) DO NOTHING`,
          ...batch.flatMap(([fid, tid]) => [fid, tid]),
        );
      }
    }

    // Implied tags: insert for uncovered existing files.
    for (const [n, uncovered] of impliedTargets) {
      const tid = tagIds.get(n);
      if (tid === undefined) continue;
      for (let i = 0; i < uncovered.length; i += 400) {
        const batch = uncovered.slice(i, i + 400);
        await tx.$executeRawUnsafe(
          `INSERT INTO FileTag (fileId, tagId) VALUES ${batch.map(() => "(?, ?)").join(",")}
           ON CONFLICT (fileId, tagId) DO NOTHING`,
          ...batch.flatMap((fid) => [fid, tid]),
        );
      }
      presentNames.add(n);
    }

    // Remove redundant strict ancestors of all added/implied tags in ONE query.
    const redundantSet = new Set<string>();
    for (const n of [...addNorm, ...impliedTargets.keys()]) {
      for (const anc of ancestors(n).slice(0, -1)) {
        if (presentNames.has(anc)) redundantSet.add(anc);
      }
    }
    const redundant = [...redundantSet];
    if (redundant.length > 0) {
      const rPlaceholders = redundant.map(() => "?").join(",");
      for (let i = 0; i < intIds.length; i += 400) {
        const batch = intIds.slice(i, i + 400);
        await tx.$executeRawUnsafe(
          `DELETE FROM FileTag
           WHERE fileId IN (${batch.map(() => "?").join(",")})
             AND tagId IN (SELECT id FROM Tag WHERE name IN (${rPlaceholders}))`,
          ...batch,
          ...redundant,
        );
      }
    }

    // Remove tags overwritten by hard mutual exclusivity rules.
    const overwrittenNames = [...overwrittenByTag.keys()];
    if (overwrittenNames.length > 0) {
      const ovPlaceholders = overwrittenNames.map(() => "?").join(",");
      for (let i = 0; i < intIds.length; i += 400) {
        const batch = intIds.slice(i, i + 400);
        await tx.$executeRawUnsafe(
          `DELETE FROM FileTag
           WHERE fileId IN (${batch.map(() => "?").join(",")})
             AND tagId IN (SELECT id FROM Tag WHERE name IN (${ovPlaceholders}))`,
          ...batch,
          ...overwrittenNames,
        );
      }
    }

    const removedNames = removeNorm.filter((n) => presentNames.has(n));
    if (removedNames.length > 0) {
      const remPlaceholders = removedNames.map(() => "?").join(",");
      for (let i = 0; i < intIds.length; i += 400) {
        const batch = intIds.slice(i, i + 400);
        await tx.$executeRawUnsafe(
          `DELETE FROM FileTag
           WHERE fileId IN (${batch.map(() => "?").join(",")})
             AND tagId IN (SELECT id FROM Tag WHERE name IN (${remPlaceholders}))`,
          ...batch,
          ...removedNames,
        );
      }
    }
    if (removedNames.length > 0 || overwrittenNames.length > 0) {
      await pruneUnusedTags(tx, [...removedNames, ...overwrittenNames]);
    }

    const after = await namesFor(tx, intIds);
    const diff = [...before].flatMap(([fid, tags]) => {
      const next = after.get(fid)!;
      return JSON.stringify(tags) === JSON.stringify(next) ? [] : [{ fileId: intToHash.get(fid)!, before: tags, after: next }];
    });
    if (diff.length > 0) {
      await invalidateTagVectorsInTx(tx, affectedAncestors(diff));
    }
    return diff;
  });
  if (changes.length) {
    finishTagMutations(changes);
  }
  return { changes };
}

export async function undoTags(changes: TagChange[]): Promise<void> {
  if (!changes.length) return;
  await refreshFreshTreeCacheBeforeWrite();
  const inverted = changes.map((c) => ({ fileId: c.fileId, before: c.after, after: c.before }));
  await db.$transaction(async (tx) => {
    const uniqueHashes = [...new Set(changes.map((c) => c.fileId))];
    const hashToInt = await resolveIdsInTx(tx, uniqueHashes);
    const intIds = uniqueHashes.map((h) => hashToInt.get(h)).filter((id): id is number => id !== undefined);
    const current = await namesFor(tx, intIds);
    for (const change of changes) {
      const iid = hashToInt.get(change.fileId);
      const curTags = iid !== undefined ? current.get(iid) : undefined;
      if (JSON.stringify(curTags) !== JSON.stringify([...change.after].sort())) {
        throw new TagUndoConflict(`Cannot undo tag change for ${change.fileId}: its tags have changed since the operation.`);
      }
    }
    const allBeforeNames = changes.flatMap((c) => c.before);
    const tagIds = await resolveTagIds(tx, allBeforeNames);
    const removedNames: string[] = [];
    for (let i = 0; i < intIds.length; i += 400) {
      const batch = intIds.slice(i, i + 400);
      await tx.$executeRawUnsafe(
        `DELETE FROM FileTag WHERE fileId IN (${batch.map(() => "?").join(",")})`,
        ...batch,
      );
    }
    const pairs: [number, number][] = [];
    for (const change of changes) {
      const iid = hashToInt.get(change.fileId)!;
      const beforeSet = new Set(change.before);
      for (const name of change.after) {
        if (!beforeSet.has(name)) removedNames.push(name);
      }
      for (const name of change.before) {
        const tid = tagIds.get(normalize(name));
        if (tid !== undefined) pairs.push([iid, tid]);
      }
    }
    for (let i = 0; i < pairs.length; i += 400) {
      const batch = pairs.slice(i, i + 400);
      await tx.$executeRawUnsafe(
        `INSERT INTO FileTag (fileId, tagId) VALUES ${batch.map(() => "(?, ?)").join(",")}
         ON CONFLICT (fileId, tagId) DO NOTHING`,
        ...batch.flatMap(([fid, tid]) => [fid, tid]),
      );
    }
    if (removedNames.length > 0) await pruneUnusedTags(tx, removedNames);
    await invalidateTagVectorsInTx(tx, affectedAncestors(inverted));
  });
  finishTagMutations(inverted);
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);

/** Delete Tag rows (cascading TagVector/TagClassifier) once no file carries
 *  them directly or through a descendant, so removed typos don't linger. */
async function pruneUnusedTags(tx: Prisma.TransactionClient, names: Iterable<string>) {
  const candidates = [...new Set([...names].flatMap((n) => ancestors(n)))];
  for (const name of candidates) {
    const rows = await tx.$queryRawUnsafe<{ hit: number }[]>(
      `SELECT 1 AS hit FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
       WHERE t.name = ? OR t.name LIKE ? ESCAPE '\\' LIMIT 1`,
      name,
      escapeLike(name) + "/%",
    );
    if (rows.length === 0) {
      await tx.tag.deleteMany({ where: { name } });
    }
  }
}

/** ✕ suggestion denials are keyed by tag *name* (any tree node, Tag row or
 *  not), so tag renames/merges must carry them along. `rewrite` maps an old
 *  name to its new name, or null to drop it. */
async function rewriteDenials(
  tx: Prisma.TransactionClient,
  names: { exact: string[]; prefix?: string },
  rewrite: (name: string) => string | null,
) {
  const clauses = names.exact.map(() => "tagName = ?");
  const params: string[] = [...names.exact];
  if (names.prefix) {
    clauses.push("tagName LIKE ? ESCAPE '\\'");
    params.push(escapeLike(names.prefix) + "/%");
  }
  if (clauses.length === 0) return;
  const where = clauses.join(" OR ");
  const rows = await tx.$queryRawUnsafe<{ tagName: string; fileId: number | bigint }[]>(
    `SELECT tagName, fileId FROM SuggestionDenial WHERE ${where}`, ...params,
  );
  await tx.$executeRawUnsafe(`DELETE FROM SuggestionDenial WHERE ${where}`, ...params);
  for (const r of rows) {
    const next = rewrite(r.tagName);
    if (next === null) continue;
    await tx.$executeRawUnsafe(
      `INSERT OR IGNORE INTO SuggestionDenial (tagName, fileId) VALUES (?, ?)`, next, Number(r.fileId),
    );
  }
}

/** Rename a tag and rewrite every descendant. Merges collisions. */
export async function rename(oldName: string, newName: string) {
  const from = normalize(oldName);
  const to = normalize(newName);
  if (!from || !to || from === to) return;
  await db.$transaction(async (tx) => {
    const affected = await tx.tag.findMany({
      where: { OR: [{ name: from }, { name: { startsWith: from + "/" } }] },
    });
    // When moving a tag under itself (e.g. `a` → `a/b`), rename deepest
    // descendants first so an ancestor never collides with an un-moved child.
    if (isUnder(to, from)) {
      affected.sort((a, b) => b.name.length - a.name.length);
    }
    for (const tag of affected) {
      const suffix = tag.name.slice(from.length); // "" or "/..."
      const target = to + suffix;
      const existing = await tx.tag.findUnique({ where: { name: target } });
      if (existing) {
        // collision: move links to existing tag, dedupe, delete old tag
        const links = await tx.fileTag.findMany({ where: { tagId: tag.id } });
        for (const link of links) {
          await tx.fileTag.upsert({
            where: { fileId_tagId: { fileId: link.fileId, tagId: existing.id } },
            create: { fileId: link.fileId, tagId: existing.id },
            update: {},
          });
        }
        await tx.fileTag.deleteMany({ where: { tagId: tag.id } });
        await tx.tag.delete({ where: { id: tag.id } });
      } else {
        await tx.tag.update({ where: { id: tag.id }, data: { name: target } });
      }
    }
    await rewriteDenials(tx, { exact: [from], prefix: from }, (name) => to + name.slice(from.length));
  });
  const renameTag = (name: string) => (isUnder(name, from) ? to + name.slice(from.length) : name);
  updateRules((rules) => rewriteRuleTags(rules, renameTag));
  config.rewriteTimelineExcludedTags(renameTag);
  config.rewriteThumbnailExcludedTags(renameTag);
  config.rewriteSuggestionBlacklistTags(renameTag);
  invalidateTreeCache();
  await invalidateAllTagVectors();
}

/** Repoint all links from sources to target, dedupe, delete sources. */
export async function merge(sources: string[], target: string) {
  const to = normalize(target);
  if (!to) return;
  const srcNames = [...new Set(sources.map(normalize).filter((s) => s && s !== to))];
  await db.$transaction(async (tx) => {
    const targetTag = await tx.tag.upsert({ where: { name: to }, create: { name: to }, update: {} });
    // merge moves only the exact source tags' links, so only their denials
    await rewriteDenials(tx, { exact: srcNames }, () => to);
    for (const src of srcNames) {
      const tag = await tx.tag.findUnique({ where: { name: src } });
      if (!tag) continue;
      const links = await tx.fileTag.findMany({ where: { tagId: tag.id } });
      for (const link of links) {
        await tx.fileTag.upsert({
          where: { fileId_tagId: { fileId: link.fileId, tagId: targetTag.id } },
          create: { fileId: link.fileId, tagId: targetTag.id },
          update: {},
        });
      }
      await tx.tag.delete({ where: { id: tag.id } }); // links cascade
    }
  });
  const merged = new Set(srcNames);
  const mergeTag = (name: string) => (merged.has(name) ? to : name);
  updateRules((rules) => rewriteRuleTags(rules, mergeTag));
  config.rewriteTimelineExcludedTags(mergeTag);
  config.rewriteThumbnailExcludedTags(mergeTag);
  config.rewriteSuggestionBlacklistTags(mergeTag);
  invalidateTreeCache();
  await invalidateAllTagVectors();
}

/** Delete a tag and all descendants. */
export async function deleteTag(name: string) {
  const n = normalize(name);
  if (!n) return;
  await db.$transaction(async (tx) => {
    await tx.tag.deleteMany({ where: { OR: [{ name: n }, { name: { startsWith: n + "/" } }] } });
    await rewriteDenials(tx, { exact: [n], prefix: n }, () => null);
  });
  invalidateTreeCache();
  await invalidateAllTagVectors();
}

export type TreeNode = { name: string; count: number };

type TagTreeState = {
  cache: { stamp: string; checkedAt: number; data: TreeNode[] } | null;
  pending: Promise<TreeNode[]> | null;
  generation: number;
};

const globalForTagTree = globalThis as typeof globalThis & { refrTagTree?: TagTreeState };
const tagTreeState = (globalForTagTree.refrTagTree ??= { cache: null, pending: null, generation: 0 });
const TREE_STAMP_INTERVAL = 5000;

async function readTreeStamp(generation: number): Promise<string> {
  const rows = await db.$queryRawUnsafe<
    { ftc: bigint | number; ftm: bigint | number; tc: bigint | number; tm: bigint | number }[]
  >(
    `SELECT (SELECT COUNT(*) FROM FileTag) AS ftc,
            (SELECT COALESCE(MAX(rowid), 0) FROM FileTag) AS ftm,
            (SELECT COUNT(*) FROM Tag) AS tc,
            (SELECT COALESCE(MAX(rowid), 0) FROM Tag) AS tm`,
  );
  const r = rows[0];
  return `${Number(r?.ftc ?? 0)}:${Number(r?.ftm ?? 0)}:${Number(r?.tc ?? 0)}:${Number(r?.tm ?? 0)}:${generation}`;
}

/** Full tag list with counts including descendants, deduped per file.
 *  Cached process-wide until tags/links actually change (checked via lightweight
 *  stamp after TREE_STAMP_INTERVAL, and invalidated immediately on tag writes). */
export async function tree(): Promise<TreeNode[]> {
  const cached = tagTreeState.cache;
  if (cached) {
    if (Date.now() - cached.checkedAt < TREE_STAMP_INTERVAL) return cached.data;
    const stamp = await readTreeStamp(tagTreeState.generation);
    if (tagTreeState.cache === cached && cached.stamp === stamp) {
      cached.checkedAt = Date.now();
      return cached.data;
    }
  }
  if (tagTreeState.pending) return tagTreeState.pending;
  const pending = loadTree(tagTreeState.generation).finally(() => {
    if (tagTreeState.pending === pending) tagTreeState.pending = null;
  });
  tagTreeState.pending = pending;
  return pending;
}

async function loadTree(generation: number): Promise<TreeNode[]> {
  const rows = await db.$queryRaw<{ name: string; count: bigint }[]>`
    WITH RECURSIVE prefixes(tagId, name, prefix, rest) AS (
      SELECT id, name, '', name FROM Tag
      UNION ALL
      SELECT tagId, name,
        CASE WHEN prefix = '' THEN substr(rest, 1, instr(rest || '/', '/') - 1)
             ELSE prefix || '/' || substr(rest, 1, instr(rest || '/', '/') - 1) END,
        CASE WHEN instr(rest, '/') = 0 THEN '' ELSE substr(rest, instr(rest, '/') + 1) END
      FROM prefixes WHERE rest <> ''
    )
    SELECT p.prefix AS name, COUNT(DISTINCT ft.fileId) AS count
    FROM prefixes p JOIN FileTag ft ON ft.tagId = p.tagId
    WHERE p.prefix <> '' GROUP BY p.prefix ORDER BY p.prefix`;
  const data = rows.map(({ name, count }) => ({ name, count: Number(count) }));
  // A mutation may invalidate this load while its query is in flight.
  if (tagTreeState.generation === generation) {
    const stamp = await readTreeStamp(generation);
    if (tagTreeState.generation === generation) {
      tagTreeState.cache = { stamp, checkedAt: Date.now(), data };
    }
  }
  return data;
}

export type TagSuggestion = TreeNode & { /** the alias source that matched, for `fig → reference/figure` rows */ alias?: string };

/** Fuzzy autocomplete: substring match, exact → prefix/segment → mid-word, by
 *  count within each. Alias sources
 *  matching the term surface their target (exact alias hits first). */
export async function searchTags(term: string, limit = 20): Promise<TagSuggestion[]> {
  const t = normalize(term);
  const all = await tree();
  // exact, then prefix/segment-start matches, then mid-word substrings; by count within each
  // an alias row ranks by whichever of its name / alias matches better
  const tier = (r: TagSuggestion) =>
    Math.min(...[r.name, r.alias].filter((n) => n !== undefined).map((n) => {
      const k = matchTier(n, t);
      return k < 0 ? 3 : k;
    }));
  const byRank = (a: TagSuggestion, b: TagSuggestion) => tier(a) - tier(b) || b.count - a.count;
  const tags: TagSuggestion[] = all
    .filter((x) => x.name.includes(t))
    .sort(byRank)
    .slice(0, limit);
  const aliases = Object.entries(getRules().aliases).filter(([from]) => t && from.includes(t));
  if (aliases.length === 0) return tags;
  const counts = new Map(all.map((x) => [x.name, x.count]));
  // one row per target (TagInput keys rows by name), preferring an exact alias hit
  const byTarget = new Map<string, TagSuggestion>();
  for (const [alias, name] of aliases) {
    const prev = byTarget.get(name);
    if (!prev || alias === t) byTarget.set(name, { name, count: counts.get(name) ?? 0, alias });
  }
  const rows = [...tags.filter((x) => !byTarget.has(x.name)), ...byTarget.values()].sort(byRank);
  const exact = rows.filter((r) => r.alias === t);
  return [...exact, ...rows.filter((r) => r.alias !== t)].slice(0, limit);
}

export type TagCount = { name: string; count: number };

/** Tally direct tag occurrences across a selection of files, sorted by count
 *  descending (then tag name ascending). */
export async function countsForFiles(fileIds: string[]): Promise<TagCount[]> {
  const unique = [...new Set(fileIds)];
  if (unique.length === 0) return [];
  const idMap = await resolveFileIds(unique);
  const intIds = unique.map((h) => idMap.get(h)).filter((id): id is number => id !== undefined);
  if (intIds.length === 0) return [];
  const counts = new Map<string, number>();
  for (let i = 0; i < intIds.length; i += 500) {
    const chunk = intIds.slice(i, i + 500);
    const rows = await db.$queryRawUnsafe<{ name: string; c: bigint | number }[]>(
      `SELECT t.name AS name, COUNT(*) AS c
       FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
       WHERE ft.fileId IN (${chunk.map(() => "?").join(",")})
       GROUP BY ft.tagId`,
      ...chunk,
    );
    for (const r of rows) counts.set(r.name, (counts.get(r.name) ?? 0) + Number(r.c));
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Intersection of tags across files (for viewer/multi-select). */
export async function forFiles(fileIds: string[]): Promise<string[]> {
  const unique = [...new Set(fileIds)];
  if (unique.length === 0) return [];
  const idMap = await resolveFileIds(unique);
  const intIds = unique.map((h) => idMap.get(h)).filter((id): id is number => id !== undefined);
  if (intIds.length < unique.length) return [];
  if (intIds.length === 1) {
    const rows = await db.$queryRawUnsafe<{ name: string }[]>(
      `SELECT t.name AS name FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
       WHERE ft.fileId = ? ORDER BY t.name ASC`,
      intIds[0]!,
    );
    return rows.map((r) => r.name);
  }
  if (intIds.length <= 500) {
    const rows = await db.$queryRawUnsafe<{ name: string }[]>(
      `SELECT t.name AS name FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
       WHERE ft.fileId IN (${intIds.map(() => "?").join(",")})
       GROUP BY ft.tagId
       HAVING COUNT(DISTINCT ft.fileId) = ?
       ORDER BY t.name ASC`,
      ...intIds,
      intIds.length,
    );
    return rows.map((r) => r.name);
  }
  // Chunked intersection for >500 files (SQLite parameter limit)
  const counts = new Map<string, number>();
  for (let i = 0; i < intIds.length; i += 500) {
    const chunk = intIds.slice(i, i + 500);
    const rows = await db.$queryRawUnsafe<{ name: string; c: bigint | number }[]>(
      `SELECT t.name AS name, COUNT(DISTINCT ft.fileId) AS c
       FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
       WHERE ft.fileId IN (${chunk.map(() => "?").join(",")})
       GROUP BY ft.tagId`,
      ...chunk,
    );
    for (const r of rows) counts.set(r.name, (counts.get(r.name) ?? 0) + Number(r.c));
  }
  return [...counts.entries()]
    .filter(([, c]) => c === intIds.length)
    .map(([name]) => name)
    .sort();
}

function resolveFolderRuleDir(folder: string, aliases: Record<string, string>): string | null {
  if (folder.startsWith("/")) return path.resolve(folder);
  const slash = folder.indexOf("/");
  const head = (slash === -1 ? folder : folder.slice(0, slash)).toLowerCase();
  const root = aliases[head];
  if (!root) return null;
  const resolved = resolveAliasedPath(folder, aliases);
  if (resolved === null) return null;
  const abs = path.resolve(resolved);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  return abs === root || abs.startsWith(rootPrefix) ? abs : null;
}

function resolvedFolderRules(rules: TagRules): { prefix: string; implied: string[] }[] {
  const entries = Object.entries(rules.folderImplications);
  if (entries.length === 0) return [];
  const aliases = config.libraryAliases();
  const out: { prefix: string; implied: string[] }[] = [];
  for (const [folder, direct] of entries) {
    const dir = resolveFolderRuleDir(folder, aliases);
    if (!dir) continue;
    const all = [...new Set([...direct, ...expandImplications(rules, direct)])];
    const implied = all.filter((t) => !all.some((other) => other !== t && isUnder(other, t)));
    if (implied.length === 0) continue;
    const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
    out.push({ prefix, implied });
  }
  // Apply deeper folders before shallower ones so redundant ancestor inserts are skipped.
  return out.sort((a, b) => b.prefix.length - a.prefix.length);
}

/** Apply folder implications (and their transitive tag implications) to newly
 *  discovered or re-attached file paths during scanning. */
export async function applyFolderImplicationsForPaths(
  entries: { fileId: string; path: string }[],
): Promise<number> {
  if (entries.length === 0) return 0;
  const folderRules = resolvedFolderRules(getRules());
  if (folderRules.length === 0) return 0;
  const changed = new Set<string>();
  for (const { prefix, implied } of folderRules) {
    const matching = entries.filter((e) => e.path.startsWith(prefix)).map((e) => e.fileId);
    if (matching.length === 0) continue;
    const { changes } = await applyTags(matching, [], [], implied);
    for (const c of changes) changed.add(c.fileId);
  }
  return changed.size;
}

/**
 * Apply the current tag rules to files tagged before the rules existed:
 * existing tags named by an alias source are renamed to the alias target (with
 * descendants), then every tag implication and folder implication is backfilled
 * onto matching files. Returns how many tags were renamed and files changed.
 */
export async function applyRulesToExisting(): Promise<{ renamedTags: number; changedFiles: number }> {
  let renamedTags = 0;
  for (const [from, to] of Object.entries(getRules().aliases)) {
    const n = await db.tag.count({ where: { OR: [{ name: from }, { name: { startsWith: from + "/" } }] } });
    if (n === 0) continue;
    await rename(from, to);
    renamedTags += n;
  }
  const rules = getRules();
  const changed = new Set<string>();
  for (const tag of Object.keys(rules.implications)) {
    const implied = expandImplications(rules, [tag]);
    let after = 0;
    for (;;) {
      const rows = await db.$queryRawUnsafe<{ fid: number | bigint; hash: string }[]>(
        `SELECT DISTINCT ft.fileId AS fid, f.hash AS hash
         FROM FileTag ft
         JOIN Tag t ON t.id = ft.tagId
         JOIN File f ON f.id = ft.fileId
         WHERE (t.name = ? OR t.name LIKE ? ESCAPE '\\') AND ft.fileId > ?
         ORDER BY ft.fileId LIMIT 400`,
        tag, escapeLike(tag) + "/%", after,
      );
      if (rows.length === 0) break;
      after = Number(rows[rows.length - 1]!.fid);
      const { changes } = await applyTags(rows.map((r) => r.hash), [], [], implied);
      for (const c of changes) changed.add(c.fileId);
    }
  }
  for (const { prefix, implied } of resolvedFolderRules(rules)) {
    const hi = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    let after = "";
    for (;;) {
      const rows = await db.$queryRawUnsafe<{ path: string; hash: string }[]>(
        `SELECT fp.path, f.hash AS hash FROM FilePath fp
         JOIN File f ON f.id = fp.fileId
         WHERE fp.path >= ? AND fp.path < ? AND fp.path > ?
         ORDER BY fp.path LIMIT 400`,
        prefix, hi, after,
      );
      if (rows.length === 0) break;
      after = rows[rows.length - 1]!.path;
      const { changes } = await applyTags(rows.map((r) => r.hash), [], [], implied);
      for (const c of changes) changed.add(c.fileId);
    }
  }
  return { renamedTags, changedFiles: changed.size };
}

/** Count distinct files living under any of the supplied folder triggers. */
export async function countFolderRuleMatches(folders: string[]): Promise<number> {
  if (folders.length === 0) return 0;
  const aliases = config.libraryAliases();
  const prefixes = new Set<string>();
  for (const folder of folders) {
    const dir = resolveFolderRuleDir(folder, aliases);
    if (!dir) continue;
    prefixes.add(dir.endsWith(path.sep) ? dir : dir + path.sep);
  }
  if (prefixes.size === 0) return 0;

  const clauses: string[] = [];
  const params: string[] = [];
  for (const prefix of prefixes) {
    const hi = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    clauses.push("(fp.path >= ? AND fp.path < ?)");
    params.push(prefix, hi);
  }
  const [folderRow] = await db.$queryRawUnsafe<{ c: bigint | number }[]>(
    `SELECT COUNT(DISTINCT fp.fileId) AS c
     FROM FilePath fp
     WHERE ${clauses.join(" OR ")}`,
    ...params,
  );
  return Number(folderRow?.c ?? 0);
}

/** Counts of library files currently carrying `target` (or any descendant tag)
 *  and files living under any of the supplied folder triggers. */
export async function ruleCoverage(
  target: string,
  folders: string[] = [],
): Promise<{ taggedFiles: number; folderMatches: number }> {
  const norm = normalize(target);
  if (!norm) return { taggedFiles: 0, folderMatches: 0 };

  const [tagRow] = await db.$queryRawUnsafe<{ c: bigint | number }[]>(
    `SELECT COUNT(DISTINCT ft.fileId) AS c
     FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
     WHERE t.name = ? OR t.name LIKE ? ESCAPE '\\'`,
    norm,
    escapeLike(norm) + "/%",
  );
  const taggedFiles = Number(tagRow?.c ?? 0);
  const folderMatches = await countFolderRuleMatches(folders);

  return { taggedFiles, folderMatches };
}

/** Incrementally patch a fresh tag-tree cache for exact per-file tag diffs so
 *  rapid tagging doesn't trigger a full recursive-CTE FileTag scan on every
 *  browse.tagTree refetch. Falls back to invalidation when no fresh cache exists. */
function applyChangesToTreeCache(changes: TagChange[]) {
  const cached = tagTreeState.cache;
  if (!cached || tagTreeState.pending || Date.now() - cached.checkedAt >= TREE_STAMP_INTERVAL) {
    invalidateTreeCache();
    return;
  }
  const deltas = new Map<string, number>();
  for (const c of changes) {
    const beforePrefixes = new Set(c.before.flatMap((n) => ancestors(n)));
    const afterPrefixes = new Set(c.after.flatMap((n) => ancestors(n)));
    for (const p of afterPrefixes) {
      if (!beforePrefixes.has(p)) deltas.set(p, (deltas.get(p) ?? 0) + 1);
    }
    for (const p of beforePrefixes) {
      if (!afterPrefixes.has(p)) deltas.set(p, (deltas.get(p) ?? 0) - 1);
    }
  }
  if (deltas.size === 0) return;
  const counts = new Map(cached.data.map((n) => [n.name, n.count]));
  for (const [name, delta] of deltas) {
    const next = (counts.get(name) ?? 0) + delta;
    if (next > 0) counts.set(name, next);
    else counts.delete(name);
  }
  const data = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  tagTreeState.generation++;
  // Leave stamp empty so active bursts serve in O(1) for TREE_STAMP_INTERVAL
  // and self-heal against SQLite on the next idle stamp check.
  tagTreeState.cache = { stamp: "", checkedAt: Date.now(), data };
}

export function invalidateTreeCache() {
  tagTreeState.cache = null;
  tagTreeState.pending = null;
  tagTreeState.generation++;
}

const REDUNDANT_PARENT_CTE = `
  WITH RECURSIVE anc(childId, prefix, rest) AS (
    SELECT id, '', name FROM Tag
    UNION ALL
    SELECT childId,
      CASE WHEN prefix = '' THEN substr(rest, 1, instr(rest || '/', '/') - 1)
           ELSE prefix || '/' || substr(rest, 1, instr(rest || '/', '/') - 1) END,
      CASE WHEN instr(rest, '/') = 0 THEN '' ELSE substr(rest, instr(rest, '/') + 1) END
    FROM anc WHERE rest <> ''
  ),
  pairs(parentId, childId) AS (
    SELECT DISTINCT p.id, a.childId
    FROM anc a
    JOIN Tag p ON p.name = a.prefix
    WHERE a.prefix <> '' AND p.id <> a.childId
  ),
  redundant(fileId, tagId) AS (
    SELECT DISTINCT ft.fileId, ft.tagId
    FROM (SELECT DISTINCT parentId FROM pairs) par
    JOIN FileTag ft ON ft.tagId = par.parentId
    JOIN pairs p ON p.parentId = ft.tagId
    JOIN FileTag ft2 ON ft2.fileId = ft.fileId AND ft2.tagId = p.childId
  )
`;

/** Count FileTag links where a file carries both a parent tag and one of its
 *  more specific descendants. */
export async function countRedundantParentTags(): Promise<{ links: number; files: number }> {
  const rows = await db.$queryRawUnsafe<{ links: bigint | number; files: bigint | number }[]>(
    `${REDUNDANT_PARENT_CTE}
     SELECT COUNT(*) AS links, COUNT(DISTINCT fileId) AS files FROM redundant`,
  );
  const r = rows[0];
  return { links: Number(r?.links ?? 0), files: Number(r?.files ?? 0) };
}

/** Delete every FileTag link whose file already carries a more specific child
 *  tag (e.g. drops `a/b` on a file that also has `a/b/c`). */
export async function clearRedundantParentTags(): Promise<{ removed: number; files: number }> {
  const result = await db.$transaction(async (tx) => {
    const rows = await tx.$queryRawUnsafe<{ fileId: number | bigint; tagId: bigint | number; name: string }[]>(
      `${REDUNDANT_PARENT_CTE}
       SELECT r.fileId AS fileId, r.tagId AS tagId, t.name AS name
       FROM redundant r JOIN Tag t ON t.id = r.tagId`,
    );
    if (rows.length === 0) return { removed: 0, files: 0, affectedTags: [] as string[] };

    const byTag = new Map<number, number[]>();
    const files = new Set<number>();
    const tagNames = new Set<string>();
    for (const r of rows) {
      const fid = Number(r.fileId);
      const tid = Number(r.tagId);
      const list = byTag.get(tid);
      if (list) list.push(fid);
      else byTag.set(tid, [fid]);
      files.add(fid);
      tagNames.add(r.name);
    }

    for (const [tid, fileIds] of byTag) {
      for (let i = 0; i < fileIds.length; i += 400) {
        const batch = fileIds.slice(i, i + 400);
        await tx.$executeRawUnsafe(
          `DELETE FROM FileTag WHERE tagId = ? AND fileId IN (${batch.map(() => "?").join(",")})`,
          tid,
          ...batch,
        );
      }
    }

    const affectedTags = [...new Set([...tagNames].flatMap((n) => ancestors(n)))];
    await invalidateTagVectorsInTx(tx, affectedTags);
    return { removed: rows.length, files: files.size, affectedTags };
  });

  if (result.removed > 0) {
    invalidateTreeCache();
    finishTagVectorInvalidation(result.affectedTags);
  }
  return { removed: result.removed, files: result.files };
}

async function findHardExclusivityConflicts(
  tx: { $queryRawUnsafe: typeof db.$queryRawUnsafe },
): Promise<{ links: { fileId: number; tagId: number; name: string }[]; files: number }> {
  const hardRules = (getRules().exclusivities ?? []).filter(
    (r) => r.mode === "hard" && r.tags.length >= 2,
  );
  if (hardRules.length === 0) return { links: [], files: 0 };

  const allTags = await tx.$queryRawUnsafe<{ id: bigint | number; name: string }[]>(
    `SELECT id, name FROM Tag`,
  );
  if (allTags.length === 0) return { links: [], files: 0 };

  const tagNameById = new Map<number, string>();
  const normalizedTags: { id: number; name: string }[] = [];
  for (const t of allTags) {
    const id = Number(t.id);
    const norm = normalize(t.name);
    tagNameById.set(id, norm);
    normalizedTags.push({ id, name: norm });
  }

  const seen = new Set<string>();
  const links: { fileId: number; tagId: number; name: string }[] = [];
  const files = new Set<number>();

  for (const rule of hardRules) {
    const memberPairs: [number, number][] = [];
    const matchedMembers = new Set<number>();
    for (const t of normalizedTags) {
      for (let mIdx = 0; mIdx < rule.tags.length; mIdx++) {
        if (isUnder(t.name, rule.tags[mIdx]!)) {
          memberPairs.push([t.id, mIdx]);
          matchedMembers.add(mIdx);
          break;
        }
      }
    }
    if (matchedMembers.size < 2) continue;

    const rows = await tx.$queryRawUnsafe<{ fileId: number | bigint; tagId: bigint | number }[]>(
      `WITH members(tagId, mIdx) AS (
         SELECT CAST(json_extract(value, '$[0]') AS INTEGER),
                CAST(json_extract(value, '$[1]') AS INTEGER)
         FROM json_each(?)
       ),
       conflicts(fileId) AS (
         SELECT ft.fileId
         FROM FileTag ft
         JOIN members m ON m.tagId = ft.tagId
         GROUP BY ft.fileId
         HAVING COUNT(DISTINCT m.mIdx) >= 2
       )
       SELECT ft.fileId AS fileId, ft.tagId AS tagId
       FROM conflicts c
       JOIN FileTag ft ON ft.fileId = c.fileId
       JOIN members m ON m.tagId = ft.tagId`,
      JSON.stringify(memberPairs),
    );
    for (const r of rows) {
      const fid = Number(r.fileId);
      const tid = Number(r.tagId);
      const key = `${fid}\0${tid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      files.add(fid);
      links.push({ fileId: fid, tagId: tid, name: tagNameById.get(tid) ?? "" });
    }
  }
  return { links, files: files.size };
}

/** Count FileTag links where a file carries tags from two or more members of the
 *  same hard mutual-exclusivity rule. */
export async function countHardExclusivityConflicts(): Promise<{ links: number; files: number }> {
  const { links, files } = await findHardExclusivityConflicts(db);
  return { links: links.length, files };
}

/** Remove all conflicting FileTag links from every file violating a hard
 *  mutual-exclusivity rule (so the user can re-tag cleanly without guessing). */
export async function clearHardExclusivityConflicts(): Promise<{ removed: number; files: number }> {
  const result = await db.$transaction(async (tx) => {
    const { links, files } = await findHardExclusivityConflicts(tx);
    if (links.length === 0) return { removed: 0, files: 0, affectedTags: [] as string[] };

    const byTag = new Map<number, number[]>();
    const tagNames = new Set<string>();
    for (const r of links) {
      const list = byTag.get(r.tagId);
      if (list) list.push(r.fileId);
      else byTag.set(r.tagId, [r.fileId]);
      if (r.name) tagNames.add(r.name);
    }

    for (const [tid, fileIds] of byTag) {
      for (let i = 0; i < fileIds.length; i += 400) {
        const batch = fileIds.slice(i, i + 400);
        await tx.$executeRawUnsafe(
          `DELETE FROM FileTag WHERE tagId = ? AND fileId IN (${batch.map(() => "?").join(",")})`,
          tid,
          ...batch,
        );
      }
    }

    await pruneUnusedTags(tx, tagNames);
    const affectedTags = [...new Set([...tagNames].flatMap((n) => ancestors(n)))];
    await invalidateTagVectorsInTx(tx, affectedTags);
    return { removed: links.length, files, affectedTags };
  });

  if (result.removed > 0) {
    invalidateTreeCache();
    finishTagVectorInvalidation(result.affectedTags);
  }
  return { removed: result.removed, files: result.files };
}

export { getOrCreateTag };
