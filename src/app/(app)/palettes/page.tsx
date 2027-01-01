"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { api } from "refr/trpc/react";
import { ConfirmDialog, Dialog, PromptDialog } from "refr/app/_components/dialog";
import { NewFolderButton, SidePanel } from "refr/app/_components/side-panel";
import { FolderTree } from "refr/app/_components/folder-tree";
import { TreeRow } from "refr/app/_components/tree-row";
import { ContextMenu } from "refr/app/_components/context-menu";
import { MAX_PALETTE_COLORS, contrast, exportPng, normalizeHex, reorderColor } from "refr/lib/palette-colors";
import { exportAse, exportGpl, exportProcreateSwatches } from "refr/lib/palette-exports";
import { ColorWheelPanel } from "./_components/color-wheel";
import { copyText } from "refr/lib/clipboard";
import { Icon } from "refr/app/_components/icon";
import { useActionFeedback } from "refr/app/_components/action-feedback";
import { useMobileChrome } from "refr/app/_components/mobile-chrome";
import { thumbUrl } from "refr/lib/thumbs";

type Editing = {
  name: string;
  colors: string[];
  folder: string;
  sourceFileId?: string;
  /** set when editing an existing palette — same name+folder on save = overwrite */
  orig?: { name: string; folder: string };
};

const PALETTE_DRAG = "application/x-refr-palette";

