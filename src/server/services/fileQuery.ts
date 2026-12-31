import "server-only";
import { z } from "zod";
import { db } from "refr/server/db";
import type { TimelineBucket } from "refr/lib/timeline";
import * as config from "./config";
import { currentModelId } from "./ml";
import { matchColorsInMemory, rankColorsInMemory } from "./colors";
import { getRules } from "./tagRules";
import { resolveAlias } from "refr/lib/tag-rules";
import {
  escapeLike,
  fpUnderSql,
  SUMMARY_COLS,
  VISIBLE_SQL,
  buildListQuery,
  nextCursorFor,
  PAGE_SIZE,
  pathUnderSql,
  tokenToColorGroup,
  tokensToWhere,
  type ColorFilter,
  type ColorRank,
  type FileSummary,
  type ListResult,
  type Sort,
  type Token,
} from "./search";

type Sql = { text: string; params: unknown[] };

export const timelineMonthSchema = z.object({
  year: z.number().int().min(1).max(9999),
  month: z.number().int().min(1).max(12),
});

/** undefined = unrestricted; [] = no enabled libraries. */
export function libraryRootsWhere(roots?: string[]): Sql | undefined {
  if (roots === undefined) return undefined;
  if (roots.length === 0) return { text: "1=0", params: [] };
  const parts = roots.map((r) => pathUnderSql(r, { self: false }));
  return { text: `(${parts.map((p) => p.text).join(" OR ")})`, params: parts.flatMap((p) => p.params) };
}

/** Files carrying none of `tags` (or any tag beneath them).
 *  Materializes excluded fileIds once via Tag_name_idx + FileTag_tagId_fileId_idx
 *  instead of running a correlated join per File row. */
export function withoutTagsWhere(tags: string[]): Sql | undefined {
  if (tags.length === 0) return undefined;
  return {
    text: `f.id NOT IN (SELECT ft.fileId FROM FileTag ft JOIN Tag t ON t.id = ft.tagId WHERE ${tags
      .map(() => "t.name = ? OR t.name LIKE ? ESCAPE '\\'")
      .join(" OR ")})`,
    params: tags.flatMap((t) => [t, escapeLike(t) + "/%"]),
  };
}

/** The unfiltered main timeline (Settings → Timeline): files with a path inside
 *  a library and outside every excluded folder, carrying no excluded tag.
 *  Tag-rule aliases apply to excluded tags. undefined = unrestricted. */
export function mainTimelineWhere(): Sql | undefined {
  const roots = config.libraryRoots();
  const excluded = config.timelineExcludedPaths();
  const rules = getRules();
  const tags = [...new Set(config.get().timelineExclude.tags.map((t) => resolveAlias(rules, t)))];
  const parts: Sql[] = [];
  if (roots.length > 0 || excluded.length > 0) {
    // one FilePath must satisfy both, so a copy outside the excluded folders keeps the file
    const inside = roots.length > 0 ? orSql(roots.map((r) => fpUnderSql(r, { self: false }))) : { text: "1=1", params: [] };
    const outside = excluded.length > 0 ? orSql(excluded.map((p) => fpUnderSql(p))) : { text: "0=1", params: [] };
    parts.push({
      text: `EXISTS (SELECT 1 FROM FilePath fp WHERE fp.fileId = f.id AND ${inside.text} AND NOT ${outside.text})`,
      params: [...inside.params, ...outside.params],
    });
  }
  const noTags = withoutTagsWhere(tags);
  if (noTags) parts.push(noTags);
  if (parts.length === 0) return undefined;
  return { text: parts.map((p) => `(${p.text})`).join(" AND "), params: parts.flatMap((p) => p.params) };
}

function orSql(parts: Sql[]): Sql {
  return { text: `(${parts.map((p) => p.text).join(" OR ")})`, params: parts.flatMap((p) => p.params) };
}

/** Resolve tokens to SQL WHERE, pre-evaluating any residual color: tokens (e.g. mixed `~color ~tag` ORs)
 *  against the in-memory color index so packed FileColor BLOBs never need SQL float scanning.
 *  When `timelineFilter` is true, also ANDs `mainTimelineWhere()` (Settings → Timeline exclusions). */
