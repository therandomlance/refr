import { z } from "zod";
import { createTRPCRouter, protectedProcedure } from "refr/server/api/trpc";
import * as palettes from "refr/server/services/palettes";
import { dominantColorsForFiles } from "refr/server/services/colors";
import { MAX_PALETTE_COLORS } from "refr/lib/palette-colors";

export const palettesRouter = createTRPCRouter({
  list: protectedProcedure.query(() => palettes.list()),

  save: protectedProcedure
    .input(
      palettes.paletteSchema.extend({
        folder: z.string().default(""),
        overwrite: z.boolean().default(false),
      }),
    )
    .mutation(({ input }) =>
      palettes.save({ name: input.name, colors: input.colors, sourceFileId: input.sourceFileId }, input.folder, input.overwrite),
    ),

  tree: protectedProcedure.query(() => palettes.tree()),

  createFolder: protectedProcedure
    .input(z.object({ name: z.string().min(1), parent: z.string().nullable() }))
    .mutation(({ input }) => palettes.createFolderIn(input.name, input.parent)),

  renameFolder: protectedProcedure
    .input(z.object({ path: z.string().min(1), newName: z.string().min(1) }))
    .mutation(({ input }) => palettes.renameFolderAt(input.path, input.newName)),

  deleteFolder: protectedProcedure
    .input(z.object({ path: z.string().min(1) }))
    .mutation(({ input }) => palettes.deleteFolderAt(input.path)),

  moveFolder: protectedProcedure
    .input(z.object({ key: z.string(), parent: z.string().nullable(), beforeKey: z.string().nullable() }))
    .mutation(({ input }) => palettes.moveFolder(input.key, input.parent, input.beforeKey)),

  delete: protectedProcedure
    .input(z.object({ name: z.string(), folder: z.string().default("") }))
    .mutation(({ input }) => palettes.remove(input.name, input.folder)),

  extract: protectedProcedure
    .input(z.object({ fileId: z.string(), n: z.number().int().min(1).max(MAX_PALETTE_COLORS).default(4) }))
    .mutation(({ input }) => palettes.extract(input.fileId, input.n)),

  extractMany: protectedProcedure
    .input(z.object({ fileIds: z.array(z.string()).min(1).max(500), n: z.number().int().min(1).max(MAX_PALETTE_COLORS).default(5) }))
    .mutation(({ input }) => palettes.extractMany(input.fileIds, input.n)),

  dominantColors: protectedProcedure
    .input(z.object({ fileIds: z.array(z.string().min(1)).min(1).max(500), n: z.number().int().min(1).max(10).default(5) }))
    .query(({ input }) => dominantColorsForFiles(input.fileIds, input.n)),

  move: protectedProcedure
    .input(z.object({ name: z.string(), fromFolder: z.string().default(""), toFolder: z.string().default("") }))
    .mutation(({ input }) => palettes.move(input.name, input.fromFolder, input.toFolder)),
});
