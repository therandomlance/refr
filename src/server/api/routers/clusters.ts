import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, protectedProcedure } from "refr/server/api/trpc";
import * as clusters from "refr/server/services/clusters";
import { tokenSchema } from "refr/server/services/search";
import { clusterStrictnessSchema } from "refr/lib/clusters";

const scopeSchema = z.object({
  tokens: z.array(tokenSchema).optional(),
  pathPrefix: z.string().optional(),
  tag: z.string().optional(),
  recursive: z.boolean().optional(),
});

const clusterIdSchema = z.number().int().refine((id) => id === -1 || id > 0, "Invalid visual group id");

const tagChangeSchema = z.object({
  fileId: z.string().min(1),
  before: z.array(z.string()),
  after: z.array(z.string()),
});

export const clustersRouter = createTRPCRouter({
  readiness: protectedProcedure.query(() => clusters.readiness()),

  status: protectedProcedure.query(() => clusters.jobStatus()),

  summary: protectedProcedure.query(() => clusters.summary()),

  hasGroups: protectedProcedure.query(() => clusters.hasGroups()),

  tree: protectedProcedure.query(() => clusters.tree()),

  forFile: protectedProcedure
    .input(z.object({ fileId: z.string().min(1) }))
    .query(({ input }) => clusters.groupsForFile(input.fileId)),

  similar: protectedProcedure
    .input(z.object({ clusterId: z.number().int().positive(), limit: z.number().int().min(1).max(24).optional() }))
    .query(({ input }) => clusters.similarGroups(input.clusterId, input.limit)),

  facets: protectedProcedure
    .input(scopeSchema.extend({ limit: z.number().int().min(1).max(40).optional() }))
    .query(({ input }) => clusters.facets(input)),

  rebuild: protectedProcedure
    .input(z.object({ strictness: clusterStrictnessSchema.optional() }).optional())
    .mutation(async ({ input }) => {
      try {
        return await clusters.rebuild(input);
      } catch (err) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: err instanceof Error ? err.message : "Could not build visual groups.",
        });
      }
    }),

  cancel: protectedProcedure.mutation(() => clusters.cancelJob()),

  regroup: protectedProcedure
    .input(scopeSchema)
    .mutation(async ({ input }) => {
      try {
        return await clusters.regroupScope(input);
      } catch (err) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: err instanceof Error ? err.message : "Could not regroup images.",
        });
      }
    }),

  rename: protectedProcedure
    .input(
      z.object({
        clusterId: z.number().int().positive(),
        name: z.string().max(200),
      }),
    )
    .mutation(async ({ input }) => {
      try {
        return await clusters.renameGroup(input);
      } catch (err) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: err instanceof Error ? err.message : "Could not rename visual group.",
        });
      }
    }),

  tagGroup: protectedProcedure
    .input(
      z.object({
        clusterId: clusterIdSchema,
        untaggedOnly: z.boolean().optional(),
        add: z.array(z.string().min(1)).default([]),
        remove: z.array(z.string().min(1)).default([]),
      }),
    )
    .mutation(({ input }) => clusters.tagGroup(input)),

  undoGroupTags: protectedProcedure
    .input(z.object({ changes: z.array(tagChangeSchema) }))
    .mutation(async ({ input }) => {
      try {
        return await clusters.undoGroupTags(input.changes);
      } catch (err) {
        if (err instanceof clusters.TagUndoConflict) {
          throw new TRPCError({ code: "CONFLICT", message: err.message });
        }
        throw err;
      }
    }),

  tagFiles: protectedProcedure
    .input(
      z.object({
        fileIds: z.array(z.string().min(1)),
        add: z.array(z.string().min(1)).default([]),
        remove: z.array(z.string().min(1)).default([]),
      }),
    )
    .mutation(({ input }) => clusters.tagGroupFiles(input)),

  createBoard: protectedProcedure
    .input(
      z.object({
        clusterId: clusterIdSchema,
        untaggedOnly: z.boolean().optional(),
        boardName: z.string().min(1).max(200),
      }),
    )
    .mutation(async ({ input }) => {
      try {
        return await clusters.createBoardFromGroup(input);
      } catch (err) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: err instanceof Error ? err.message : "Could not create board.",
        });
      }
    }),

  addToQueue: protectedProcedure
    .input(
      z.object({
        clusterId: clusterIdSchema,
        untaggedOnly: z.boolean().optional(),
        replace: z.boolean().default(false),
      }),
    )
    .mutation(({ input }) => clusters.addGroupToQueue(input)),
});