export async function resolveTokensWhere(
  tokens: Token[],
  opts?: { model?: string; timelineFilter?: boolean },
): Promise<Sql> {
  const colorTokens = tokens.filter((t) => tokenToColorGroup(t) !== null);
  let base: Sql;
  if (colorTokens.length === 0) {
    base = tokensToWhere(tokens, opts);
  } else {
    const resolvedColors = new Map<Token, number[]>();
    for (const t of colorTokens) {
      const g = tokenToColorGroup(t)!;
      const m = await matchColorsInMemory({ andGroups: [g], orGroups: [], notGroups: [] });
      resolvedColors.set(t, m.intIds);
    }
    base = tokensToWhere(tokens, { ...opts, resolvedColors });
  }
  if (!opts?.timelineFilter) return base;
  const timeline = mainTimelineWhere();
  if (!timeline) return base;
  return {
    text: `(${base.text}) AND (${timeline.text})`,
    params: [...base.params, ...timeline.params],
  };
}

/** Is there any row (matching `where`) newer than (mtime, id)? Drives
 *  hasPreviousPage so scrolling up stops at the newest file. */
async function existsNewer(where: Sql | undefined, mtime: number, intId: number): Promise<boolean> {
  const rows = await db.$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM File f WHERE ${where?.text ?? "1=1"}
     AND (f.mtime, f.id) > (?, ?) LIMIT 1`,
    ...(where?.params ?? []),
    mtime,
    intId,
  );
  return rows.length > 0;
}

type RawSummaryRow = Omit<FileSummary, "mtime" | "favorite" | "animated"> & {
  _intId: number | bigint;
  mtime: number | bigint | Date;
  favorite: number | bigint;
  animated: number | bigint;
};

/** Attach sorted tag names to a batch of file summaries using their internal integer IDs. */
async function attachTags(rows: readonly { _intId: number; summary: FileSummary }[]): Promise<FileSummary[]> {
  if (rows.length === 0) return [];
  const byFile = new Map<number, string[]>();
  const CHUNK = 500;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const ids = rows.slice(i, i + CHUNK).map((r) => r._intId);
    const tagRows = await db.$queryRawUnsafe<{ fileId: number | bigint; name: string }[]>(
      `SELECT ft.fileId AS fileId, t.name AS name
       FROM FileTag ft
       JOIN Tag t ON t.id = ft.tagId
       WHERE ft.fileId IN (${ids.map(() => "?").join(",")})
       ORDER BY t.name ASC`,
      ...ids,
    );
    for (const r of tagRows) {
      const fid = Number(r.fileId);
      const list = byFile.get(fid);
      if (list) list.push(r.name);
      else byFile.set(fid, [r.name]);
    }
  }
  return rows.map(({ _intId, summary }) => ({ ...summary, tags: byFile.get(_intId) ?? [] }));
}

function toSummaryPair(r: RawSummaryRow): { _intId: number; summary: FileSummary } {
  return {
    _intId: Number(r._intId),
    summary: {
      id: r.id,
      mediaType: r.mediaType,
      width: r.width,
      height: r.height,
      duration: r.duration,
      mtime: toMs(r.mtime),
      favorite: Boolean(r.favorite),
      animated: Boolean(r.animated),
    },
  };
}

const COLOR_PREFILTER_LIMIT = 20_000;
const COLOR_JSON_IN_LIMIT = 20_000;

function toMs(v: number | bigint | Date | undefined): number {
  return v === undefined ? 0 : typeof v === "object" ? v.getTime() : Number(v);
}

function combineColorJsonWhere(base: Sql, mode: "include" | "exclude", intIds: number[]): Sql {
  const op = mode === "include" ? "IN" : "NOT IN";
  return {
    text: `(${base.text}) AND f.id ${op} (SELECT value FROM json_each(?))`,
    params: [...base.params, JSON.stringify(intIds)],
  };
}

/** Fast path for color-similarity sort: scores all indexed swatches in RAM
 *  (Float32Array + 64-bit OKLab cell mask) and only hits SQLite for hidden duplicates /
 *  optional extra non-color filters plus the final page's FileSummary rows. */
async function executeColorRankedList(input: {
  where?: Sql;
  /** `null` = caller verified no non-color filters exist beyond VISIBLE_SQL;
   *  `Sql` = extra non-color SQL filter; `undefined` = fall back to filtering by `input.where`. */
  nonColorWhere?: Sql | null;
  cursor?: string | null;
  limit: number;
  colorRank: ColorRank;
}): Promise<ListResult> {
  const rawOffset = input.cursor ? Number(input.cursor) : 0;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
  const need = offset + input.limit + 1;

  // Case 1: Pure color/palette search (including -color: / ~color:; no extra tag/path filters).
  if (input.nonColorWhere === null) {
    const hiddenRows = await db.$queryRawUnsafe<{ hash: string }[]>(
      `SELECT f.hash FROM FileMeta m JOIN File f ON f.id = m.fileId WHERE m.duplicateOf IS NOT NULL`,
    );
    const excludeIds = hiddenRows.length > 0 ? new Set(hiddenRows.map((r) => r.hash)) : undefined;
    const ranked = await rankColorsInMemory({
      rankColors: input.colorRank.colors,
      rankRadius: input.colorRank.radius,
      groups: input.colorRank.groups,
      filter: input.colorRank.filter,
      excludeIds,
      topK: need,
    });
    const slice = ranked.slice(offset, offset + input.limit + 1);
    const hasMore = slice.length > input.limit;
    const pageIds = slice.slice(0, input.limit);
    const items = await listByOrderedIds(pageIds);
    return {
      items,
      nextCursor: hasMore ? String(offset + items.length) : null,
      prevCursor: null,
    };
  }

  // Case 2: Combined with tags, paths, metadata filters, or direct caller passing `where`.
  const filterWhere = input.nonColorWhere ?? input.where;
  if (!filterWhere) {
    const ranked = await rankColorsInMemory({
      rankColors: input.colorRank.colors,
      rankRadius: input.colorRank.radius,
      groups: input.colorRank.groups,
      filter: input.colorRank.filter,
      topK: need,
    });
    const slice = ranked.slice(offset, offset + input.limit + 1);
    const hasMore = slice.length > input.limit;
    const items = await listByOrderedIds(slice.slice(0, input.limit));
    return {
      items,
      nextCursor: hasMore ? String(offset + items.length) : null,
      prevCursor: null,
    };
  }

  // Probe the non-color SQL filter first: for selective filters (tags, folders, favs, dates)
  // this returns all matching hashes in ONE query, and color ranking only inspects those files.
  const probeRows = await db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT f.hash AS id FROM File f WHERE ${filterWhere.text} LIMIT ?`,
    ...filterWhere.params,
    COLOR_PREFILTER_LIMIT + 1,
  );
  if (probeRows.length === 0) {
    return { items: [], nextCursor: null, prevCursor: null };
  }
  if (probeRows.length <= COLOR_PREFILTER_LIMIT) {
    const includeIds = new Set(probeRows.map((r) => r.id));
    const ranked = await rankColorsInMemory({
      rankColors: input.colorRank.colors,
      rankRadius: input.colorRank.radius,
      groups: input.colorRank.groups,
      filter: input.colorRank.filter,
      includeIds,
      topK: need,
    });
    const slice = ranked.slice(offset, offset + input.limit + 1);
    const hasMore = slice.length > input.limit;
    const items = await listByOrderedIds(slice.slice(0, input.limit));
    return {
      items,
      nextCursor: hasMore ? String(offset + items.length) : null,
      prevCursor: null,
    };
  }

  // Broad non-color filter (>20k files, e.g. filetype:image): progressively widen topK
  // so common matches finish in a single fast heap + 1-2 json_each batches.
  const passed: string[] = [];
  let checked = 0;
  let k: number | undefined = Math.max(need * 4, 2000);
  const BATCH = 1000;

  for (;;) {
    const candidates = await rankColorsInMemory({
      rankColors: input.colorRank.colors,
      rankRadius: input.colorRank.radius,
      groups: input.colorRank.groups,
      filter: input.colorRank.filter,
      topK: k,
    });
    for (let i = checked; i < candidates.length && passed.length < need; i += BATCH) {
      const chunk = candidates.slice(i, i + BATCH);
      const rows = await db.$queryRawUnsafe<{ id: string }[]>(
        `SELECT f.hash AS id FROM json_each(?) j CROSS JOIN File f ON f.hash = j.value WHERE (${filterWhere.text})`,
        JSON.stringify(chunk),
        ...filterWhere.params,
      );
      if (rows.length === 0) continue;
      const allowed = new Set(rows.map((r) => r.id));
      for (const id of chunk) {
        if (!allowed.has(id)) continue;
        passed.push(id);
        if (passed.length >= need) break;
      }
    }
    checked = candidates.length;
    if (passed.length >= need || k === undefined || candidates.length < k) break;
    k = k < 16_000 ? k * 4 : undefined;
  }

  const slice = passed.slice(offset, offset + input.limit + 1);
  const hasMore = slice.length > input.limit;
  const pageIds = slice.slice(0, input.limit);
  const items = await listByOrderedIds(pageIds);
  return {
    items,
    nextCursor: hasMore ? String(offset + items.length) : null,
    prevCursor: null,
  };
}

