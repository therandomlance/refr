import "server-only";
import { db } from "refr/server/db";
import { extractColorFilter, type Token } from "./search";
import { matchColorsInMemory } from "./colors";
import { executeList, listByOrderedIds, resolveTokensWhere } from "./fileQuery";
import * as ml from "./ml";
import { suggestionBlacklistNotice } from "refr/lib/suggestion-blacklist";
import { getCachedSearchImageVector } from "./searchImageCache";

type Hit = { fileId: string; score: number };
type FetchPage = (q: Float32Array, k: number, skip: number) => Promise<Hit[]>;
type FetchFilteredPage = (q: Float32Array, k: number, skip: number, includeIds: string[]) => Promise<Hit[]>;

/** When non-vector filter chips narrow the catalog to at most this many files,
 *  resolve the candidate IDs in one SQL query and pass `includeIds` directly to
 *  the sidecar so we rank the filtered set in a single HTTP roundtrip instead of
 *  streaming through tens of thousands of non-matching hits. */
export const VECTOR_PREFILTER_LIMIT = 60_000;
const MAX_STREAM_BATCH = 16_000;

function parseSkip(raw: string | null | undefined): number {
  const n = raw ? Number(raw) : 0;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

async function resolvePrefilterIds(input: {
  hasSqlFilter: boolean;
  where: { text: string; params: unknown[] };
  colorMatch: { mode: "include" | "exclude"; ids: string[]; intIds: number[] } | null;
  colorSet: ReadonlySet<string> | null;
  excludeId: string | null;
  limit: number;
}): Promise<string[] | null> {
  const { hasSqlFilter, where, colorMatch, colorSet, excludeId, limit } = input;

  // Color-only include filter (or combined with SQL when the color set is already selective):
  // filter the color integer IDs via CROSS JOIN json_each directly against File.id PK.
  if (colorMatch?.mode === "include" && colorMatch.intIds.length <= limit) {
    const rows = await db.$queryRawUnsafe<{ id: string }[]>(
      `SELECT f.hash AS id FROM json_each(?) j CROSS JOIN File f ON f.id = j.value WHERE (${where.text})`,
      JSON.stringify(colorMatch.intIds),
      ...where.params,
    );
    return excludeId ? rows.map((r) => r.id).filter((id) => id !== excludeId) : rows.map((r) => r.id);
  }

  if (!hasSqlFilter) return null;

  const probeRows = await db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT f.hash AS id FROM File f WHERE ${where.text} LIMIT ?`,
    ...where.params,
    limit + 1,
  );
  if (probeRows.length > limit) return null;

  const ids: string[] = [];
  for (const r of probeRows) {
    if (excludeId && r.id === excludeId) continue;
    if (colorSet) {
      const inColor = colorSet.has(r.id);
      if (colorMatch!.mode === "include" ? !inColor : inColor) continue;
    }
    ids.push(r.id);
  }
  return ids;
}

/**
 * Shared kNN / suggestion search loop (§13.5):
 * - When filter chips are selective (<= VECTOR_PREFILTER_LIMIT) and the sidecar
 *   supports `includeIds`, resolves matching IDs once in SQLite and ranks only
 *   those candidates in a single sidecar call.
 * - Otherwise paginates the sidecar by `skip` with adaptive batch sizing and a
 *   `CROSS JOIN json_each` filter (so SQLite never loops over `json_each`).
 * Caller guarantees ML is ready (or degrades before calling).
 */
export async function vectorSearch(
  q: Float32Array,
  tagChips: Token[],
  cursor: string | null | undefined,
  pageSize: number,
  excludeId: string | null,
  fetchPage: FetchPage = ml.knn,
  opts?: { fetchFiltered?: FetchFilteredPage; prefilterLimit?: number; timelineFilter?: boolean },
) {
  const model = ml.currentModelId();
  const timelineFilter = Boolean(opts?.timelineFilter);
  const colorExtracted = extractColorFilter(tagChips);
  const colorMatch = colorExtracted ? await matchColorsInMemory(colorExtracted.filter) : null;
  if (colorMatch?.mode === "include" && colorMatch.ids.length === 0) {
    return { items: [], nextCursor: null, prevCursor: null };
  }
  const colorSet = colorMatch ? new Set(colorMatch.ids) : null;
  const sqlTokens = colorExtracted ? colorExtracted.rest : tagChips;
  const hasSqlFilter = sqlTokens.length > 0 || timelineFilter;
  const hasFilter = tagChips.length > 0 || timelineFilter;
  const where = await resolveTokensWhere(sqlTokens, { model, timelineFilter });

  const fetchFiltered: FetchFilteredPage | undefined =
    opts?.fetchFiltered ??
    (fetchPage === ml.knn
      ? (vec, k, skip, includeIds) => ml.knn(vec, k, skip, undefined, undefined, includeIds)
      : undefined);

  const isPrefilterCursor = cursor?.startsWith("p:") ?? false;
  if (fetchFiltered && hasFilter && (!cursor || isPrefilterCursor)) {
    const baseLimit = opts?.prefilterLimit ?? VECTOR_PREFILTER_LIMIT;
    const prefilterIds = await resolvePrefilterIds({
      hasSqlFilter,
      where,
      colorMatch,
      colorSet,
      excludeId,
      limit: isPrefilterCursor ? baseLimit * 2 : baseLimit,
    });
    if (prefilterIds !== null) {
      if (prefilterIds.length === 0) {
        return { items: [], nextCursor: null, prevCursor: null };
      }
      const skip = isPrefilterCursor ? parseSkip(cursor!.slice(2)) : 0;
      const batch = await fetchFiltered(q, pageSize + 1, skip, prefilterIds);
      const filtered = excludeId ? batch.filter((h) => h.fileId !== excludeId) : batch;
      const hasMore = filtered.length > pageSize;
      const pageHits = filtered.slice(0, pageSize);
      const summaries = await listByOrderedIds(pageHits.map((i) => i.fileId));
      return {
        items: summaries,
        nextCursor: hasMore ? `p:${skip + pageHits.length}` : null,
        prevCursor: null,
      };
    }
  }

  const skip = parseSkip(isPrefilterCursor ? cursor!.slice(2) : cursor);
  // Without tag/filter chips, avoid over-fetching 2000 kNN hits + 134KB json_each just to return 200.
  let batchSize = !hasFilter ? Math.min(2000, Math.max(pageSize + 16, 64)) : 2000;
  const items: Hit[] = [];
  let consumed = skip;
  while (items.length < pageSize) {
    const batch = await fetchPage(q, batchSize, consumed);
    if (batch.length === 0) break;
    const prefilteredIds = colorSet
      ? batch
          .filter((hit) => (colorMatch!.mode === "include" ? colorSet.has(hit.fileId) : !colorSet.has(hit.fileId)))
          .map((hit) => hit.fileId)
      : batch.map((hit) => hit.fileId);
    const allowed = new Set<string>();
    if (prefilteredIds.length > 0) {
      // CROSS JOIN forces SQLite to drive from the small json_each batch via File_hash_key
      // instead of scanning json_each for every file matching a tag/path IN subquery.
      const rows = await db.$queryRawUnsafe<{ id: string }[]>(
        `SELECT f.hash AS id FROM json_each(?) j CROSS JOIN File f ON f.hash = j.value WHERE (${where.text})`,
        JSON.stringify(prefilteredIds), ...where.params,
      );
      for (const r of rows) allowed.add(r.id);
    }
    let examined = 0;
    let matchedInBatch = 0;
    for (const hit of batch) {
      examined++;
      if (excludeId && hit.fileId === excludeId) continue;
      if (!allowed.has(hit.fileId)) continue;
      items.push(hit);
      matchedInBatch++;
      if (items.length >= pageSize) break;
    }
    consumed += examined;
    if (batch.length < batchSize) break;
    if (hasFilter && items.length < pageSize && matchedInBatch * 10 < batch.length) {
      batchSize = Math.min(MAX_STREAM_BATCH, batchSize * 2);
    }
  }

  const summaries = await listByOrderedIds(items.map((i) => i.fileId));
  const more = items.length >= pageSize;
  return { items: summaries, nextCursor: more ? String(consumed) : null, prevCursor: null };
}

const fallbackNotice = "Semantic search is unavailable; showing tag-only results.";
async function fallback(
  tagChips: Token[],
  cursor: string | null | undefined,
  pageSize: number,
  timelineFilter = false,
) {
  if (cursor && !cursor.startsWith("tag:")) {
    // A ranking change cannot be appended to the old list; the grid restarts it.
    return { items: [], nextCursor: null, prevCursor: null, notice: fallbackNotice, restart: true };
  }
  const model = ml.currentModelId();
  const colorExtracted = extractColorFilter(tagChips);
  const nonColorWhere = colorExtracted
    ? (colorExtracted.rest.length === 0 && !timelineFilter
        ? null
        : await resolveTokensWhere(colorExtracted.rest, { model, timelineFilter }))
    : undefined;
  const page = await executeList({
    where: await resolveTokensWhere(tagChips, { model, timelineFilter }),
    nonColorWhere,
    colorFilter: colorExtracted?.filter,
    sort: "date",
    cursor: cursor?.startsWith("tag:") ? cursor.slice(4) : null,
    limit: pageSize,
  });
  return { ...page, nextCursor: page.nextCursor ? `tag:${page.nextCursor}` : null, notice: fallbackNotice };
}

async function withFallback(
  tagChips: Token[],
  cursor: string | null | undefined,
  pageSize: number,
  timelineFilter: boolean,
  run: () => Promise<Awaited<ReturnType<typeof vectorSearch>> & { notice?: string }>,
) {
  // Keep a fallback list in date order through pagination, even if ML recovers.
  // Use cached ml.isReady() instead of ml.status() (which runs 6 full DB count queries).
  if (cursor?.startsWith("tag:") || !(await ml.isReady())) return fallback(tagChips, cursor, pageSize, timelineFilter);
  try {
    return await run();
  } catch (error) {
    if (error instanceof ml.SidecarError) return fallback(tagChips, cursor, pageSize, timelineFilter);
    throw error;
  }
}

/** §13.5: text chip → kNN; tag chips filter the kNN loop. Degrades to tag-only when ML is down. */
export async function semanticSearch(
  textChip: Token,
  tagChips: Token[],
  cursor: string | null | undefined,
  pageSize: number,
  fetchPage: FetchPage = ml.knn,
  timelineFilter = false,
) {
  return withFallback(tagChips, cursor, pageSize, timelineFilter, async () => {
    const [q] = await ml.embedText([textChip.tag]);
    return q
      ? vectorSearch(q, tagChips, cursor, pageSize, null, fetchPage, { timelineFilter })
      : { items: [], nextCursor: null, prevCursor: null };
  });
}

/** §13.6: find-similar chip → file vector → kNN; tag chips filter. Degrades to tag-only. */
export async function similarSearch(
  fileId: string,
  tagChips: Token[],
  cursor: string | null | undefined,
  pageSize: number,
  timelineFilter = false,
) {
  return withFallback(tagChips, cursor, pageSize, timelineFilter, async () => {
    const q = await ml.fileVector(fileId);
    return q
      ? vectorSearch(q, tagChips, cursor, pageSize, fileId, ml.knn, { timelineFilter })
      : { items: [], nextCursor: null, prevCursor: null };
  });
}

const expiredImageNotice = "This cached search image is no longer available. Drag or paste the image again to search.";

/** External image chip (dragged/pasted onto the search bar) → cached embedding → kNN; tag chips filter. */
export async function imageSearch(
  imageId: string,
  tagChips: Token[],
  cursor: string | null | undefined,
  pageSize: number,
  fetchPage: FetchPage = ml.knn,
  timelineFilter = false,
) {
  return withFallback(tagChips, cursor, pageSize, timelineFilter, async () => {
    const q = await getCachedSearchImageVector(imageId);
    if (!q) {
      return { items: [], nextCursor: null, prevCursor: null, notice: expiredImageNotice };
    }
    return vectorSearch(q, tagChips, cursor, pageSize, null, fetchPage, { timelineFilter });
  });
}

/** suggest:<tag> chip → sidecar suggestion engine (excluding files already tagged
 *  with the tag or descendants + manual denials); tag chips filter the loop.
 *  Blacklisted tags return empty results with a status notice.
 *  Degrades to tag-only when ML is down. */
export async function suggestSearch(
  tagName: string,
  tagChips: Token[],
  cursor: string | null | undefined,
  pageSize: number,
  timelineFilter = false,
) {
  const blacklistMatch = ml.matchBlacklistedSuggestionTag(tagName);
  if (blacklistMatch) {
    return {
      items: [],
      nextCursor: null,
      prevCursor: null,
      notice: suggestionBlacklistNotice(tagName, blacklistMatch),
    };
  }
  return withFallback(tagChips, cursor, pageSize, timelineFilter, async () =>
    vectorSearch(
      new Float32Array(0),
      tagChips,
      cursor,
      pageSize,
      null,
      (_vec, k, skip) => ml.suggestImagesViaEngine(tagName, { k, skip, excludeTag: tagName }),
      {
        fetchFiltered: (_vec, k, skip, includeIds) =>
          ml.suggestImagesViaEngine(tagName, { k, skip, excludeTag: tagName, includeIds }),
        timelineFilter,
      },
    ),
  );
}
