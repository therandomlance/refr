import { z } from "zod";
import { createTRPCRouter, protectedProcedure } from "refr/server/api/trpc";
import * as config from "refr/server/services/config";
import {
  colorRankFromTokens,
  extractColorFilter,
  isVectorToken,
  tokenSchema,
  resolvePathAliases,
  resolveTagAliases,
  VISIBLE_SQL,
  withVisible,
  type Token,
} from "refr/server/services/search";
import { getRules } from "refr/server/services/tagRules";
import { executeList, mainTimelineWhere, resolveTokensWhere, timelineBuckets, timelineMonth, timelineMonthSchema } from "refr/server/services/fileQuery";
import { searchTags } from "refr/server/services/tags";
import { imageSearch, semanticSearch, similarSearch, suggestSearch } from "refr/server/services/semantic";
import { currentModelId } from "refr/server/services/ml";

const sortEnum = z.enum(["date", "name", "size", "random", "similarity"]);

/** API-boundary token rewrites: library path aliases, then tag-rule aliases. */
function resolveTokens(tokens: Token[]): Token[] {
  return resolveTagAliases(resolvePathAliases(tokens, config.libraryAliases()), getRules());
}

export const searchRouter = createTRPCRouter({
  /** §9. Tag chips → SQL. A text/similar chip routes through the sidecar (§13.5/§13.6). */
  query: protectedProcedure
    .input(
      z.object({
        tokens: z.array(tokenSchema).refine(
          (tokens) => tokens.filter(isVectorToken).length <= 1,
          "Only one semantic search chip is allowed",
        ),
        sort: sortEnum.default("date"),
        cursor: z.string().nullish(),
        // timeline scrubber seek: used only for the first page (when no page cursor yet)
        seek: z.string().nullish(),
        month: timelineMonthSchema.optional(),
        limit: z.number().int().min(1).max(500).optional(),
      }),
    )
    .query(async ({ input }) => {
      const cursor = input.cursor ?? input.seek;
      const tokens = resolveTokens(input.tokens);
      const textChip = tokens.find((t) => t.kind === "text");
      const similarChip = tokens.find((t) => t.kind === "similar");
      const imageChip = tokens.find((t) => t.kind === "image");
      const suggestChip = tokens.find(
        (t) => t.kind === "tag" && t.tag.startsWith("suggest:"),
      );
      const tagChips = tokens.filter(
        (t) => (t.kind === "tag" && !t.tag.startsWith("suggest:")) || t.kind === "cluster",
      );
      if (textChip) {
        return semanticSearch(textChip, tagChips, input.cursor, input.limit ?? 200);
      }
      if (similarChip) {
        return similarSearch(similarChip.tag, tagChips, input.cursor, input.limit ?? 200);
      }
      if (imageChip) {
        return imageSearch(imageChip.tag, tagChips, input.cursor, input.limit ?? 200);
      }
      if (suggestChip) {
        return suggestSearch(
          suggestChip.tag.slice("suggest:".length),
          tagChips,
          input.cursor,
          input.limit ?? 200,
        );
      }
      const clusterChip = tokens.find((t) => t.kind === "cluster" && !t.negate && !t.or);
      const clusterId =
        clusterChip && /^\d+$/.test(clusterChip.tag) && Number(clusterChip.tag) > 0
          ? Number(clusterChip.tag)
          : undefined;
      const colorRank = clusterId ? undefined : colorRankFromTokens(tokens);
      const colorExtracted = extractColorFilter(tokens);
      const model = currentModelId();
      const nonColorWhere = colorExtracted
        ? (colorExtracted.rest.length === 0 ? null : await resolveTokensWhere(colorExtracted.rest, { model }))
        : undefined;
      const where = tokens.length === 0
        ? withVisible(mainTimelineWhere())
        : colorExtracted
          ? undefined
          : await resolveTokensWhere(tokens, { model });
      if (input.month) {
        return timelineMonth(
          where,
          input.month,
          colorExtracted ? { colorFilter: colorExtracted.filter, nonColorWhere } : undefined,
        );
      }
      return executeList({
        where,
        nonColorWhere,
        colorFilter: colorExtracted?.filter,
        sort: input.sort,
        cursor,
        limit: input.limit,
        clusterId,
        colorRank,
      });
    }),

  /** Month buckets for the timeline scrubber, scoped to the same tokens as `query`. */
  timeline: protectedProcedure
    .input(z.object({ tokens: z.array(tokenSchema) }))
    .query(async ({ input }) => {
      if (input.tokens.length === 0) {
        return timelineBuckets(withVisible(mainTimelineWhere()));
      }
      const resolved = resolveTokens(input.tokens);
      const model = currentModelId();
      const colorExtracted = extractColorFilter(resolved);
      if (colorExtracted) {
        const nonColorWhere = colorExtracted.rest.length === 0 ? null : await resolveTokensWhere(colorExtracted.rest, { model });
        return timelineBuckets(
          nonColorWhere ?? VISIBLE_SQL,
          undefined,
          { colorFilter: colorExtracted.filter, nonColorWhere },
        );
      }
      return timelineBuckets(await resolveTokensWhere(resolved, { model }));
    }),

  autocomplete: protectedProcedure
    .input(z.object({ term: z.string() }))
    .query(({ input }) => searchTags(input.term)),
});