/** Stream `File` in keyset `(mtime, id)` order and filter by a large in-memory integer color set. */
async function executeDateStreamedColorList(input: {
  baseWhere: Sql;
  mode: "include" | "exclude";
  intIdSet: ReadonlySet<number>;
  cursor?: string | null;
  limit: number;
}): Promise<ListResult> {
  const cursor = input.cursor ?? null;
  const backward = cursor?.startsWith("^") ?? false;
  const seek = cursor?.startsWith("!") ?? false;
  const raw = cursor ? cursor.replace(/^[!^]/, "") : null;

  let curMtime: number | null = null;
  let curId: number | null = null;
  if (raw) {
    const [m, idPart] = raw.split("|");
    curMtime = Number(m);
    if (!idPart) {
      curId = 0;
    } else if (/^\d+$/.test(idPart)) {
      curId = Number(idPart);
    } else {
      const r = await db.file.findUnique({ where: { hash: idPart }, select: { id: true } });
      curId = r?.id ?? 0;
    }
  }

  const matches = (id: number) => (input.mode === "include" ? input.intIdSet.has(id) : !input.intIdSet.has(id));
  const collected: { id: number; hash: string; mtime: number }[] = [];
  const need = input.limit + 1;
  const CHUNK = 2000;

  for (;;) {
    let text = `SELECT f.id, f.hash, f.mtime FROM File f WHERE (${input.baseWhere.text})`;
    const params: unknown[] = [...input.baseWhere.params];
    if (curMtime !== null && curId !== null) {
      text += backward ? ` AND (f.mtime, f.id) > (?, ?)` : ` AND (f.mtime, f.id) < (?, ?)`;
      params.push(curMtime, curId);
    }
    text += backward
      ? ` ORDER BY f.mtime ASC, f.id ASC LIMIT ?`
      : ` ORDER BY f.mtime DESC, f.id DESC LIMIT ?`;
    params.push(CHUNK);

    const rows = await db.$queryRawUnsafe<{ id: number | bigint; hash: string; mtime: number | bigint | Date }[]>(text, ...params);
    if (rows.length === 0) break;
    for (const r of rows) {
      const iid = Number(r.id);
      if (!matches(iid)) continue;
      collected.push({ id: iid, hash: r.hash, mtime: toMs(r.mtime) });
      if (collected.length >= need) break;
    }
    if (collected.length >= need || rows.length < CHUNK) break;
    const last = rows[rows.length - 1]!;
    curMtime = toMs(last.mtime);
    curId = Number(last.id);
  }

  const hasMore = collected.length > input.limit;
  const page = collected.slice(0, input.limit);
  if (backward) page.reverse();

  const items = await listByOrderedIds(page.map((r) => r.hash));

  let nextCursor: string | null = null;
  if (!backward && hasMore && page.length > 0) {
    const last = page[page.length - 1]!;
    nextCursor = `${last.mtime}|${last.id}`;
  }

  let prevCursor: string | null = null;
  if ((backward || seek) && page.length > 0) {
    const first = page[0]!;
    let checkM = first.mtime;
    let checkId = first.id;
    let hasNewer = false;
    for (;;) {
      const rows = await db.$queryRawUnsafe<{ id: number | bigint; mtime: number | bigint | Date }[]>(
        `SELECT f.id, f.mtime FROM File f WHERE (${input.baseWhere.text}) AND (f.mtime, f.id) > (?, ?)
         ORDER BY f.mtime ASC, f.id ASC LIMIT ?`,
        ...input.baseWhere.params,
        checkM,
        checkId,
        CHUNK,
      );
      if (rows.length === 0) break;
      if (rows.some((r) => matches(Number(r.id)))) {
        hasNewer = true;
        break;
      }
      if (rows.length < CHUNK) break;
      const last = rows[rows.length - 1]!;
      checkM = toMs(last.mtime);
      checkId = Number(last.id);
    }
    if (hasNewer) prevCursor = `^${first.mtime}|${first.id}`;
  }

  return { items, nextCursor, prevCursor };
}

