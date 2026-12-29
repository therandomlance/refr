import { z } from "zod";
import { createTRPCRouter, protectedProcedure } from "refr/server/api/trpc";
import * as ml from "refr/server/services/ml";
import { SUGGESTION_SCOPES } from "refr/lib/suggestion-scopes";

export const mlRouter = createTRPCRouter({
  status: protectedProcedure.query(() => ml.status()),

  ready: protectedProcedure.query(() => ml.readyState()),

  setEnabled: protectedProcedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => ml.setEnabled(input.enabled)),

  similar: protectedProcedure
    .input(z.object({ fileId: z.string() }))
    .query(({ input }) => ml.similar(input.fileId)),

  suggestImages: protectedProcedure
    .input(z.object({
      tag: z.string(),
      scope: z.enum(SUGGESTION_SCOPES),
      ignoreExclusivity: z.boolean().optional(),
    }))
    .query(({ input }) =>
      ml.suggestImagesByScope(input.tag, input.scope, {
        ignoreExclusivity: input.ignoreExclusivity,
      }),
    ),

  suggestImagesForTag: protectedProcedure
    .input(z.object({ tag: z.string() }))
    .query(({ input }) => ml.suggestImagesForTag(input.tag)),

  suggestImagesWithinParent: protectedProcedure
    .input(z.object({ tag: z.string() }))
    .query(({ input }) => ml.suggestImagesWithinParent(input.tag)),

  suggestImagesOutsideRoot: protectedProcedure
    .input(z.object({ tag: z.string() }))
    .query(({ input }) => ml.suggestImagesOutsideRoot(input.tag)),

  suggestImagesOutsideParent: protectedProcedure
    .input(z.object({ tag: z.string() }))
    .query(({ input }) => ml.suggestImagesOutsideParent(input.tag)),

  suggestImagesInSiblings: protectedProcedure
    .input(z.object({ tag: z.string() }))
    .query(({ input }) => ml.suggestImagesInSiblings(input.tag)),

  /** moodboard suggestions: like the combined embedding of these files */
  suggestImagesForFiles: protectedProcedure
    .input(z.object({ fileIds: z.array(z.string()).min(1).max(5000) }))
    .query(({ input }) => ml.suggestForFiles(input.fileIds)),

  suggestTagsForFile: protectedProcedure
    .input(z.object({ fileId: z.string() }))
    .query(({ input }) => ml.suggestTagsForFile(input.fileId)),

  suggestTagGroupsForFile: protectedProcedure
    .input(z.object({ fileId: z.string(), perGroup: z.number().int().min(1).max(20).optional() }))
    .query(({ input }) => ml.suggestTagGroupsForFile(input.fileId, input.perGroup)),

  suggestTagsForFiles: protectedProcedure
    .input(z.object({ fileIds: z.array(z.string()).min(1).max(500) }))
    .query(({ input }) => ml.suggestTagsForFiles(input.fileIds)),

  suggestTagGroupsForFiles: protectedProcedure
    .input(z.object({ fileIds: z.array(z.string()).min(1).max(500), perGroup: z.number().int().min(1).max(20).optional() }))
    .query(({ input }) => ml.suggestTagGroupsForFiles(input.fileIds, input.perGroup)),

  excludeSuggestion: protectedProcedure
    .input(z.object({ tag: z.string(), fileId: z.string() }))
    .mutation(({ input }) => ml.excludeSuggestion(input.tag, input.fileId)),

  excludeSuggestions: protectedProcedure
    .input(z.object({ tag: z.string(), fileIds: z.array(z.string()).min(1) }))
    .mutation(({ input }) => ml.excludeSuggestions(input.tag, input.fileIds)),

  restoreSuggestion: protectedProcedure
    .input(z.object({ tag: z.string(), fileId: z.string() }))
    .mutation(({ input }) => ml.restoreSuggestion(input.tag, input.fileId)),

  restoreSuggestions: protectedProcedure
    .input(z.object({ tag: z.string(), fileIds: z.array(z.string()).min(1) }))
    .mutation(({ input }) => ml.restoreSuggestions(input.tag, input.fileIds)),

  reembedAll: protectedProcedure.mutation(() => ml.reembedAll()),
});
