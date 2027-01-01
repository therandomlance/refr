import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, protectedProcedure } from "refr/server/api/trpc";
import * as config from "refr/server/services/config";
import { NAV_PAGE_IDS } from "refr/lib/nav";
import * as auth from "refr/server/services/auth";
import { cancelScan, scanNow, scanStatus } from "refr/server/services/scanner";
import { thumbStatus } from "refr/server/services/thumbs";
import { colorStatus } from "refr/server/services/colors";
import { listSnapshots, snapshotDb } from "refr/server/services/backup";
import { getCatalogStats } from "refr/server/services/stats";
import { enqueueTagVectors, onModelConfigChange } from "refr/server/services/ml";
import { TAG_MODEL_MODES } from "refr/lib/ml-models";

export const settingsRouter = createTRPCRouter({
  get: protectedProcedure.query(() => {
    const { passwordHash, ...rest } = config.get();
    return { ...rest, hasPassword: passwordHash !== null };
  }),

  patch: protectedProcedure
    .input(
      z
        .object({
          libraries: z.array(
            z.object({
              path: z.string(),
              alias: z.string().optional(),
            }),
          ),
          timelineExclude: z.object({ paths: z.array(z.string()), tags: z.array(z.string()) }).partial(),
          scanTime: z.string().regex(/^\d{2}:\d{2}$/).nullable(),
          defaultThumbnailSize: z.enum(["small", "medium", "large"]),
          defaultThumbnailLayout: z.enum(["horizontal", "vertical", "square"]),
          animatedVideoThumbnails: z.boolean(),
          showThumbnailTags: z.boolean(),
          thumbnailTagHoverPanel: z.boolean(),
          thumbnailTagExclude: z.array(z.string()),
          skipTagRemoveConfirm: z.boolean(),
          sendToPaths: config.sendToPathsSchema,
          sessionHistoryCap: z.number().int().min(1),
          theme: z.enum(config.THEMES),
          accent: z.enum(config.ACCENTS),
          density: z.enum(config.DENSITIES),
          nav: z
            .object({
              order: z.array(z.enum(NAV_PAGE_IDS)),
              hidden: z.array(z.enum(NAV_PAGE_IDS)),
            })
            .partial(),
          backup: z.object({ enabled: z.boolean(), keep: z.number().int().min(1).max(100) }).partial(),
          ml: z
            .object({
              port: z.number().int(),
              model: z.string(),
              pretrained: z.string(),
              tagModel: z.enum(TAG_MODEL_MODES),
              exclusivityTraining: z.boolean(),
              suggestionBlacklist: config.suggestionBlacklistSchema,
              autoCluster: z.boolean(),
              clusterStrictness: z.enum(["broad", "balanced", "tight"]),
            })
            .partial(),
        })
        .partial(),
    )
    .mutation(({ input }) => {
      const prevMl = config.get().ml;
      config.patch(input);
      const nextMl = config.get().ml;
      const modelChanged = prevMl.model !== nextMl.model || prevMl.pretrained !== nextMl.pretrained;
      if (modelChanged) {
        void onModelConfigChange();
      } else if (
        input.ml?.tagModel !== undefined ||
        prevMl.exclusivityTraining !== nextMl.exclusivityTraining
      ) {
        void enqueueTagVectors();
      }
      const { passwordHash, ...rest } = config.get();
      return { ...rest, hasPassword: passwordHash !== null };
    }),

  scanNow: protectedProcedure.mutation(() => {
    void scanNow();
    return scanStatus();
  }),

  cancelScan: protectedProcedure.mutation(() => cancelScan()),

  scanStatus: protectedProcedure.query(() => scanStatus()),

  snapshots: protectedProcedure.query(() => listSnapshots()),
  backupNow: protectedProcedure.mutation(() => snapshotDb()),

  thumbStatus: protectedProcedure.query(() => thumbStatus()),
  colorStatus: protectedProcedure.query(() => colorStatus()),
  stats: protectedProcedure.query(() => getCatalogStats()),

  setPassword: protectedProcedure
    .input(z.object({ current: z.string().optional(), next: z.string().min(1) }))
    .mutation(async ({ input }) => {
      if (!auth.isOpen() && !(await auth.verifyPassword(input.current ?? ""))) {
        throw new TRPCError({ code: "FORBIDDEN", message: "current password incorrect" });
      }
      await auth.setPassword(input.next);
    }),

  clearPassword: protectedProcedure
    .input(z.object({ current: z.string().optional() }))
    .mutation(async ({ input }) => {
      if (!auth.isOpen() && !(await auth.verifyPassword(input.current ?? ""))) {
        throw new TRPCError({ code: "FORBIDDEN", message: "current password incorrect" });
      }
      auth.clearPassword();
    }),
});