/** Fast path for non-similarity sorts (date/name/size/random) when color filters are present. */
async function executeColorFilteredList(input: {
  nonColorWhere?: Sql | null;
  colorFilter: ColorFilter;
  sort: Sort;
  cursor?: string | null;
  limit: number;
  clusterId?: number;
}): Promise<ListResult> {
  const colorMatch = await matchColorsInMemory(input.colorFilter);
  if (colorMatch.mode === "include" && colorMatch.intIds.length === 0) {
    return { items: [], nextCursor: null, prevCursor: null };
  }
  const baseWhere = input.nonColorWhere ?? VISIBLE_SQL;
  if (colorMatch.mode === "exclude" && colorMatch.intIds.length === 0) {
    return executeSqlList({
      where: baseWhere,
      sort: input.sort,
      cursor: input.cursor,
      limit: input.limit,
      clusterId: input.clusterId,
    });
  }
  if (
    colorMatch.intIds.length > COLOR_JSON_IN_LIMIT &&
    (input.sort === "date" || (input.sort === "similarity" && !(input.clusterId && input.clusterId > 0)))
  ) {
    return executeDateStreamedColorList({
      baseWhere,
      mode: colorMatch.mode,
      intIdSet: new Set(colorMatch.intIds),
      cursor: input.cursor,
      limit: input.limit,
    });
  }
  return executeSqlList({
    where: combineColorJsonWhere(baseWhere, colorMatch.mode, colorMatch.intIds),
    sort: input.sort,
    cursor: input.cursor,
    limit: input.limit,
    clusterId: input.clusterId,
  });
}