export default function PalettesPage() {
  const params = useSearchParams();
  const router = useRouter();
  const notify = useActionFeedback();
  const mobileChrome = useMobileChrome();
  // null = all palettes, "" = unfiled
  const [folder, setFolder] = useState<string | null>(null);
  const [sort, setSort] = useState<"name" | "date">("name");
  const [editing, setEditing] = useState<Editing | null>(null);
  const [menu, setMenu] = useState<{ p: { name: string; folder: string }; x: number; y: number } | null>(null);
  const [deleteOf, setDeleteOf] = useState<{ name: string; folder: string } | null>(null);
  const [moveOf, setMoveOf] = useState<{ name: string; folder: string } | null>(null);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [dropOnUnfiled, setDropOnUnfiled] = useState(false);
  const dragPal = useRef<{ name: string; folder: string } | null>(null);
  // the card being dragged, dimmed like a queue tile during drag-reorder
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [newBoardFor, setNewBoardFor] = useState<{ name: string; colors: string[] } | null>(null);

  const utils = api.useUtils();
  const palettes = api.palettes.list.useQuery();
  const folderTree = api.palettes.tree.useQuery();
  const boardsQ = api.boards.list.useQuery();
  const invalidate = () => {
    void utils.palettes.list.invalidate();
    void utils.palettes.tree.invalidate();
  };
  const extract = api.palettes.extract.useMutation();
  const save = api.palettes.save.useMutation({ onSuccess: invalidate });
  const del = api.palettes.delete.useMutation({ onSuccess: invalidate });
  const saving = save.isPending || del.isPending;
  const move = api.palettes.move.useMutation({ onSuccess: invalidate });
  const createFolder = api.palettes.createFolder.useMutation({ onSuccess: invalidate });
  const renameFolder = api.palettes.renameFolder.useMutation({ onSuccess: invalidate });
  const deleteFolder = api.palettes.deleteFolder.useMutation({ onSuccess: invalidate });
  const moveFolder = api.palettes.moveFolder.useMutation({ onSuccess: invalidate });
  const addPaletteToBoard = api.boards.addPalette.useMutation({
    meta: { customFeedback: true },
    onSuccess: (_item, v) => {
      void utils.boards.invalidate();
      notify({ message: `Added “${v.palette.name}” to ${v.name}.` });
    },
  });
  const createBoard = api.boards.create.useMutation({
    meta: { customFeedback: true },
    onSuccess: () => void utils.boards.invalidate(),
  });

  const items = palettes.data?.items ?? [];
  const folders = palettes.data?.folders ?? [];
  const folderCounts = new Map<string, number>();
  for (const p of items) folderCounts.set(p.folder, (folderCounts.get(p.folder) ?? 0) + 1);
  const unfiledCount = folderCounts.get("") ?? 0;

  // context action from grids: /palettes?extract=<fileId>. The param is dropped once
  // handled so refresh / back-navigation doesn't re-extract and reopen the editor.
  const extractId = params.get("extract");
  useEffect(() => {
    if (!extractId) return;
    extract.mutate({ fileId: extractId, n: 4 }, {
      onSuccess: (colors) => setEditing({ name: "new palette", colors, folder: folder ?? "", sourceFileId: extractId }),
      onSettled: () => router.replace("/palettes"),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extractId]);

  const q = filter.trim().toLowerCase();
  const shown = items
    .filter((p) => (folder === null || p.folder === folder) && (!q || p.name.toLowerCase().includes(q)))
    .sort((a, b) => (sort === "name" ? a.name.localeCompare(b.name) : b.mtime - a.mtime));

  const copy = (hex: string) =>
    void copyText(hex).then((ok) => notify(ok ? { message: `Copied ${hex}` } : { message: "Could not copy to the clipboard.", error: true }));

  const open = (p: (typeof items)[number]) =>
    setEditing({ name: p.name, colors: p.colors, folder: p.folder, sourceFileId: p.sourceFileId, orig: { name: p.name, folder: p.folder } });

  const findMatchingImages = (colors: string[]) => {
    if (!colors.length) return;
    const tokens = [{ kind: "tag", tag: `color:${colors.join(",")}`, negate: false, exact: false, or: false, wildcard: false }];
    router.push(`/search?q=${encodeURIComponent(JSON.stringify(tokens))}`);
  };

  // drag a palette card onto Unfiled or any sidebar folder row to move it
  const dropPaletteInto = (toFolder: string) => {
    const d = dragPal.current;
    dragPal.current = null;
    setDropOnUnfiled(false);
    if (d && d.folder !== toFolder) move.mutate({ name: d.name, fromFolder: d.folder, toFolder });
  };

  // folders under `root` (or root itself) follow a rename/move/delete of root
  const under = (f: string, root: string) => f === root || f.startsWith(root + "/");

  return (
    <div className="flex min-h-0 flex-1">
      <SidePanel
        title="Palettes"
        actions={<NewFolderButton onClick={() => setNewFolderOpen(true)} />}
      >
        <FolderTree
          nodes={folderTree.data ?? []}
          storageKey="palettes"
          folderOnly
          selectedFolder={folder && folder !== "" ? folder : null}
          onSelectFolder={(path) => setFolder(path)}
          folderCount={(_f, path) => folderCounts.get(path) ?? 0}
          newFolderOpen={newFolderOpen}
          onNewFolderClose={() => setNewFolderOpen(false)}
          deleteFolderBody={(path) => (
            <>Delete folder <b>{path}</b>? Its palettes (including subfolders) move to unfiled.</>
          )}
          ops={{
            move: (v) =>
              moveFolder.mutate(v, {
                onSuccess: (moved) => {
                  if (!moved || moved.from === moved.to) return;
                  setFolder((cur) => (cur !== null && under(cur, moved.from) ? moved.to + cur.slice(moved.from.length) : cur));
                },
              }),
            createFolder: (v) => createFolder.mutate(v),
            renameFolder: (v) =>
              renameFolder.mutate(v, {
                onSuccess: (to) => {
                  setFolder((cur) => (cur !== null && under(cur, v.path) ? to + cur.slice(v.path.length) : cur));
                },
              }),
            deleteFolder: (v) =>
              deleteFolder.mutate(v, {
                onSuccess: () => {
                  setFolder((cur) => (cur !== null && under(cur, v.path) ? "" : cur));
                },
              }),
          }}
          externalDrop={{
            canDrop: (e) => e.dataTransfer.types.includes(PALETTE_DRAG),
            onDrop: (_e, targetFolder) => dropPaletteInto(targetFolder ?? ""),
          }}
          header={
            <>
              <TreeRow
                name="All palettes"
                selected={folder === null}
                onSelect={() => setFolder(null)}
                count={items.length}
                closeMobileDrawer
                scrollSelectedIntoView={false}
              />
              <TreeRow
                name="Unfiled"
                selected={folder === ""}
                onSelect={() => setFolder("")}
                count={unfiledCount}
                closeMobileDrawer
                dropState={dropOnUnfiled ? "inside" : null}
                scrollSelectedIntoView={false}
                onDragOver={(e) => {
                  if (!e.dataTransfer.types.includes(PALETTE_DRAG)) return;
                  e.preventDefault();
                  setDropOnUnfiled(true);
                }}
                onDragLeave={() => setDropOnUnfiled(false)}
                onDrop={(e) => {
                  e.stopPropagation();
                  if (!e.dataTransfer.types.includes(PALETTE_DRAG)) return;
                  e.preventDefault();
                  dropPaletteInto("");
                }}
              />
              {(folderTree.data?.length ?? 0) > 0 && <div className="tree-divider" />}
            </>
          }
        />
      </SidePanel>

      <main
        className="scroll-thin min-w-0 flex-1 overflow-y-auto p-3 sm:p-6"
        onScroll={(e) => {
          const el = e.currentTarget;
          mobileChrome.reportScroll(el.scrollTop, el.clientHeight, el.scrollHeight);
        }}
      >
        <header className="page-header page-header-inset">
          <div>
            <h1>Palettes</h1>
            <p>
              {folder === null ? "All" : folder || "Unfiled"} · {shown.length} {shown.length === 1 ? "palette" : "palettes"}
              {extract.isPending && " · Extracting colors…"}
            </p>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:gap-3">
          <input className="input min-w-0 flex-1 sm:flex-none" type="search" placeholder="Filter…" aria-label="Filter palettes" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <select className="input" aria-label="Sort palettes" value={sort} onChange={(e) => setSort(e.target.value as "name" | "date")}>
            <option value="name">Name</option>
            <option value="date">Date</option>
          </select>
          <button
            className="btn primary ml-auto"
            onClick={() => setEditing({ name: "new palette", colors: ["#888888", "#aaaaaa", "#cccccc", "#eeeeee"], folder: folder ?? "" })}
          >
            New palette
          </button>
          </div>
        </header>
        <div className="palette-card-grid">
          {shown.map((p) => (
            <div
              key={`${p.folder}/${p.name}`}
              className={`pcard ${draggingKey === `${p.folder}/${p.name}` ? "dragging" : ""}`}
              draggable
              tabIndex={0}
              aria-label={`Open palette ${p.name}`}
              onDragStart={(e) => {
                dragPal.current = { name: p.name, folder: p.folder };
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData(PALETTE_DRAG, `${p.folder}/${p.name}`);
                setTranslucentDragImage(e);
                setDraggingKey(`${p.folder}/${p.name}`);
              }}
              onDragEnd={() => { dragPal.current = null; setDropOnUnfiled(false); setDraggingKey(null); }}
              onDoubleClick={() => open(p)}
              onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) open(p); }}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ p, x: e.clientX, y: e.clientY });
              }}
            >
              <div className="stripes">
                {p.colors.map((c, i) => (
                  <div
                    key={i}
                    style={{ background: c, color: contrast(c) }}
                    title={`Copy ${c}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      copy(c);
                    }}
                  >
                    <span>{c}</span>
                  </div>
                ))}
              </div>
              <div className="pcard-foot">
                <button type="button" className="pname" title="Open" onClick={() => open(p)}>
                  <span className="truncate">{p.name}</span>
                  {folder === null && p.folder && <span className="pfolder">{p.folder}</span>}
                </button>
                <button
                  type="button"
                  className="pcard-menu"
                  aria-label={`Actions for ${p.name}`}
                  title="Palette actions"
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    setMenu({ p, x: r.left, y: r.bottom });
                  }}
                >
                  <Icon name="more" size={16} />
                </button>
              </div>
            </div>
          ))}
        </div>
        {shown.length === 0 && (
          <p className="text-sm text-fg-subtle">
            {q ? "No palettes match the filter." : "No palettes here. Right-click an image anywhere → Create palette."}
          </p>
        )}
      </main>

      {editing && (
        <PaletteEditor
          editing={editing}
          folders={folders}
          saving={saving}
          extracting={extract.isPending}
          onExtract={(n) => extract.mutateAsync({ fileId: editing.sourceFileId!, n })}
          onFindMatching={findMatchingImages}
          onSave={async (e) => {
            const isEdit = !!e.orig && e.orig.name === e.name && e.orig.folder === e.folder;
            try {
              const saved = await save.mutateAsync({ name: e.name, colors: e.colors, folder: e.folder, sourceFileId: e.sourceFileId, overwrite: isEdit });
              if (e.orig && !isEdit) await del.mutateAsync(e.orig);
              if (saved !== e.name) notify({ message: `Name taken, saved as “${saved}”.` });
              setEditing(null);
            } catch { /* mutation feedback reports failures; keep the editor open */ }
          }}
          onClose={() => { if (!saving) setEditing(null); }}
        />
      )}
      {menu && (() => {
        const pal = items.find((x) => x.name === menu.p.name && x.folder === menu.p.folder);
        const palColors = pal?.colors ?? [];
        return (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            onClose={() => setMenu(null)}
            items={[
              { label: "Find matching images", onClick: () => findMatchingImages(palColors) },
              {
                label: "Add to board",
                disabled: palColors.length === 0,
                submenu: [
                  ...(boardsQ.data ?? []).map((b) => ({
                    label: b.name,
                    onClick: () => addPaletteToBoard.mutate({ name: b.name, palette: { name: menu.p.name, colors: palColors } }),
                  })),
                  {
                    label: "New board…",
                    onClick: () => setNewBoardFor({ name: menu.p.name, colors: palColors }),
                  },
                ],
              },
              {
                label: "Export",
                submenu: [
                  { label: "PNG image (.png)", onClick: () => exportPng(menu.p.name, palColors) },
                  { label: "Krita / GIMP (.gpl)", onClick: () => exportGpl(menu.p.name, palColors) },
                  { label: "Adobe / CSP (.ase)", onClick: () => exportAse(menu.p.name, palColors) },
                  { label: "Procreate (.swatches)", onClick: () => exportProcreateSwatches(menu.p.name, palColors) },
                ],
              },
              "sep",
              { label: "Move to folder…", onClick: () => setMoveOf(menu.p) },
              { label: "Delete…", onClick: () => setDeleteOf(menu.p), danger: true },
            ]}
          />
        );
      })()}
      {moveOf && (
        <FolderPicker
          folders={folders}
          current={moveOf.folder}
          onPick={(f) => move.mutate({ name: moveOf.name, fromFolder: moveOf.folder, toFolder: f })}
          onClose={() => setMoveOf(null)}
        />
      )}
      {newBoardFor && (
        <PromptDialog
          title={`Add “${newBoardFor.name}” to new board`}
          label="Board name"
          onSubmit={(boardName) => {
            const palette = newBoardFor;
            createBoard.mutate(
              { name: boardName },
              { onSuccess: (stored) => addPaletteToBoard.mutate({ name: stored, palette }) },
            );
          }}
          onClose={() => setNewBoardFor(null)}
        />
      )}
      {deleteOf && (
        <ConfirmDialog
          title="Delete palette"
          body={<>Delete <b>{deleteOf.name}</b>?</>}
          confirmLabel="Delete"
          danger
          onConfirm={() => del.mutate(deleteOf)}
          onClose={() => setDeleteOf(null)}
        />
      )}
    </div>
  );
}

function FolderPicker({ folders, current, onPick, onClose }: { folders: string[]; current: string; onPick: (f: string) => void; onClose: () => void }) {
  const [custom, setCustom] = useState("");
  return (
    <Dialog title="Move to folder" onClose={onClose}>
      <div className="mb-2 flex flex-col gap-1">
        {["" as string, ...folders].filter((f) => f !== current).map((f) => (
          <button key={f} className="btn" style={{ textAlign: "left" }} onClick={() => { onPick(f); onClose(); }}>
            {f === "" ? "(unfiled)" : f}
          </button>
        ))}
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (custom.trim()) { onPick(custom.trim()); onClose(); }
        }}
      >
        <input className="input flex-1" placeholder="New folder…" value={custom} onChange={(e) => setCustom(e.target.value)} />
        <button className="btn primary" type="submit">Move</button>
      </form>
    </Dialog>
  );
}

function PaletteEditor({
  editing,
  folders,
  saving,
  extracting,
  onExtract,
  onFindMatching,
  onSave,
  onClose,
}: {
  editing: Editing;
  folders: string[];
  saving: boolean;
  extracting: boolean;
  onExtract: (n: number) => Promise<string[]>;
  onFindMatching: (colors: string[]) => void;
  onSave: (e: Editing) => Promise<void>;
  onClose: () => void;
}) {
  const notify = useActionFeedback();
  const [e, setE] = useState(editing);
  const [picking, setPicking] = useState<number | null>(null);
  const [canvasReady, setCanvasReady] = useState(false);
  const [editHex, setEditHex] = useState<number | null>(null);
  const [hexDraft, setHexDraft] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [extractN, setExtractN] = useState(editing.colors.length);
  const [showWheel, setShowWheel] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [exportMenu, setExportMenu] = useState<{ x: number; y: number } | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragColor = useRef<number | null>(null);

  const hasEyeDropper = typeof window !== "undefined" && "EyeDropper" in window;
  const canPick = hasEyeDropper || !!e.sourceFileId;
  const hexInvalid = editHex !== null && normalizeHex(hexDraft) === null;
  const dirty = e.name !== editing.name || e.folder !== editing.folder || e.colors.join() !== editing.colors.join();

  const setColor = (i: number, hex: string) => setE((s) => ({ ...s, colors: s.colors.map((c, j) => (j === i ? hex : c)) }));

  const reorder = (from: number, to: number) => {
    if (from === to || from < 0 || from >= e.colors.length || to < 0 || to >= e.colors.length) return;
    setE((s) => ({ ...s, colors: reorderColor(s.colors, from, to) }));
    setActiveIdx((cur) => {
      if (cur === from) return to;
      if (from < cur && to >= cur) return cur - 1;
      if (from > cur && to <= cur) return cur + 1;
      return cur;
    });
    setEditHex(null);
    setPicking(null);
  };

  // Escape / Cancel: back out of picking first, then confirm before dropping edits
  const requestClose = () => {
    if (picking !== null) { setPicking(null); return; }
    if (saving) return;
    if (dirty) setConfirmDiscard(true);
    else onClose();
  };

  // Escape while focus is outside the dialog (e.g. on the page body after a
  // click on a stripe) — the Dialog's own handler only sees focused keys
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  useEffect(() => {
    if (confirmDiscard) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.defaultPrevented) return;
      if (document.activeElement?.closest(".dialog")) return;
      requestCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [confirmDiscard]);

  // draw source image for eyedropper fallback (canvas overlays the thumb, so no swap/flicker).
  // Samples the same thumbnail that's displayed; clicks are ignored until it's drawn.
  useEffect(() => {
    setCanvasReady(false);
    if (picking === null || !e.sourceFileId || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    let live = true;
    const img = new Image();
    img.onload = () => {
      if (!live) return;
      canvas.width = Math.min(img.naturalWidth, 600);
      canvas.height = Math.round((canvas.width / img.naturalWidth) * img.naturalHeight);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      setCanvasReady(true);
    };
    img.src = thumbUrl(e.sourceFileId);
    return () => { live = false; };
  }, [picking, e.sourceFileId]);

  const pickFromCanvas = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !ctx || picking === null || !canvasReady) return;
    const rect = canvas.getBoundingClientRect();
    const x = Math.floor(((ev.clientX - rect.left) / rect.width) * canvas.width);
    const y = Math.floor(((ev.clientY - rect.top) / rect.height) * canvas.height);
    const [r, g, b] = ctx.getImageData(x, y, 1, 1).data;
    setColor(picking, `#${[r, g, b].map((v) => (v ?? 0).toString(16).padStart(2, "0")).join("")}`);
    setPicking(null);
  };

  const pickWithEyeDropper = async (i: number) => {
    if (hasEyeDropper) {
      try {
        const EyeDropperCtor = (
          window as unknown as { EyeDropper: new () => { open(): Promise<{ sRGBHex: string }> } }
        ).EyeDropper;
        const res = await new EyeDropperCtor().open();
        const hex = normalizeHex(res.sRGBHex);
        if (hex) setColor(i, hex);
        return;
      } catch {
        return; // cancelled
      }
    }
    if (e.sourceFileId) setPicking(i);
  };

  /** Enter commits only valid hex; blur commits valid hex and otherwise reverts. */
  const commitHex = (revertInvalid: boolean) => {
    if (editHex === null) return;
    const hex = normalizeHex(hexDraft);
    if (hex) setColor(editHex, hex);
    if (hex || revertInvalid) setEditHex(null);
  };

  const reExtract = async () => {
    try {
      const colors = await onExtract(extractN);
      setE((s) => ({ ...s, colors }));
      setActiveIdx(0);
      setEditHex(null);
      setPicking(null);
    } catch { /* mutation feedback reports failures */ }
  };

  const copy = (hex: string) =>
    void copyText(hex).then((ok) => notify(ok ? { message: `Copied ${hex}` } : { message: "Could not copy to the clipboard.", error: true }));

  return (
    <>
    <Dialog title="Palette" onClose={requestClose} wide={1620} autoFocus={false}>
      <fieldset disabled={saving} inert={saving} className="contents">
      <div className="mb-3 flex flex-wrap gap-2">
        <input className="input min-w-0 flex-1 basis-40" aria-label="Palette name" value={e.name} onChange={(ev) => setE({ ...e, name: ev.target.value })} />
        <select className="input max-w-full" aria-label="Folder" value={e.folder} onChange={(ev) => setE({ ...e, folder: ev.target.value })}>
          <option value="">(unfiled)</option>
          {folders.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>
      </div>

      <div className="palette-editor-body mb-4 flex gap-4">
        {/* full-height preview stripes; rows compress as colors are added */}
        <div className="flex min-w-0 flex-1 flex-col overflow-y-auto rounded">
          {e.colors.map((c, i) => (
            <div
              key={i}
              className="palette-stripe-row flex min-h-10 flex-1 flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1"
              onDragOver={(ev) => {
                if (dragColor.current !== null) {
                  ev.preventDefault();
                  ev.dataTransfer.dropEffect = "move";
                }
              }}
              onDrop={(ev) => {
                ev.preventDefault();
                if (dragColor.current !== null) reorder(dragColor.current, i);
                dragColor.current = null;
              }}
              onClick={() => setActiveIdx(i)}
              style={{
                background: c,
                color: contrast(c),
                outline: picking === i || (showWheel && activeIdx === i) ? "2px solid var(--accent)" : "none",
                outlineOffset: -2,
              }}
            >
              <button
                type="button"
                className="grid h-8 w-8 shrink-0 cursor-grab place-items-center rounded opacity-70 hover:opacity-100 active:cursor-grabbing"
                aria-label={`Reorder color ${i + 1}`}
                title="Drag to reorder, or use Arrow Up / Down"
                draggable
                onDragStart={(ev) => {
                  dragColor.current = i;
                  ev.dataTransfer.effectAllowed = "move";
                  ev.dataTransfer.setData("text/plain", String(i));
                  ev.dataTransfer.setDragImage(ev.currentTarget.parentElement!, 16, 16);
                }}
                onDragEnd={() => { dragColor.current = null; }}
                onKeyDown={(ev) => {
                  if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
                    ev.preventDefault();
                    const to = i + (ev.key === "ArrowUp" ? -1 : 1);
                    reorder(i, to);
                    if (to >= 0 && to < e.colors.length) {
                      ev.currentTarget.closest(".palette-editor-body")?.querySelector<HTMLButtonElement>(`[aria-label="Reorder color ${to + 1}"]`)?.focus();
                    }
                  }
                }}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  {[5, 12, 19].map((y) => <g key={y}><circle cx="9" cy={y} r="1.5" /><circle cx="15" cy={y} r="1.5" /></g>)}
                </svg>
              </button>
              <span
                className={`inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded px-1 font-mono text-[10px] font-bold ${showWheel && activeIdx === i ? "ring-1 ring-current" : "opacity-75"}`}
                style={{ background: showWheel && activeIdx === i ? "rgba(0,0,0,.35)" : "rgba(0,0,0,.18)" }}
                title={`Swatch #${i + 1}`}
              >
                {i + 1}
              </span>
              {editHex === i ? (
                <input
                  className={`w-20 rounded bg-transparent font-mono text-[11px] text-inherit outline-none ${hexInvalid ? "ring-2 ring-danger" : ""}`}
                  aria-label={`Hex for color ${i + 1}`}
                  aria-invalid={hexInvalid}
                  title={hexInvalid ? "Enter a hex color like #a1b2c3 or abc" : undefined}
                  value={hexDraft}
                  autoFocus
                  onChange={(ev) => setHexDraft(ev.target.value)}
                  onBlur={() => commitHex(true)}
                  onKeyDown={(ev) => {
                    if (ev.key === "Enter") commitHex(false);
                    if (ev.key === "Escape") {
                      ev.stopPropagation(); // don't close the dialog
                      setEditHex(null);
                    }
                  }}
                />
              ) : (
                <span className="font-mono text-[11px]">{c}</span>
              )}
              <span className="ml-auto flex flex-wrap items-center gap-1">
                <StripeBtn label="Move color up" disabled={i === 0} onClick={() => reorder(i, i - 1)}>
                  <Icon name="up" size={14} />
                </StripeBtn>
                <StripeBtn label="Move color down" disabled={i === e.colors.length - 1} onClick={() => reorder(i, i + 1)}>
                  <Icon name="down" size={14} />
                </StripeBtn>
                <StripeBtn label="Copy hex" onClick={() => copy(c)}><CopyIcon /></StripeBtn>
                <StripeBtn label="Edit hex" onClick={() => { setHexDraft(c); setEditHex(i); }}><PencilIcon /></StripeBtn>
                {/* native picker: works in every browser and needs no source image */}
                <label
                  title="Choose color"
                  className="relative grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded opacity-70 hover:opacity-100 [&>svg]:h-4 [&>svg]:w-4"
                  style={{ background: "rgba(0,0,0,.25)" }}
                >
                  <input
                    type="color"
                    aria-label={`Choose color ${i + 1}`}
                    className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                    value={c}
                    onChange={(ev) => setColor(i, ev.target.value.toLowerCase())}
                  />
                  <SwatchIcon />
                </label>
                {canPick && (
                  <StripeBtn label={e.sourceFileId && !hasEyeDropper ? "Pick from image" : "Eyedropper"} onClick={() => void pickWithEyeDropper(i)}><DropperIcon /></StripeBtn>
                )}
                <StripeBtn
                  label="Remove"
                  disabled={e.colors.length <= 1}
                  onClick={() => {
                    setEditHex(null);
                    setPicking(null);
                    setActiveIdx((cur) => {
                      if (i < cur) return cur - 1;
                      if (i === cur) return Math.max(0, Math.min(cur, e.colors.length - 2));
                      return cur;
                    });
                    setE({ ...e, colors: e.colors.filter((_, j) => j !== i) });
                  }}
                ><XIcon /></StripeBtn>
              </span>
            </div>
          ))}
        </div>

        {/* referenced image, side by side with the stripes; a canvas overlays it while picking */}
        {e.sourceFileId && (
          <div className="relative h-full flex-none" style={{ maxWidth: showWheel ? "42%" : "60%" }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={thumbUrl(e.sourceFileId)} className="h-full w-auto max-w-full rounded object-contain" alt="" />
            {picking !== null && (
              <>
                <canvas
                  ref={canvasRef}
                  className="absolute inset-0 h-full w-full rounded"
                  style={{ cursor: canvasReady ? "crosshair" : "progress" }}
                  onClick={pickFromCanvas}
                />
                <div
                  className="absolute left-2 top-2 flex items-center gap-2 rounded bg-surface-1 px-2 py-1 text-xs text-fg-muted shadow"
                >
                  <span>{canvasReady ? `Tap to pick color ${picking + 1}` : "Loading…"}</span>
                  <button type="button" className="btn sm" onClick={() => setPicking(null)}>Cancel</button>
                </div>
              </>
            )}
          </div>
        )}

        {showWheel && (
          <ColorWheelPanel
            colors={e.colors}
            activeIdx={activeIdx}
            onSelectIdx={setActiveIdx}
            onChangeColor={setColor}
            onAddColor={(hex) => {
              if (e.colors.length >= MAX_PALETTE_COLORS) return;
              setE((s) => ({ ...s, colors: [...s.colors, hex] }));
              setActiveIdx(e.colors.length);
            }}
            onAddMany={(hexes) => {
              if (!hexes.length) return;
              setE((s) => ({ ...s, colors: [...s.colors, ...hexes].slice(0, MAX_PALETTE_COLORS) }));
            }}
          />
        )}
      </div>
      </fieldset>

      <div className="flex flex-wrap items-center gap-2">
        <button
          className="btn"
          disabled={saving || e.colors.length >= MAX_PALETTE_COLORS}
          onClick={() => {
            setE({ ...e, colors: [...e.colors, "#888888"] });
            setActiveIdx(e.colors.length);
          }}
        >
          + Add color
        </button>
        {e.sourceFileId && (
          <span className="flex items-center gap-1">
            <select
              className="input"
              aria-label="Number of colors to extract"
              value={extractN}
              disabled={saving || extracting}
              onChange={(ev) => setExtractN(Number(ev.target.value))}
            >
              {Array.from({ length: MAX_PALETTE_COLORS }, (_, k) => k + 1).map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            <button className="btn" disabled={saving || extracting} onClick={() => void reExtract()}>
              {extracting ? "Extracting…" : "Re-extract"}
            </button>
          </span>
        )}
        <button
          type="button"
          className={`btn ${showWheel ? "primary" : ""}`}
          aria-pressed={showWheel}
          disabled={saving}
          onClick={() => setShowWheel((v) => !v)}
        >
          Color wheel
        </button>
        <button
          type="button"
          className="btn"
          disabled={saving || e.colors.length === 0}
          onClick={() => onFindMatching(e.colors)}
        >
          Find matching images
        </button>
        <button
          type="button"
          className="btn"
          disabled={saving}
          onClick={(ev) => {
            const r = ev.currentTarget.getBoundingClientRect();
            setExportMenu({ x: r.left, y: r.bottom + 6 });
          }}
        >
          Export ▾
        </button>
        <div className="ml-auto flex items-center gap-2">
          <button className="btn" aria-disabled={saving} onClick={requestClose}>Cancel</button>
          <button className="btn primary" disabled={saving || !e.name.trim()} onClick={() => void onSave(e)}>{saving ? "Saving…" : "Save"}</button>
        </div>
      </div>
    </Dialog>
    {exportMenu && (
      <ContextMenu
        x={exportMenu.x}
        y={exportMenu.y}
        onClose={() => setExportMenu(null)}
        items={[
          { label: "PNG image (.png)", onClick: () => exportPng(e.name, e.colors) },
          { label: "Krita / GIMP (.gpl)", onClick: () => exportGpl(e.name, e.colors) },
          { label: "Adobe / CSP (.ase)", onClick: () => exportAse(e.name, e.colors) },
          { label: "Procreate (.swatches)", onClick: () => exportProcreateSwatches(e.name, e.colors) },
        ]}
      />
    )}
    {confirmDiscard && (
      <ConfirmDialog
        title="Discard changes?"
        body="This palette has unsaved changes."
        confirmLabel="Discard"
        danger
        onConfirm={onClose}
        onClose={() => setConfirmDiscard(false)}
      />
    )}
    </>
  );
}

/** Icon button inline on a preview stripe (inherits the stripe's contrast color). */
function StripeBtn({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={(ev) => {
        ev.stopPropagation();
        onClick();
      }}
      className="grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded opacity-70 hover:opacity-100 disabled:opacity-30 [&>svg]:h-4 [&>svg]:w-4"
      style={{ color: "inherit", background: "rgba(0,0,0,.25)", border: 0, padding: 0 }}
    >
      {children}
    </button>
  );
}

function CopyIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}
function PencilIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
    </svg>
  );
}
function DropperIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="m2 22 1-4 9.5-9.5 3 3L6 21l-4 1z" />
      <path d="m14.5 5.5 3-3a2.12 2.12 0 1 1 3 3l-3 3" />
    </svg>
  );
}
function SwatchIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a9 9 0 0 0 0 18Z" fill="currentColor" />
    </svg>
  );
}
function XIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

/** Replace the browser's drag ghost with a 50%-opacity copy of the card (as
 *  the queue grid does for tiles) so the folder rows underneath stay visible.
 *  The clone only lives for the snapshot. */
function setTranslucentDragImage(e: React.DragEvent<HTMLElement>) {
  const r = e.currentTarget.getBoundingClientRect();
  const ghost = e.currentTarget.cloneNode(true) as HTMLElement;
  ghost.classList.add("drag-ghost");
  ghost.style.width = `${r.width}px`;
  ghost.style.height = `${r.height}px`;
  document.body.appendChild(ghost);
  e.dataTransfer.setDragImage(ghost, e.clientX - r.left, e.clientY - r.top);
  setTimeout(() => ghost.remove(), 0);
}
