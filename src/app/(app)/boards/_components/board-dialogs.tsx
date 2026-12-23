"use client";

import { useState } from "react";
import { api } from "refr/trpc/react";
import { Dialog } from "refr/app/_components/dialog";

/** Pick a saved palette or extract one from the board's images to pin onto the canvas. */
export function BoardPaletteDialog({
  boardName,
  extractFileIds,
  selectedCount,
  onPick,
  onClose,
}: {
  boardName: string;
  extractFileIds: string[];
  selectedCount: number;
  onPick: (palette: { name: string; colors: string[] }) => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [count, setCount] = useState(5);
  const listQ = api.palettes.list.useQuery();
  const extractM = api.palettes.extractMany.useMutation();

  const q = filter.trim().toLowerCase();
  const items = (listQ.data?.items ?? []).filter(
    (p) => !q || p.name.toLowerCase().includes(q) || p.folder.toLowerCase().includes(q),
  );

  const handleExtract = () => {
    if (!extractFileIds.length) return;
    extractM.mutate(
      { fileIds: extractFileIds, n: count },
      {
        onSuccess: (colors) => {
          onPick({ name: selectedCount > 0 ? `${boardName} (selection)` : boardName, colors });
          onClose();
        },
      },
    );
  };

  return (
    <Dialog title="Pin palette to board" onClose={onClose}>
      <div className="flex flex-col gap-4">
        {extractFileIds.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-subtle bg-surface-1 p-3">
            <div className="flex flex-col">
              <span className="text-sm font-medium">
                Extract from {selectedCount > 0 ? `${selectedCount} selected image${selectedCount === 1 ? "" : "s"}` : "board images"}
              </span>
              <span className="text-xs text-fg-muted">Samples dominant colors into a pinned swatch bar</span>
            </div>
            <div className="flex items-center gap-2">
              <select
                className="input"
                style={{ width: "auto", padding: "5px 8px" }}
                aria-label="Number of colors"
                value={count}
                onChange={(e) => setCount(Number(e.target.value))}
              >
                {[3, 4, 5, 6, 8].map((n) => (
                  <option key={n} value={n}>{n} colors</option>
                ))}
              </select>
              <button type="button" className="btn primary" disabled={extractM.isPending} onClick={handleExtract}>
                {extractM.isPending ? "Extracting…" : "Extract"}
              </button>
            </div>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">Saved palettes</span>
            <input
              className="input min-w-0 flex-1 sm:w-44 sm:flex-none"
              style={{ padding: "5px 8px" }}
              placeholder="Filter palettes…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          <div className="scroll-thin flex max-h-64 flex-col gap-1.5 overflow-y-auto pr-1">
            {listQ.isLoading && <p className="py-4 text-center text-xs text-fg-subtle">Loading…</p>}
            {!listQ.isLoading && items.length === 0 && (
              <p className="py-4 text-center text-xs text-fg-subtle">
                {q ? "No matching palettes." : "No saved palettes yet."}
              </p>
            )}
            {items.map((p) => (
              <button
                key={`${p.folder}/${p.name}`}
                type="button"
                className="flex items-center gap-3 rounded-lg border border-line-subtle bg-surface-1 p-2 text-left transition hover:border-line-strong hover:bg-surface-2"
                onClick={() => { onPick({ name: p.name, colors: p.colors }); onClose(); }}
              >
                <div className="flex h-7 w-28 flex-none overflow-hidden rounded border border-line-subtle">
                  {p.colors.map((hex, i) => (
                    <span key={i} className="flex-1" style={{ background: hex }} />
                  ))}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{p.name}</div>
                  {p.folder && <div className="truncate text-xs text-fg-subtle">{p.folder}</div>}
                </div>
              </button>
            ))}
          </div>
        </div>

        <div className="flex justify-end">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Dialog>
  );
}

const PRESET_SECONDS: { label: string; value: number | null }[] = [
  { label: "Untimed", value: null },
  { label: "30s", value: 30 },
  { label: "1m", value: 60 },
  { label: "2m", value: 120 },
  { label: "5m", value: 300 },
  { label: "10m", value: 600 },
];

/** Quick-start options for running a timed practice session directly from a board's images. */
export function BoardSessionDialog({
  boardName,
  allCount,
  selectedCount,
  onStart,
  onClose,
}: {
  boardName: string;
  allCount: number;
  selectedCount: number;
  onStart: (opts: { seconds: number | null; autoScroll: boolean; shuffle: boolean; onlySelected: boolean }) => void;
  onClose: () => void;
}) {
  const [seconds, setSeconds] = useState<number | null>(120);
  const [autoScroll, setAutoScroll] = useState(true);
  const [shuffle, setShuffle] = useState(true);
  const [onlySelected, setOnlySelected] = useState(selectedCount >= 2);

  const total = onlySelected && selectedCount >= 2 ? selectedCount : allCount;

  return (
    <Dialog title={`Study session · ${boardName}`} onClose={onClose}>
      <div className="flex flex-col gap-4">
        {selectedCount >= 2 && (
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={onlySelected} onChange={(e) => setOnlySelected(e.target.checked)} />
            Use only selected images ({selectedCount} of {allCount})
          </label>
        )}

        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-fg-muted">Time per image</span>
          <div className="flex flex-wrap gap-1.5">
            {PRESET_SECONDS.map((p) => (
              <button
                key={p.label}
                type="button"
                className={`btn ${seconds === p.value ? "primary" : ""}`}
                style={{ padding: "5px 11px", fontSize: 12 }}
                onClick={() => setSeconds(p.value)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={shuffle} onChange={(e) => setShuffle(e.target.checked)} />
            Shuffle image order
          </label>
          <label className={`flex items-center gap-2 text-sm ${seconds === null ? "opacity-45" : "cursor-pointer"}`}>
            <input
              type="checkbox"
              disabled={seconds === null}
              checked={autoScroll && seconds !== null}
              onChange={(e) => setAutoScroll(e.target.checked)}
            />
            Auto-advance when timer expires
          </label>
        </div>

        <div className="flex items-center justify-between pt-1">
          <span className="text-xs text-fg-subtle">{total} image{total === 1 ? "" : "s"}</span>
          <div className="flex gap-2">
            <button type="button" className="btn" onClick={onClose}>Cancel</button>
            <button
              type="button"
              className="btn primary"
              onClick={() => onStart({ seconds, autoScroll: seconds !== null && autoScroll, shuffle, onlySelected: onlySelected && selectedCount >= 2 })}
            >
              Start session
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