async function executeSqlList(input: {
  where?: Sql;
  sort: Sort;
  cursor?: string | null;
  limit: number;
  clusterId?: number;
  colorRank?: ColorRank;
}): Promise<ListResult> {
  const limit = input.limit;
  const cursor = input.cursor ?? null;
  const backward = cursor?.startsWith("^") ?? false;
  const seek = cursor?.startsWith("!") ?? false;
  const q = buildListQuery(input);
  const rawRows = await db.$queryRawUnsafe<RawSummaryRow[]>(q.text, ...q.params);

  // backward pages are fetched ASC (nearest newer first) then flipped to DESC
  const hasMore = rawRows.length > limit;
  // Drop the lookahead BEFORE reversing; otherwise every backward page skips a file.
  const page = rawRows.slice(0, limit);
  if (backward) page.reverse();
  const items: FileSummary[] = await attachTags(page.map(toSummaryPair));

  // nextCursor (older) only for forward pages; a backward page's "more" is newer
  let nextCursor: string | null = null;
  if (!backward && hasMore) {
    nextCursor = nextCursorFor(
      input.sort,
      items,
      cursor,
      page.map((r) => ({ mtime: new Date(toMs(r.mtime)), _intId: Number(r._intId) })),
      input.clusterId,
      !!input.colorRank,
    );
  }

  // prevCursor (newer) for the first page of a seek/backward chain
  let prevCursor: string | null = null;
  if ((backward || seek) && input.sort === "date" && page.length > 0) {
    const first = page[0]!;
    const firstMs = toMs(first.mtime);
    const firstIntId = Number(first._intId);
    if (await existsNewer(input.where, firstMs, firstIntId)) {
      prevCursor = `^${firstMs}|${firstIntId}`;
    }
  }

  return { items, nextCursor, prevCursor };
}

/** Execute the shared list query (§9.4) against the DB. */
export async function executeList(input: {
  where?: Sql;
  nonColorWhere?: Sql | null;
  colorFilter?: ColorFilter;
  sort: Sort;
  cursor?: string | null;
  limit?: number;
  clusterId?: number;
  colorRank?: ColorRank;
}): Promise<ListResult> {
  const limit = input.limit ?? PAGE_SIZE;
  if (input.sort === "similarity" && input.colorRank && input.colorRank.colors.length > 0) {
    return executeColorRankedList({
      where: input.where,
      nonColorWhere: input.nonColorWhere,
      cursor: input.cursor,
      limit,
      colorRank: input.colorRank,
    });
  }
  if (input.colorFilter) {
    return executeColorFilteredList({
      nonColorWhere: input.nonColorWhere,
      colorFilter: input.colorFilter,
      sort: input.sort,
      cursor: input.cursor,
      limit,
      clusterId: input.clusterId,
    });
  }
  return executeSqlList({
    where: input.where,
    sort: input.sort,
    cursor: input.cursor,
    limit,
    clusterId: input.clusterId,
    colorRank: input.colorRank,
  });
}

