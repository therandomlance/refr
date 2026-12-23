"use client";

import { useState } from "react";
import { api } from "refr/trpc/react";
import { MediaGrid } from "refr/app/_components/media-grid";
import { NewFolderButton, SidePanel } from "refr/app/_components/side-panel";
import { FolderTree } from "refr/app/_components/folder-tree";
import { useFileContextMenu } from "refr/app/_components/file-menu";
import type { MenuItem } from "refr/app/_components/context-menu";
import { ConfirmDialog, PromptDialog } from "refr/app/_components/dialog";
import { moveQueueItems } from "refr/lib/queue-order";
import { Icon } from "refr/app/_components/icon";
import { hasDocumentPip } from "refr/app/_components/popout";
import { useReferenceWindow } from "refr/app/_components/reference-window";
import { NARROW_MEDIA_QUERY, useMediaQuery } from "refr/lib/media-query";

export default function QueuePage() {
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [savePrompt, setSavePrompt] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);
  const [loadOf, setLoadOf] = useState<string | null>(null);
  const [renameOf, setRenameOf] = useState<string | null>(null);
  const [deleteOf, setDeleteOf] = useState<string | null>(null);

  const utils = api.useUtils();
  const queue = api.queue.get.useQuery();
  const savedMeta = api.queue.listSavedMeta.useQuery();
  const savedTree = api.queue.tree.useQuery();
  const invalidateSaved = () => {
    void utils.queue.tree.invalidate();
    void utils.queue.listSavedMeta.invalidate();
    void utils.queue.listSaved.invalidate();
  };
  // optimistic: reorders show immediately instead of snapping back until the refetch
  const setQueue = api.queue.set.useMutation({
    onMutate: async ({ fileIds }) => {
      await utils.queue.get.cancel();
      const prev = utils.queue.get.getData();
      utils.queue.get.setData(undefined, fileIds);
      return { prev };
    },
    onError: (_e, _v, ctx) => utils.queue.get.setData(undefined, ctx?.prev),
    onSettled: () => void utils.queue.get.invalidate(),
  });
  const clear = api.queue.clear.useMutation({ onSuccess: () => void utils.queue.get.invalidate() });
  const save = api.queue.save.useMutation({ onSuccess: invalidateSaved });
  const load = api.queue.load.useMutation({ onSuccess: () => void utils.queue.get.invalidate() });
  const renameSaved = api.queue.renameSaved.useMutation({ onSuccess: invalidateSaved });
  const deleteSaved = api.queue.deleteSaved.useMutation({ onSuccess: invalidateSaved });

  const invalidateTree = () => void utils.queue.tree.invalidate();
  const moveM = api.queue.move.useMutation({ onSuccess: invalidateTree });
  const createFolderM = api.queue.createFolder.useMutation({ onSuccess: invalidateTree });
  const renameFolderM = api.queue.renameFolder.useMutation({ onSuccess: invalidateTree });
  const deleteFolderM = api.queue.deleteFolder.useMutation({ onSuccess: invalidateTree });

  const ids = queue.data ?? [];
  const up = moveQueueItems(ids, selection, -1);
  const down = moveQueueItems(ids, selection, 1);
  // pop-out reference window: steps through the queue in order, starting at the
  // first selected image
  const reference = useReferenceWindow();
  const isNarrow = useMediaQuery(NARROW_MEDIA_QUERY);
  const openPopout = () => reference.openImages(ids, ids.find((id) => selection.has(id)));

  const fileMenu = useFileContextMenu(selection, setSelection, {
    allIds: ids,
    onReorder: (next) => setQueue.mutate({ fileIds: next }),
  });

  const openSaved = (name: string) => {
    if (ids.length > 0) setLoadOf(name);
    else load.mutate({ name });
  };

  const counts = new Map((savedMeta.data ?? []).map((q) => [q.name, q.count]));
  const queueMenu = (name: string): MenuItem[] => [
    { label: "Load queue", onClick: () => openSaved(name) },
    { label: "Rename…", onClick: () => setRenameOf(name) },
    "sep",
    { label: "Delete…", onClick: () => setDeleteOf(name), danger: true },
  ];

  return (
    <div className="flex min-h-0 flex-1">
      <SidePanel
        title="Saved queues"
        actions={
          <>
            <button type="button" className="btn sm" disabled={ids.length === 0} onClick={() => setSavePrompt(true)}>
              Save
            </button>
            <NewFolderButton onClick={() => setNewFolderOpen(true)} />
          </>
        }
      >
        <FolderTree
          nodes={savedTree.data ?? []}
          storageKey="queue"
          ops={{
            move: (v) => moveM.mutate(v),
            createFolder: (v) => createFolderM.mutate(v),
            renameFolder: (v) => renameFolderM.mutate(v),
            deleteFolder: (v) => deleteFolderM.mutate(v),
          }}
          onOpen={(q) => openSaved(q.name)}
          leafMenu={(q) => queueMenu(q.name)}
          leafCount={(q) => counts.get(q.name)}
          newFolderOpen={newFolderOpen}
          onNewFolderClose={() => setNewFolderOpen(false)}
          empty={
            savedTree.data && (
              <p className="px-2 text-xs text-fg-subtle">No saved queues.</p>
            )
          }
        />
      </SidePanel>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="page-header">
          <div><h1>Queue</h1><p>{ids.length} images</p></div>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              className="btn"
              disabled={ids.length === 0}
              onClick={() => setClearConfirm(true)}
            >
              Clear
            </button>
            {!isNarrow && (
              <button
                type="button"
                className="btn"
                disabled={ids.length === 0}
                title={hasDocumentPip() ? "Open the queue in a window that stays on top of other apps" : "Open the queue in a separate window"}
                onClick={openPopout}
              >
                <Icon name="popout" size={16} /> Pop out
              </button>
            )}
          </div>
        </header>
        <MediaGrid
          source={{ kind: "ids", ids }}
          selection={selection}
          onSelectionChange={setSelection}
          onContextMenu={fileMenu.open}
          onFileKey={fileMenu.handleKey}
          onReorder={(next) => setQueue.mutate({ fileIds: next })}
          toolbarActions={
            ids.length > 1 ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="btn sm"
                  title="Move selected images up"
                  disabled={setQueue.isPending || up.every((id, i) => id === ids[i])}
                  onClick={() => setQueue.mutate({ fileIds: up })}
                >
                  ↑ Move up
                </button>
                <button
                  type="button"
                  className="btn sm"
                  title="Move selected images down"
                  disabled={setQueue.isPending || down.every((id, i) => id === ids[i])}
                  onClick={() => setQueue.mutate({ fileIds: down })}
                >
                  ↓ Move down
                </button>
              </div>
            ) : undefined
          }
          emptyState="Queue is empty. Open an image’s actions menu elsewhere to add it."
        />
      </main>

      {fileMenu.element}
      {savePrompt && (
        <PromptDialog
          title="Save queue"
          label="Queue name"
          onSubmit={(name) => save.mutate({ name })}
          onClose={() => setSavePrompt(false)}
        />
      )}
      {clearConfirm && (
        <ConfirmDialog
          title="Clear queue"
          body={<>Remove all {ids.length} images from the queue?</>}
          confirmLabel="Clear"
          danger
          onConfirm={() => clear.mutate()}
          onClose={() => setClearConfirm(false)}
        />
      )}
      {loadOf && (
        <ConfirmDialog
          title="Load queue"
          body={<>Replace the current queue ({ids.length} images) with <b>{loadOf}</b>?</>}
          confirmLabel="Load"
          onConfirm={() => load.mutate({ name: loadOf })}
          onClose={() => setLoadOf(null)}
        />
      )}
      {renameOf && (
        <PromptDialog
          title="Rename saved queue"
          label="Queue name"
          initial={renameOf}
          onSubmit={(to) => renameSaved.mutate({ from: renameOf, to })}
          onClose={() => setRenameOf(null)}
        />
      )}
      {deleteOf && (
        <ConfirmDialog
          title="Delete saved queue"
          body={<>Delete <b>{deleteOf}</b>?</>}
          confirmLabel="Delete"
          danger
          onConfirm={() => deleteSaved.mutate({ name: deleteOf })}
          onClose={() => setDeleteOf(null)}
        />
      )}
    </div>
  );
}
