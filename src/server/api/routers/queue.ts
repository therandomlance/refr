import { z } from "zod";
import { createTRPCRouter, protectedProcedure } from "refr/server/api/trpc";
import * as queue from "refr/server/services/queue";

const nameSchema = z.string().min(1).max(200);

export const queueRouter = createTRPCRouter({
  get: protectedProcedure.query(() => queue.getQueue()),

  /** One setter for add/remove/reorder — client sends the whole ordered id array. */
  set: protectedProcedure
    .input(z.object({ fileIds: z.array(z.string()) }))
    .mutation(({ input }) => {
      queue.setQueue(input.fileIds);
    }),

  clear: protectedProcedure.mutation(() => queue.clearQueue()),

  save: protectedProcedure.input(z.object({ name: nameSchema })).mutation(({ input }) =>
    queue.saveQueue(input.name),
  ),

  listSaved: protectedProcedure.query(() => queue.listSaved()),

  listSavedMeta: protectedProcedure.query(() => queue.listSavedMeta()),

  load: protectedProcedure.input(z.object({ name: nameSchema })).mutation(({ input }) =>
    queue.loadQueue(input.name),
  ),

  renameSaved: protectedProcedure
    .input(z.object({ from: nameSchema, to: nameSchema }))
    .mutation(({ input }) => queue.renameSaved(input.from, input.to)),

  deleteSaved: protectedProcedure.input(z.object({ name: nameSchema })).mutation(({ input }) => {
    queue.deleteSaved(input.name);
  }),

  tree: protectedProcedure.query(() => queue.tree()),

  createFolder: protectedProcedure
    .input(z.object({ name: z.string().min(1), parent: z.string().nullable() }))
    .mutation(({ input }) => queue.createFolder(input.name, input.parent)),

  renameFolder: protectedProcedure
    .input(z.object({ path: z.string().min(1), newName: z.string().min(1) }))
    .mutation(({ input }) => queue.renameFolder(input.path, input.newName)),

  deleteFolder: protectedProcedure
    .input(z.object({ path: z.string().min(1) }))
    .mutation(({ input }) => queue.deleteFolder(input.path)),

  move: protectedProcedure
    .input(z.object({ key: z.string(), parent: z.string().nullable(), beforeKey: z.string().nullable() }))
    .mutation(({ input }) => queue.move(input.key, input.parent, input.beforeKey)),
});