/** Load a complete visible month; the client virtualizes its rows, not its data. */
export async function timelineMonth(
  where: Sql | undefined,
  month: z.infer<typeof timelineMonthSchema>,
  colorOpts?: { colorFilter?: ColorFilter; nonColorWhere?: Sql | null },
): Promise<ListResult> {
  const start = new Date(0);
  start.setFullYear(month.year, month.month - 1, 1);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setMonth(end.getMonth() + 1);

  if (colorOpts?.colorFilter) {
    const colorMatch = await matchColorsInMemory(colorOpts.colorFilter);
    if (colorMatch.mode === "include" && colorMatch.intIds.length === 0) {
      return { items: [], nextCursor: null, prevCursor: null };
    }
    const baseWhere = colorOpts.nonColorWhere ?? VISIBLE_SQL;
    const rows = await db.$queryRawUnsafe<RawSummaryRow[]>(
      `SELECT ${SUMMARY_COLS} FROM File f
       WHERE (${baseWhere.text}) AND f.mtime >= ? AND f.mtime < ?
       ORDER BY f.mtime DESC, f.id DESC`,
      ...baseWhere.params, start.getTime(), end.getTime(),
    );
    const idSet = colorMatch.intIds.length > 0 ? new Set(colorMatch.intIds) : null;
    const filtered = idSet
      ? rows.filter((r) => (colorMatch.mode === "include" ? idSet.has(Number(r._intId)) : !idSet.has(Number(r._intId))))
      : rows;
    const items = await attachTags(filtered.map(toSummaryPair));
    return { items, nextCursor: null, prevCursor: null };
  }

  const rows = await db.$queryRawUnsafe<RawSummaryRow[]>(
    `SELECT ${SUMMARY_COLS} FROM File f
     WHERE (${where?.text ?? "1=1"}) AND f.mtime >= ? AND f.mtime < ?
     ORDER BY f.mtime DESC, f.id DESC`,
    ...(where?.params ?? []), start.getTime(), end.getTime(),
  );
  // ponytail: whole-month metadata, like Immich; page within a month if a single month exhausts memory.
  const items = await attachTags(rows.map(toSummaryPair));
  return {
    items,
    nextCursor: null, prevCursor: null,
  };
}

/**
 * Month buckets for the timeline scrubber: one row per local calendar month
 * (newest first) with a file count and mtime range. `roots` limits the result
 * to files under those library roots (timeline-enabled libraries). mtime is
 * stored by Prisma as integer ms; `unixepoch` wants seconds.
 */
export async function timelineBuckets(
  where?: Sql,
  roots?: string[],
  colorOpts?: { colorFilter?: ColorFilter; nonColorWhere?: Sql | null },
): Promise<TimelineBucket[]> {
  if (colorOpts?.colorFilter) {
    const colorMatch = await matchColorsInMemory(colorOpts.colorFilter);
    if (colorMatch.mode === "include" && colorMatch.intIds.length === 0) return [];
    const baseWhere = colorOpts.nonColorWhere ?? VISIBLE_SQL;
    if (colorMatch.mode === "exclude" && colorMatch.intIds.length === 0) {
      return timelineBuckets(baseWhere, roots);
    }
    if (colorMatch.intIds.length > COLOR_JSON_IN_LIMIT && colorOpts.nonColorWhere) {
      // Selective non-color filter + broad color match: probe non-color rows and bucket in RAM.
      const clauses = [baseWhere.text];
      const params: unknown[] = [...baseWhere.params];
      const libraries = libraryRootsWhere(roots);
      if (libraries) {
        clauses.push(libraries.text);
        params.push(...libraries.params);
      }
      const probe = await db.$queryRawUnsafe<{ id: number | bigint; mtime: number | bigint | Date }[]>(
        `SELECT f.id, f.mtime FROM File f WHERE ${clauses.join(" AND ")} LIMIT ?`,
        ...params,
        COLOR_PREFILTER_LIMIT + 1,
      );
      if (probe.length <= COLOR_PREFILTER_LIMIT) {
        const idSet = new Set(colorMatch.intIds);
        const byMonth = new Map<string, TimelineBucket>();
        for (const r of probe) {
          const iid = Number(r.id);
          if (colorMatch.mode === "include" ? !idSet.has(iid) : idSet.has(iid)) continue;
          const ms = toMs(r.mtime);
          const d = new Date(ms);
          const year = d.getFullYear();
          const month = d.getMonth() + 1;
          const key = `${year}-${month}`;
          const existing = byMonth.get(key);
          if (existing) {
            existing.count++;
            if (ms < existing.minMtime) existing.minMtime = ms;
            if (ms > existing.maxMtime) existing.maxMtime = ms;
          } else {
            byMonth.set(key, { year, month, count: 1, minMtime: ms, maxMtime: ms });
          }
        }
        return [...byMonth.values()].sort((a, b) => b.maxMtime - a.maxMtime);
      }
    }
    return timelineBuckets(combineColorJsonWhere(baseWhere, colorMatch.mode, colorMatch.intIds), roots);
  }

  const clauses = [where?.text ?? "1=1"];
  const params: unknown[] = [...(where?.params ?? [])];
  const libraries = libraryRootsWhere(roots);
  if (libraries) {
    clauses.push(libraries.text);
    params.push(...libraries.params);
  }
  const rows = await db.$queryRawUnsafe<
    { ym: string; count: number | bigint; mn: number | bigint; mx: number | bigint }[]
  >(
    `SELECT strftime('%Y-%m', f.mtime / 1000, 'unixepoch', 'localtime') AS ym,
            COUNT(*) AS count, MIN(f.mtime) AS mn, MAX(f.mtime) AS mx
     FROM File f WHERE ${clauses.join(" AND ")}
     GROUP BY ym ORDER BY mx DESC`,
    ...params,
  );
  return rows.map((r) => {
    const [year, month] = r.ym.split("-");
    return {
      year: Number(year),
      month: Number(month),
      count: Number(r.count),
      minMtime: Number(r.mn),
      maxMtime: Number(r.mx),
    };
  });
}

/** WHERE builder helpers used by files.list. */
export function pathPrefixWhere(prefix: string, recursive = false): Sql {
  // folders: by default direct children only — a file belongs to a folder if
  // its path is <prefix>/<name> with no further "/" in <name>. recursive=true
  // matches every descendant path (prefix + "/...")
  return pathUnderSql(prefix, { directOnly: !recursive, self: false });
}

/** WHERE for a browse source: a folder prefix, a tag (and its descendants), or a visual group. */
export function sourceWhere(input: {
  pathPrefix?: string;
  tag?: string;
  clusterId?: number;
  untaggedOnly?: boolean;
  recursive?: boolean;
}): Sql | undefined {
  const recursive = input.recursive ?? true;
  let base: Sql | undefined;
  if (input.pathPrefix !== undefined) {
    base = pathPrefixWhere(input.pathPrefix, recursive);
  } else if (input.tag !== undefined) {
    const tag = input.tag.replace(/[\\%_]/g, (c) => "\\" + c);
    if (recursive) {
      base = {
        text: `f.id IN (SELECT ft.fileId FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
               WHERE t.name = ? OR t.name LIKE ? ESCAPE '\\')`,
        params: [input.tag, tag + "/%"],
      };
    } else {
      base = {
        text: `f.id IN (SELECT ft.fileId FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
               WHERE t.name = ?)`,
        params: [input.tag],
      };
    }
  } else if (input.clusterId !== undefined) {
    if (input.clusterId === -1) {
      const model = currentModelId();
      base = {
        text: `(EXISTS (SELECT 1 FROM FileEmbedding fe WHERE fe.fileId = f.id AND fe.model = ?) AND NOT EXISTS (SELECT 1 FROM VisualClusterMember vcm WHERE vcm.fileId = f.id))`,
        params: [model],
      };
    } else if (input.clusterId > 0) {
      base = {
        text: `f.id IN (SELECT vcm.fileId FROM VisualClusterMember vcm WHERE vcm.clusterId = ?)`,
        params: [input.clusterId],
      };
    } else {
      base = { text: "1=0", params: [] };
    }
  }
  if (input.untaggedOnly) {
    const untagged = `NOT EXISTS (SELECT 1 FROM FileTag ft WHERE ft.fileId = f.id)`;
    const scope = base ?? mainTimelineWhere();
    return scope
      ? { text: `(${scope.text}) AND ${untagged}`, params: scope.params }
      : { text: untagged, params: [] };
  }
  return base;
}

export function idsWhere(ids: string[]): Sql {
  if (ids.length === 0) return { text: "1=0", params: [] };
  return {
    text: `f.hash IN (${ids.map(() => "?").join(",")})`,
    params: ids,
  };
}

/** Explicit ordered ids (queue/similar/color): preserve order, one SQL query per 500 hashes + tags. */
export async function listByOrderedIds(ids: string[]): Promise<FileSummary[]> {
  if (ids.length === 0) return [];
  const CHUNK = 500;
  const byHash = new Map<string, { _intId: number; summary: FileSummary }>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK);
    const rows = await db.$queryRawUnsafe<RawSummaryRow[]>(
      `SELECT ${SUMMARY_COLS} FROM File f WHERE f.hash IN (${slice.map(() => "?").join(",")})`,
      ...slice,
    );
    for (const r of rows) {
      byHash.set(r.id, toSummaryPair(r));
    }
  }
  return attachTags(
    ids.map((h) => byHash.get(h)).filter((r): r is { _intId: number; summary: FileSummary } => r !== undefined),
  );
}

/** Distinct canonical file extensions present in the configured libraries
 *  (or all visible files if no libraries are configured), ordered by frequency. */
export async function listLibraryFiletypes(): Promise<{ ext: string; count: number }[]> {
  const roots = config.libraryRoots();
  const whereParts: string[] = [
    `fp.fileId NOT IN (SELECT m.fileId FROM FileMeta m WHERE m.duplicateOf IS NOT NULL)`,
  ];
  const params: unknown[] = [];
  if (roots.length > 0) {
    const rootConds = roots.map((r) => fpUnderSql(r, { self: false }));
    whereParts.push(`(${rootConds.map((c) => c.text).join(" OR ")})`);
    params.push(...rootConds.flatMap((c) => c.params));
  }
  const rows = await db.$queryRawUnsafe<{ ext: string; count: bigint | number }[]>(
    `SELECT
       CASE
         WHEN lower(fp.path) LIKE '%.jpg' OR lower(fp.path) LIKE '%.jpeg' THEN 'jpg'
         WHEN lower(fp.path) LIKE '%.png' THEN 'png'
         WHEN lower(fp.path) LIKE '%.gif' THEN 'gif'
         WHEN lower(fp.path) LIKE '%.webp' THEN 'webp'
         WHEN lower(fp.path) LIKE '%.avif' THEN 'avif'
         WHEN lower(fp.path) LIKE '%.bmp' THEN 'bmp'
         WHEN lower(fp.path) LIKE '%.tiff' OR lower(fp.path) LIKE '%.tif' THEN 'tiff'
         WHEN lower(fp.path) LIKE '%.svg' THEN 'svg'
         WHEN lower(fp.path) LIKE '%.mp4' THEN 'mp4'
         WHEN lower(fp.path) LIKE '%.webm' THEN 'webm'
         WHEN lower(fp.path) LIKE '%.mkv' THEN 'mkv'
         WHEN lower(fp.path) LIKE '%.mov' THEN 'mov'
         WHEN lower(fp.path) LIKE '%.avi' THEN 'avi'
         ELSE NULL
       END AS ext,
       COUNT(DISTINCT fp.fileId) AS count
     FROM FilePath fp
     WHERE ${whereParts.join(" AND ")}
     GROUP BY ext
     HAVING ext IS NOT NULL
     ORDER BY count DESC, ext ASC`,
    ...params,
  );
  return rows.map((r) => ({ ext: r.ext, count: Number(r.count) }));
}

/** Half-open path range covering every descendant of `dir` — index-friendly,
 *  unlike LIKE ("0" is the character after "/"). */
function descendantRange(dir: string): [string, string] {
  const base = dir.endsWith("/") ? dir.slice(0, -1) : dir;
  return [base + "/", base + "0"];
}

/** Distinct files anywhere under `dir` (recursive, like tag counts). */
export async function folderFileCount(dir: string): Promise<number> {
  const [lo, hi] = descendantRange(dir);
  const rows = await db.$queryRawUnsafe<{ c: bigint | number }[]>(
    `SELECT COUNT(DISTINCT fileId) AS c FROM FilePath WHERE path >= ? AND path < ?`,
    lo,
    hi,
  );
  return Number(rows[0]?.c ?? 0);
}

/** Whether any indexed file lives in a subdirectory beneath `dir`. */
export async function folderHasIndexedSubdir(dir: string): Promise<boolean> {
  const [lo, hi] = descendantRange(dir);
  const start = lo.length + 1;
  const rows = await db.$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM FilePath WHERE path >= ? AND path < ? AND instr(substr(path, ?), '/') > 0 LIMIT 1`,
    lo,
    hi,
    start,
  );
  return rows.length > 0;
}

/** Recursive distinct-file counts AND whether each immediate subfolder contains
 *  any deeper indexed subfolder — one index range scan instead of a query or
 *  filesystem readdir per child. */
export async function subfolderStats(dir: string): Promise<Map<string, { count: number; hasSubdir: boolean }>> {
  const [lo, hi] = descendantRange(dir);
  const start = lo.length + 1; // 1-based offset of the segment after "<dir>/"
  const rows = await db.$queryRawUnsafe<{ seg: string; c: bigint | number; hasSubdir: bigint | number }[]>(
    `SELECT substr(path, ?, instr(substr(path, ?), '/') - 1) AS seg,
            COUNT(DISTINCT fileId) AS c,
            MAX(instr(substr(path, ? + instr(substr(path, ?), '/')), '/') > 0) AS hasSubdir
     FROM FilePath WHERE path >= ? AND path < ? AND instr(substr(path, ?), '/') > 0
     GROUP BY seg`,
    start,
    start,
    start,
    start,
    lo,
    hi,
    start,
  );
  return new Map(rows.map((r) => [r.seg, { count: Number(r.c), hasSubdir: Boolean(r.hasSubdir) }]));
}

/** Recursive distinct-file counts for each immediate subfolder of `dir`, keyed
 *  by subfolder name — one range scan instead of a query per child. */
export async function subfolderFileCounts(dir: string): Promise<Map<string, number>> {
  const stats = await subfolderStats(dir);
  return new Map([...stats].map(([seg, s]) => [seg, s.count]));
}
