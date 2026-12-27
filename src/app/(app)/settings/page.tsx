"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "refr/trpc/react";
import { ConfirmDialog } from "refr/app/_components/dialog";
import { useActionFeedback } from "refr/app/_components/action-feedback";
import { THEMES, ACCENTS, DENSITIES, type Theme, type Accent, type Density } from "refr/lib/themes";
import { DEFAULT_NAV_CONFIG, normalizeNavConfig, reorderNavPage, resolveAllNavPages, type NavConfig, type NavPageId } from "refr/lib/nav";
import { useMobileChrome } from "refr/app/_components/mobile-chrome";
import { formatRelativeAge, type ClusterStrictness } from "refr/lib/clusters";
import {
  ML_MODEL_PRESETS,
  findModelPreset,
  modelPresetKey,
  type MlModelPreset,
  type TagModelMode,
} from "refr/lib/ml-models";
import { Icon } from "refr/app/_components/icon";
import { Hint } from "refr/app/_components/hint";
import { TagInput } from "refr/app/_components/tag-input";
import { normalize } from "refr/lib/tag-names";
import { TagRulesEditor } from "./tag-rules";

const SECTIONS = [
  ["libraries", "Libraries"],
  ["timeline", "Timeline"],
  ["tags", "Tags"],
  ["workspace", "Workspace"],
  ["services", "Services & security"],
  ["backup", "Backup"],
  ["maintenance", "Maintenance"],
] as const;

function jumpTo(id: string, behavior: ScrollBehavior) {
  const el = document.getElementById(id);
  const scroller = el?.closest<HTMLElement>("[data-settings-scroller]");
  if (!el || !scroller) return;
  const margin = parseFloat(getComputedStyle(el).scrollMarginTop) || 0;
  const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - margin;
  scroller.scrollTo({ top, behavior });
}

export default function SettingsPage() {
  const settings = api.settings.get.useQuery();
  const mobileChrome = useMobileChrome();
  const utils = api.useUtils();
  const patch = api.settings.patch.useMutation({
    onSuccess: (_data, input) => {
      void utils.settings.get.invalidate();
      // libraries and exclusions decide what the main timeline shows
      if (input.timelineExclude || input.libraries) {
        void utils.files.invalidate();
        void utils.search.invalidate();
      }
    },
  });

  // Scroll the page's own scroller instead of using native #hash jumps: those scroll
  // every ancestor (including the overflow-hidden app shell) and push the rail off-screen.
  const loaded = !!settings.data;
  useEffect(() => {
    if (loaded && location.hash) jumpTo(location.hash.slice(1), "instant");
  }, [loaded]);

  if (!settings.data) return <p className="p-6 text-sm text-fg-subtle">Loading…</p>;
  const s = settings.data;

  const save = (p: Parameters<typeof patch.mutate>[0]) => patch.mutate(p);

  return (
    <div
      data-settings-scroller
      className="scroll-thin flex-1 overflow-y-auto p-3 sm:p-6"
      onScroll={(e) => {
        const el = e.currentTarget;
        mobileChrome.reportScroll(el.scrollTop, el.clientHeight, el.scrollHeight);
      }}
    >
      <header className="page-header page-header-inset"><div><h1>Settings</h1></div></header>
      <div className="settings-layout">
      <nav className="settings-nav" aria-label="Settings sections">
        {SECTIONS.map(([id, label]) => (
          <a
            key={id}
            href={`#${id}`}
            onClick={(e) => {
              e.preventDefault();
              history.replaceState(null, "", `#${id}`);
              jumpTo(id, "smooth");
            }}
          >
            {label}
          </a>
        ))}
      </nav>
      <div className="flex min-w-0 flex-col gap-6">
        <div className="settings-group" id="libraries"><h2>Libraries</h2>
        <Section title="Library paths" hint="Libraries are read-only. Removing a path keeps its files in the database until they vanish or you purge.">
          <LibraryList values={s.libraries} onChange={(libraries) => save({ libraries })} />
        </Section>

        <Section title="Scanning">
          <ScanControls scanTime={s.scanTime} onTimeChange={(scanTime) => save({ scanTime })} />
        </Section>

        <Section title="Background activity">
          <BackgroundStatus />
        </Section>
        </div>

        <div className="settings-group" id="timeline"><h2>Timeline</h2>
        <TimelineExclusions
          value={s.timelineExclude}
          aliases={s.libraries.flatMap((l) => (l.alias ? [l.alias.toLowerCase()] : []))}
          onChange={(timelineExclude) => save({ timelineExclude })}
        />
        </div>

        <div className="settings-group" id="tags"><h2>Tags</h2>
          <TagRulesEditor aliases={s.libraries.flatMap((l) => (l.alias ? [l.alias.toLowerCase()] : []))} />
        </div>

        <div className="settings-group" id="workspace"><h2>Workspace</h2>
        <Section title="Appearance">
          <AppearanceControls theme={s.theme} accent={s.accent} density={s.density} />
          <label className="mt-5 flex flex-wrap items-center gap-2 text-sm">
            Default thumbnail size
            <select
              className="input max-w-full min-w-0"
              value={s.defaultThumbnailSize}
              onChange={(e) => save({ defaultThumbnailSize: e.target.value as "small" | "medium" | "large" })}
            >
              <option value="small">Small</option>
              <option value="medium">Medium</option>
              <option value="large">Large</option>
            </select>
          </label>
          <label className="mt-2 flex flex-wrap items-center gap-2 text-sm">
            Default thumbnail layout
            <select
              className="input max-w-full min-w-0"
              value={s.defaultThumbnailLayout}
              onChange={(e) => save({ defaultThumbnailLayout: e.target.value as "horizontal" | "vertical" | "square" })}
            >
              <option value="horizontal">Rows (full)</option>
              <option value="vertical">Columns (full)</option>
              <option value="square">Square (cropped)</option>
            </select>
          </label>
          <label className="mt-2 flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={s.skipTagRemoveConfirm}
              onChange={(e) => save({ skipTagRemoveConfirm: e.target.checked })}
            />
            Skip confirmation when removing tags
          </label>
        </Section>

        <Section title="Navigation" hint="Reorder pages in the sidebar and mobile bar, or hide pages you don’t use. On mobile, the first four visible pages appear in the bottom bar.">
          <NavigationControls value={s.nav} onChange={(nav) => save({ nav })} />
        </Section>

        <Section title="Send-to destinations" hint="Existing filenames are skipped, never overwritten or renamed.">
          <DestinationList values={s.sendToPaths} onChange={(sendToPaths) => save({ sendToPaths })} />
        </Section>

        <section>
          <label className="flex flex-wrap items-center gap-2 text-sm">
            Session history per template
            <input
              className="input w-24"
              type="number"
              inputMode="numeric"
              min={1}
              defaultValue={s.sessionHistoryCap}
              onBlur={(e) => save({ sessionHistoryCap: Math.max(1, Number(e.target.value) || 1000) })}
            />
          </label>
        </section>

        </div>
        <div className="settings-group" id="services"><h2>Services & security</h2>
        <Section title="Password">
          <PasswordControls hasPassword={s.hasPassword} />
        </Section>

        <Section title="Semantic search (CLIP)">
          <MlControls ml={s.ml} />
        </Section>
        </div>
        <div className="settings-group" id="backup"><h2>Backup</h2>
        <Section title="Tags and notes" hint="Tags, favorites, sources and notes live only in the database. Export them as a .jsonl file; importing merges a file back in (matched by content, then path) and only ever adds.">
          <TagExportControls />
        </Section>
        <Section title="Database snapshots">
          <SnapshotControls enabled={s.backup.enabled} keep={s.backup.keep} onChange={(backup) => save({ backup })} />
        </Section>
        </div>
        <div className="settings-group" id="maintenance"><h2>Maintenance</h2>
          <MaintenanceControls />
        </div>
      </div>
      </div>
    </div>
  );
}

/** Theme / accent / density apply instantly via <html data-*> and roll back if the save fails. */
function AppearanceControls({ theme, accent, density }: { theme: Theme; accent: Accent; density: Density }) {
  const utils = api.useUtils();
  const patch = api.settings.patch.useMutation({ onSuccess: () => void utils.settings.get.invalidate() });
  const setFaviconAccent = (value: string) => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
    if (link) link.href = `/api/icon?accent=${encodeURIComponent(value)}`;
  };
  const apply = (key: "theme" | "accent" | "density", value: string, previous: string) => {
    document.documentElement.dataset[key] = value;
    if (key === "accent") setFaviconAccent(value);
    patch.mutate(
      { [key]: value },
      {
        onError: () => {
          document.documentElement.dataset[key] = previous;
          if (key === "accent") setFaviconAccent(previous);
        },
      },
    );
  };
  return (
    <div className="flex flex-col gap-5">
      <fieldset>
        <legend className="mb-2 text-xs text-fg-subtle">Theme</legend>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {THEMES.map((t) => (
            <button
              key={t}
              className="theme-choice"
              aria-pressed={theme === t}
              disabled={patch.isPending}
              onClick={() => apply("theme", t, theme)}
            >
              <div data-theme={t} className="theme-preview" aria-hidden="true">
                <div className="theme-preview-rail"><i /><i /><i /></div>
                <div className="theme-preview-content">
                  <i /><i />
                  <div className="theme-preview-tiles"><i /><i /><i /></div>
                  <div className="theme-preview-footer"><i /><b /></div>
                </div>
              </div>
              <div className="mt-2 px-1 pb-0.5">
                <div className="flex items-center justify-between text-xs font-medium capitalize">
                  <span>{t}</span>
                  {theme === t && <span className="text-accent"><Icon name="check" size={14} /></span>}
                </div>
              </div>
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="mb-2 text-xs text-fg-subtle">Accent</legend>
        <div className="accent-swatches">
          {ACCENTS.map((a) => (
            <button
              key={a}
              data-theme={theme}
              data-accent={a}
              className="accent-swatch"
              aria-pressed={accent === a}
              aria-label={`${a} accent`}
              title={a}
              disabled={patch.isPending}
              onClick={() => apply("accent", a, accent)}
            >
              {accent === a && <Icon name="check" size={14} />}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="mb-2 text-xs text-fg-subtle">Density</legend>
        <div className="seg" role="group" aria-label="Density" title="Spacing between thumbnails, row height, and corner rounding">
          {DENSITIES.map((d) => (
            <button
              key={d}
              className={`capitalize ${density === d ? "on" : ""}`}
              aria-pressed={density === d}
              disabled={patch.isPending}
              onClick={() => apply("density", d, density)}
            >
              {d}
            </button>
          ))}
        </div>
      </fieldset>
    </div>
  );
}

function NavigationControls({ value, onChange }: { value: NavConfig; onChange: (v: NavConfig) => void }) {
  const normalized = normalizeNavConfig(value);
  const pages = resolveAllNavPages(normalized);
  const dragIdx = useRef<number | null>(null);
  const [dragging, setDragging] = useState<number | null>(null);

  const move = (from: number, to: number) => {
    const nextOrder = reorderNavPage(normalized.order, from, to);
    if (nextOrder.join() !== normalized.order.join()) {
      onChange({ order: nextOrder, hidden: normalized.hidden });
    }
  };

  const toggleHidden = (id: NavPageId, currentlyHidden: boolean) => {
    const nextHidden = currentlyHidden
      ? normalized.hidden.filter((x) => x !== id)
      : [...normalized.hidden, id];
    onChange(normalizeNavConfig({ order: normalized.order, hidden: nextHidden }));
  };

  const isDefault =
    normalized.hidden.length === 0 &&
    normalized.order.every((id, i) => id === DEFAULT_NAV_CONFIG.order[i]);

  return (
    <div className="flex max-w-md flex-col gap-1.5">
      {pages.map((p, i) => (
        <div
          key={p.id}
          className={`flex items-center gap-2 rounded-md border border-line bg-surface-2 px-2.5 py-1.5 text-sm transition ${dragging === i ? "opacity-45" : ""}`}
          draggable
          onDragStart={(e) => {
            dragIdx.current = i;
            setDragging(i);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", p.id);
          }}
          onDragOver={(e) => {
            if (dragIdx.current === null) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
          }}
          onDrop={(e) => {
            e.preventDefault();
            if (dragIdx.current !== null) move(dragIdx.current, i);
            dragIdx.current = null;
            setDragging(null);
          }}
          onDragEnd={() => {
            dragIdx.current = null;
            setDragging(null);
          }}
        >
          <span className="cursor-grab text-fg-subtle" title="Drag to reorder" aria-hidden="true">
            <Icon name="more" size={14} />
          </span>
          <span className={p.hidden ? "text-fg-subtle opacity-50" : "text-fg-muted"}>
            <Icon name={p.icon} size={17} />
          </span>
          <span className={`min-w-0 flex-1 truncate font-medium ${p.hidden ? "text-fg-subtle line-through" : ""}`}>
            {p.label}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              className="btn ghost sm px-1.5"
              aria-label={`Move ${p.label} up`}
              title="Move up"
              disabled={i === 0}
              onClick={() => move(i, i - 1)}
            >
              <Icon name="up" size={14} />
            </button>
            <button
              type="button"
              className="btn ghost sm px-1.5"
              aria-label={`Move ${p.label} down`}
              title="Move down"
              disabled={i === pages.length - 1}
              onClick={() => move(i, i + 1)}
            >
              <Icon name="down" size={14} />
            </button>
            <button
              type="button"
              className={`btn sm ${p.hidden ? "" : "ghost"}`}
              aria-label={p.alwaysVisible ? `${p.label} is always visible` : p.hidden ? `Show ${p.label}` : `Hide ${p.label}`}
              aria-pressed={!p.hidden}
              disabled={p.alwaysVisible}
              title={p.alwaysVisible ? "Settings stays visible so you can restore hidden pages" : p.hidden ? "Show page" : "Hide page"}
              onClick={() => toggleHidden(p.id, p.hidden)}
            >
              <Icon name={p.hidden ? "eye-off" : "eye"} size={15} />
            </button>
          </div>
        </div>
      ))}
      {!isDefault && (
        <div className="mt-1">
          <button type="button" className="btn sm" onClick={() => onChange(DEFAULT_NAV_CONFIG)}>
            Reset to default
          </button>
        </div>
      )}
    </div>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-3 text-[13px] font-semibold text-fg-muted">
        {title}
        {hint && <Hint text={hint} />}
      </h3>
      {children}
    </section>
  );
}

type Destination = { path: string; alias?: string };

function DestinationList({ values, onChange }: { values: Destination[]; onChange: (v: Destination[]) => void }) {
  const [draft, setDraft] = useState("");
  return (
    <div className="flex flex-col gap-2">
      {values.map((v, i) => (
        <form
          key={`${i}:${v.path}:${v.alias ?? ""}`}
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const next = { path: (data.get("path") as string).trim(), alias: (data.get("alias") as string).trim() || undefined };
            if (next.path) onChange(values.map((value, j) => j === i ? next : value));
          }}
        >
          <input
            className="input min-w-40 flex-1"
            name="path"
            required
            aria-label={`Destination path ${i + 1}`}
            defaultValue={v.path}
          />
          <input
            className="input"
            name="alias"
            style={{ width: 130, padding: "5px 8px" }}
            aria-label={`Destination alias ${i + 1}`}
            title="Name shown in the Send to menu"
            placeholder="alias"
            defaultValue={v.alias ?? ""}
          />
          <button className="btn" type="submit">Save</button>
          <button className="btn" type="button" aria-label={`Remove destination ${v.path}`} onClick={() => onChange(values.filter((_, j) => j !== i))}><Icon name="close" /></button>
        </form>
      ))}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) { onChange([...values, { path: draft.trim() }]); setDraft(""); }
        }}
      >
        <input className="input flex-1" aria-label="New destination path" placeholder="/absolute/path" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button className="btn" type="submit">Add destination</button>
      </form>
    </div>
  );
}

function LibraryList({
  values,
  onChange,
}: {
  values: { path: string; alias?: string }[];
  onChange: (v: { path: string; alias?: string }[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const update = (i: number, patch: Partial<{ path: string; alias?: string }>) =>
    onChange(values.map((v, j) => (j === i ? { ...v, ...patch } : v)));
  return (
    <div className="flex flex-col gap-2">
      {values.map((v, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <code className="min-w-40 flex-1 overflow-hidden text-ellipsis rounded px-2 py-1 text-xs bg-fill">{v.path}</code>
          <input
            className="input"
            style={{ width: 130, padding: "5px 8px" }}
            placeholder="alias"
            title="Search this library with path:<alias>"
            defaultValue={v.alias ?? ""}
            onBlur={(e) => {
              const next = e.target.value.trim() || undefined;
              if (next !== v.alias) update(i, { alias: next });
            }}
          />
          <button className="btn" aria-label={`Remove library ${v.path}`} onClick={() => onChange(values.filter((_, j) => j !== i))}><Icon name="close" /></button>
        </div>
      ))}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) { onChange([...values, { path: draft.trim() }]); setDraft(""); }
        }}
      >
        <input className="input flex-1" placeholder="/absolute/path" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button className="btn" type="submit">Add library path</button>
      </form>
    </div>
  );
}

type TimelineExclude = { paths: string[]; tags: string[] };

/** Folders and tags kept out of the unfiltered main timeline. Files stay indexed
 *  and turn up in search, tag and folder views. */
function TimelineExclusions({
  value,
  aliases,
  onChange,
}: {
  value: TimelineExclude;
  /** lowercased library aliases, to flag entries whose library is gone */
  aliases: string[];
  onChange: (v: TimelineExclude) => void;
}) {
  const unresolved = (p: string) => !p.startsWith("/") && !aliases.includes(p.split("/")[0]!.toLowerCase());
  const addPath = (raw: string) => {
    const p = raw.trim().replace(/^path:/, "");
    if (p && !value.paths.includes(p)) onChange({ ...value, paths: [...value.paths, p] });
  };

  return (
    <>
      <Section title="Excluded folders" hint="A whole library (its alias or root path) or any folder inside one. A file stays on the timeline if it also has a copy outside every excluded folder.">
        <div className="flex flex-col gap-2">
          {value.paths.length > 0 && (
            <ul className="flex flex-col gap-1">
              {value.paths.map((p) => (
                <li key={p} className="flex flex-wrap items-center gap-2">
                  <code className="min-w-40 flex-1 overflow-hidden text-ellipsis rounded px-2 py-1 text-xs bg-fill">{p}</code>
                  {unresolved(p) && <span className="text-xs text-danger" title="No library has this alias, so nothing is excluded">No such library</span>}
                  <button className="btn" aria-label={`Show ${p} in the timeline again`} onClick={() => onChange({ ...value, paths: value.paths.filter((x) => x !== p) })}>
                    <Icon name="close" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="max-w-sm">
            <TagInput
              pathsOnly
              placeholder="alias, alias/folder or /absolute/path"
              onCommit={(raw, suggestion) => addPath(suggestion ?? raw)}
            />
          </div>
        </div>
      </Section>

      <Section title="Excluded tags" hint="Files carrying one of these tags, or a tag beneath it, stay off the timeline. Tag aliases are followed.">
        <div className="flex flex-col gap-2">
          <div className="max-w-sm">
            <TagInput
              placeholder="Exclude tag…"
              onCommit={(raw, suggestion) => {
                const t = normalize(suggestion ?? raw);
                if (t && !value.tags.includes(t)) onChange({ ...value, tags: [...value.tags, t] });
              }}
            />
          </div>
          {value.tags.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {value.tags.map((t) => (
                <span key={t} className="chip">
                  {t}
                  <button className="x" aria-label={`Show ${t} in the timeline again`} onClick={() => onChange({ ...value, tags: value.tags.filter((x) => x !== t) })}>
                    <Icon name="close" />
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <p className="text-xs text-fg-subtle">No excluded tags.</p>
          )}
        </div>
      </Section>
    </>
  );
}

function ScanControls({ scanTime, onTimeChange }: { scanTime: string | null; onTimeChange: (t: string | null) => void }) {
  const utils = api.useUtils();
  // The mutation only kicks off the background job and returns immediately —
  // suppress the generic "Done." and refetch status so polling picks it up.
  const scanNow = api.settings.scanNow.useMutation({
    meta: { customFeedback: true },
    onSuccess: () => {
      void utils.settings.scanStatus.invalidate();
      void utils.settings.thumbStatus.invalidate();
    },
  });
  const cancelScan = api.settings.cancelScan.useMutation({
    meta: { customFeedback: true },
    onSuccess: () => {
      void utils.settings.scanStatus.invalidate();
    },
  });
  const status = api.settings.scanStatus.useQuery(undefined, {
    refetchInterval: (q) => (q.state.data?.running ? 2000 : false),
  });
  const thumbs = api.settings.thumbStatus.useQuery(undefined, {
    refetchInterval: (q) => (q.state.data?.running || status.data?.running ? 2000 : false),
  });
  const wasScanning = useRef(false);
  useEffect(() => {
    const running = Boolean(status.data?.running);
    if (wasScanning.current && !running) {
      void utils.settings.thumbStatus.invalidate();
    }
    wasScanning.current = running;
  }, [status.data?.running, utils.settings.thumbStatus]);

  return (
    <div className="flex flex-col gap-3">
      <label className="flex flex-wrap items-center gap-2 text-sm">
        Nightly scan
        <select
          className="input"
          value={scanTime ?? "off"}
          onChange={(e) => onTimeChange(e.target.value === "off" ? null : e.target.value)}
        >
          <option value="off">Off</option>
          {Array.from({ length: 24 }, (_, h) => (
            <option key={h} value={`${String(h).padStart(2, "0")}:00`}>{String(h).padStart(2, "0")}:00</option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn" onClick={() => scanNow.mutate()} disabled={status.data?.running}>
          {status.data?.running ? "Scanning…" : "Scan now"}
        </button>
        {status.data?.running && (
          <button
            className="btn danger"
            onClick={() => cancelScan.mutate()}
            disabled={cancelScan.isPending || status.data.cancelling}
          >
            {status.data.cancelling ? "Cancelling…" : "Cancel"}
          </button>
        )}
        {status.data?.running && (
          <span className="text-xs text-fg-subtle">
            {status.data.phase} — {status.data.processed}/{status.data.total || "?"}
          </span>
        )}
        {status.data?.running && (
          <div className="h-1.5 flex-1 rounded bg-fill">
            <div
              className="h-1.5 rounded"
              style={{
                background: "var(--accent)",
                width: status.data.total ? `${Math.min(100, (status.data.processed / status.data.total) * 100)}%` : "30%",
                transition: "width .5s",
              }}
            />
          </div>
        )}
      </div>
      {thumbs.data?.running && (
        <div className="flex items-center gap-3">
          <span className="text-xs text-fg-subtle">
            {thumbs.data.total
              ? `Generating thumbnails — ${thumbs.data.processed}/${thumbs.data.total}`
              : "Checking thumbnails…"}
          </span>
          <div className="h-1.5 flex-1 rounded bg-fill">
            <div
              className="h-1.5 rounded"
              style={{
                background: "var(--accent)",
                width: thumbs.data.total ? `${Math.min(100, (thumbs.data.processed / thumbs.data.total) * 100)}%` : "30%",
                transition: "width .5s",
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function MaintenanceControls() {
  const utils = api.useUtils();
  const orphans = api.files.countOrphans.useQuery();
  const purge = api.files.purgeOrphans.useMutation({ onSuccess: () => void utils.files.countOrphans.invalidate() });
  const [purgeConfirm, setPurgeConfirm] = useState(false);
  const external = api.files.countExternal.useQuery();
  const purgeExternal = api.files.purgeExternal.useMutation({ onSuccess: () => void utils.files.countExternal.invalidate() });
  const [externalConfirm, setExternalConfirm] = useState(false);
  const purgeThumbs = api.files.purgeOrphanThumbs.useMutation();
  const [thumbsConfirm, setThumbsConfirm] = useState(false);
  const rebuildThumbs = api.files.rebuildThumbs.useMutation({
    onSuccess: () => void utils.settings.thumbStatus.invalidate(),
  });
  const [rebuildConfirm, setRebuildConfirm] = useState(false);
  return (
    <div className="maintenance-panel">
      <div>
        <button className="btn" onClick={() => setPurgeConfirm(true)} disabled={!orphans.data}>
          Purge vanished files
        </button>
        <span className="text-xs text-fg-subtle">
          {orphans.data ?? 0} files have no existing paths
        </span>
      </div>
      <div>
        <button className="btn" onClick={() => setExternalConfirm(true)} disabled={!external.data}>
          Remove images outside libraries
        </button>
        <span className="text-xs text-fg-subtle">
          {external.data ?? 0} images have no path in a current library
        </span>
      </div>
      <div>
        <button className="btn" onClick={() => setThumbsConfirm(true)}>Clear orphaned thumbnails</button>
        <span className="text-xs text-fg-subtle">
          {purgeThumbs.data !== undefined ? `Removed ${purgeThumbs.data} cached thumbnails` : "Deletes cached thumbnails with no matching image"}
        </span>
      </div>
      <div>
        <button className="btn" onClick={() => setRebuildConfirm(true)} disabled={rebuildThumbs.isPending}>Rebuild thumbnails</button>
        <span className="text-xs text-fg-subtle">
          {rebuildThumbs.isSuccess ? "Rebuilding thumbnails in the background" : "Re-reads photo orientation/dimensions and regenerates all thumbnails"}
        </span>
      </div>
      {purgeConfirm && (
        <ConfirmDialog
          title="Purge vanished files"
          body={<>Delete <b>{orphans.data}</b> database rows (and thumbnails) whose files no longer exist anywhere? Tags on them are lost forever.</>}
          confirmLabel="Purge"
          danger
          onConfirm={() => purge.mutate()}
          onClose={() => setPurgeConfirm(false)}
        />
      )}
      {externalConfirm && (
        <ConfirmDialog
          title="Remove images outside libraries"
          body={<>Delete <b>{external.data}</b> database rows (and thumbnails) that have no path in any current library? Tags on them are lost forever. Files on disk are not touched.</>}
          confirmLabel="Remove"
          danger
          onConfirm={() => purgeExternal.mutate()}
          onClose={() => setExternalConfirm(false)}
        />
      )}
      {thumbsConfirm && (
        <ConfirmDialog
          title="Clear orphaned thumbnails"
          body="Delete cached thumbnail files that don't match any image in the database? Missing thumbnails regenerate automatically."
          confirmLabel="Clear"
          danger
          onConfirm={() => purgeThumbs.mutate()}
          onClose={() => setThumbsConfirm(false)}
        />
      )}
      {rebuildConfirm && (
        <ConfirmDialog
          title="Rebuild thumbnails"
          body="Regenerate every cached thumbnail and re-check image dimensions from your library files? Runs in the background and may take a while for large libraries."
          confirmLabel="Rebuild"
          onConfirm={() => rebuildThumbs.mutate()}
          onClose={() => setRebuildConfirm(false)}
        />
      )}
    </div>
  );
}

/** Live view of whatever background work is running (scan, thumbs, ML). */
function BackgroundStatus() {
  const scan = api.settings.scanStatus.useQuery(undefined, {
    refetchInterval: (q) => (q.state.data?.running ? 2000 : false),
  });
  const thumbs = api.settings.thumbStatus.useQuery(undefined, {
    refetchInterval: (q) => (q.state.data?.running || scan.data?.running ? 2000 : false),
  });
  const colors = api.settings.colorStatus.useQuery(undefined, {
    refetchInterval: (q) => (q.state.data?.running ? 2000 : false),
  });
  const ml = api.ml.status.useQuery(undefined, {
    refetchInterval: (q) => {
      const d = q.state.data;
      if (!d?.enabled) return false;
      return d.state === "bootstrapping" || d.state === "starting" || d.embeddingRunning || d.tags?.warming
        ? 3000
        : false;
    },
  });
  const clusters = api.clusters.status.useQuery(undefined, {
    refetchInterval: (q) => (q.state.data?.running ? 2000 : false),
  });
  const rows: { label: string; detail: string }[] = [];
  if (scan.data?.running) rows.push({ label: "Scan", detail: `${scan.data.phase} — ${scan.data.processed}/${scan.data.total || "?"}` });
  if (thumbs.data?.running) {
    rows.push({
      label: "Thumbnails",
      detail: thumbs.data.total ? `${thumbs.data.processed}/${thumbs.data.total} generated` : "Checking…",
    });
  }
  if (colors.data?.running) rows.push({ label: "Color index", detail: `${colors.data.done}/${colors.data.total || "?"}` });
  if (ml.data?.enabled && (ml.data.state === "bootstrapping" || ml.data.state === "starting")) {
    rows.push({ label: "ML sidecar", detail: ml.data.state });
  } else if (ml.data?.embeddingRunning) {
    rows.push({ label: "Embeddings", detail: `${ml.data.embedded}/${ml.data.total}` });
  }
  if (clusters.data?.running) {
    rows.push({ label: "Visual groups", detail: `${clusters.data.percent}% — ${clusters.data.message ?? "building…"}` });
  }
  return (
    <div className="rounded-lg p-3 text-xs card">
      {rows.length === 0 ? (
        <span className="text-fg-subtle">Idle</span>
      ) : (
        rows.map((r) => (
          <div key={r.label} className="kv"><span>{r.label}</span><b>{r.detail}</b></div>
        ))
      )}
    </div>
  );
}

function PasswordControls({ hasPassword }: { hasPassword: boolean }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const utils = api.useUtils();
  const [msg, setMsg] = useState<string | null>(null);
  const setPw = api.settings.setPassword.useMutation({
    onSuccess: () => { setMsg("Password updated"); setCurrent(""); setNext(""); void utils.settings.get.invalidate(); },
    onError: (e) => setMsg(e.message),
  });
  const clearPw = api.settings.clearPassword.useMutation({
    onSuccess: () => { setMsg("Password cleared — app is open"); setCurrent(""); void utils.settings.get.invalidate(); },
    onError: (e) => setMsg(e.message),
  });
  return (
    <div className="flex max-w-sm flex-col gap-2">
      {hasPassword && (
        <input className="input" type="password" placeholder="Current password" value={current} onChange={(e) => setCurrent(e.target.value)} />
      )}
      <input className="input" type="password" placeholder="New password" value={next} onChange={(e) => setNext(e.target.value)} />
      <div className="flex gap-2">
        <button className="btn" disabled={!next} onClick={() => setPw.mutate({ current: current || undefined, next })}>
          {hasPassword ? "Change password" : "Set password"}
        </button>
        {hasPassword && (
          <button className="btn danger" onClick={() => clearPw.mutate({ current: current || undefined })}>Clear password</button>
        )}
      </div>
      {msg && <p className="text-xs text-fg-subtle">{msg}</p>}
    </div>
  );
}

type MlSettings = {
  enabled: boolean; port: number; model: string; pretrained: string;
  tagSuggestionTextWeight: number; tagModel: TagModelMode;
  autoCluster: boolean; clusterStrictness: ClusterStrictness;
};

function MlControls({ ml }: { ml: MlSettings }) {
  const utils = api.useUtils();
  const notify = useActionFeedback();
  const patch = api.settings.patch.useMutation({ onSuccess: () => void utils.settings.get.invalidate() });
  const setEnabled = api.ml.setEnabled.useMutation({
    onSuccess: () => {
      void utils.ml.status.invalidate();
      void utils.settings.get.invalidate();
    },
  });
  const reembed = api.ml.reembedAll.useMutation({
    onSuccess: () => {
      void utils.ml.status.invalidate();
      void utils.clusters.summary.invalidate();
      void utils.clusters.tree.invalidate();
      void utils.clusters.status.invalidate();
      void utils.clusters.readiness.invalidate();
    },
  });
  const rebuildGroups = api.clusters.rebuild.useMutation({
    meta: { customFeedback: true },
    onSuccess: () => void utils.clusters.status.invalidate(),
    onError: (err) => notify({ message: err.message, error: true }),
  });
  const cancelGroups = api.clusters.cancel.useMutation({
    meta: { customFeedback: true },
    onSuccess: () => void utils.clusters.status.invalidate(),
  });
  const status = api.ml.status.useQuery(undefined, {
    refetchInterval: (q) => {
      const d = q.state.data;
      return d?.state === "bootstrapping" || d?.state === "starting" || d?.tags?.warming ? 2000 : false;
    },
  });
  const vgSummary = api.clusters.summary.useQuery(undefined, { enabled: ml.enabled });
  const vgStatus = api.clusters.status.useQuery(undefined, {
    enabled: ml.enabled,
    refetchInterval: (q) => (q.state.data?.running ? 1500 : false),
  });
  const prevVgRunning = useRef(false);
  useEffect(() => {
    const running = vgStatus.data?.running ?? false;
    if (prevVgRunning.current && !running) {
      void utils.clusters.summary.invalidate();
      void utils.clusters.tree.invalidate();
    }
    prevVgRunning.current = running;
  }, [vgStatus.data?.running, utils.clusters.summary, utils.clusters.tree]);

  const [reembedConfirm, setReembedConfirm] = useState(false);
  const [pendingPreset, setPendingPreset] = useState<MlModelPreset | null>(null);
  const st = status.data;
  const vg = vgSummary.data;
  const vgJob = vgStatus.data;
  const currentPresetKey = modelPresetKey(ml.model, ml.pretrained);
  const currentPreset = findModelPreset(ml.model, ml.pretrained);

  return (
    <div className="flex flex-col gap-3">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={ml.enabled}
          onChange={(e) => setEnabled.mutate({ enabled: e.target.checked })}
        />
        Enable semantic features (downloads several GB on first run)
      </label>
      {ml.enabled && st && (
        <div className="rounded-lg p-3 text-xs card">
          <div className="kv"><span>Status</span><b>{st.state}{st.error ? ` — ${st.error}` : ""}</b></div>
          {st.device && <div className="kv"><span>Device</span><b>{st.device}</b></div>}
          {st.model && <div className="kv"><span>Model</span><b>{st.model}</b></div>}
          <div className="kv"><span>Embedded</span><b>{st.embedded} / {st.total}</b></div>
          {st.tags && (
            <div className="kv"><span>Tag vectors</span><b>{st.tags.vectors} / {st.tags.total}{st.tags.warming ? " — building…" : ""}</b></div>
          )}
          {st.tags?.classifiers && (
            <div className="kv">
              <span>Classifiers</span>
              <b>
                {st.tags.classifiers.trained} trained, {st.tags.classifiers.tooSmall} too small
                {" "}/ {st.tags.total}{st.tags.warming ? " — training…" : ""}
              </b>
            </div>
          )}
          {st.tags?.shared && (
            <>
              <div className="kv">
                <span>Shared model</span>
                <b>
                  {st.tags.shared.training
                    ? "training…"
                    : st.tags.shared.ready
                      ? `${st.tags.shared.trainedTags} tags ready`
                      : "warming up…"}
                </b>
              </div>
              {st.tags.shared.error && (
                <p className="mt-1 text-xs text-danger">{st.tags.shared.error}</p>
              )}
              {ml.tagModel === "graph" && (
                <div className="kv">
                  <span>Neighbor graph</span>
                  <b>
                    {st.tags.shared.graphLoaded
                      ? `${st.tags.shared.graphFiles.toLocaleString()} files loaded`
                      : "not built yet — rebuild visual groups below"}
                  </b>
                </div>
              )}
            </>
          )}
          {vg && (
            <div className="kv">
              <span>Visual groups</span>
              <b>
                {vgJob?.running
                  ? `building… ${vgJob.percent}%`
                  : vg.built
                    ? `${vg.groupCount.toLocaleString()} groups${vg.builtAt ? ` (${formatRelativeAge(vg.builtAt)}${vg.staleModel ? " · model changed" : vg.staleStrictness ? " · strictness changed" : vg.staleCount > 0 ? ` · ${vg.staleCount.toLocaleString()} changed` : ""})` : ""}`
                    : "not built yet"}
              </b>
            </div>
          )}
          {vgJob?.error && !vgJob.running && (
            <p className="mt-1.5 text-xs text-danger">{vgJob.error}</p>
          )}
          {(st.state === "bootstrapping" || st.state === "starting") && st.log.length > 0 && (
            <pre className="scroll-thin mt-2 max-h-32 overflow-y-auto text-[10px] text-fg-subtle">
              {st.log.slice(-8).join("\n")}
            </pre>
          )}
        </div>
      )}
      {ml.enabled && (
        <>
          <div className="flex flex-col gap-1">
            <label className="flex flex-wrap items-center gap-2 text-sm">
              CLIP model
              <select
                className="input w-full max-w-full min-w-0 sm:w-auto"
                title="Drop-in open_clip embedding model; switching restarts the sidecar and re-embeds in the background"
                value={currentPresetKey}
                onChange={(e) => {
                  const next = ML_MODEL_PRESETS.find((p) => modelPresetKey(p.model, p.pretrained) === e.target.value);
                  if (next && modelPresetKey(next.model, next.pretrained) !== currentPresetKey) {
                    setPendingPreset(next);
                  }
                }}
              >
                {!currentPreset && (
                  <option value={currentPresetKey}>
                    Custom ({ml.model} / {ml.pretrained})
                  </option>
                )}
                {ML_MODEL_PRESETS.map((p) => {
                  const key = modelPresetKey(p.model, p.pretrained);
                  return (
                    <option key={key} value={key}>
                      {p.label}
                    </option>
                  );
                })}
              </select>
            </label>
            {currentPreset && (
              <p className="text-xs text-fg-subtle">{currentPreset.note}</p>
            )}
          </div>
          <label className="flex flex-wrap items-center gap-2 text-sm">
            Tag suggestion text weight
            <input
              className="input w-20"
              type="number" inputMode="decimal" step={0.05} min={0} max={1}
              title="0 = image centroid only, 1 = tag name only (used by legacy auto & vector modes)"
              defaultValue={ml.tagSuggestionTextWeight}
              onBlur={(e) => patch.mutate({ ml: { tagSuggestionTextWeight: Number(e.target.value) } })}
            />
          </label>
          <div className="flex flex-col gap-1">
            <label className="flex flex-wrap items-center gap-2 text-sm">
              Tag model
              <select
                className="input w-full max-w-full min-w-0 sm:w-auto"
                title="Controls how suggested images and suggested tags are scored"
                value={ml.tagModel}
                onChange={(e) =>
                  patch.mutate(
                    { ml: { tagModel: e.target.value as TagModelMode } },
                    { onSuccess: () => void utils.ml.status.invalidate() },
                  )
                }
              >
                <option value="local">Shared model + local polish (Option 2b · Best all-rounder)</option>
                <option value="graph">Shared model + neighbor graph (Option 3 · Uses visual groups)</option>
                <option value="auto">Legacy per-tag classifier (anchored-v3)</option>
                <option value="vector">Tag vector only</option>
              </select>
            </label>
            {ml.tagModel === "graph" && st?.tags?.shared && !st.tags.shared.graphLoaded && (
              <p className="text-xs text-fg-subtle">
                Neighbor graph is exported automatically when you build or rebuild Visual groups below; until then, Option 3 falls back to the shared model.
              </p>
            )}
          </div>
          <label className="flex flex-wrap items-center gap-2 text-sm">
            Visual grouping
            <select
              className="input w-full max-w-full min-w-0 sm:w-auto"
              title="Controls how strictly images are grouped in Browse → Visual and Search"
              value={ml.clusterStrictness}
              onChange={(e) =>
                patch.mutate(
                  { ml: { clusterStrictness: e.target.value as ClusterStrictness } },
                  {
                    onSuccess: () => {
                      void utils.clusters.summary.invalidate();
                      void utils.clusters.tree.invalidate();
                    },
                  },
                )
              }
            >
              <option value="broad">Broad — include more images per group</option>
              <option value="balanced">Balanced</option>
              <option value="tight">Tight — cleaner groups, more unclustered</option>
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={ml.autoCluster}
              onChange={(e) => patch.mutate({ ml: { autoCluster: e.target.checked } })}
            />
            Refresh visual groups after nightly scan
          </label>
          <div className="flex flex-wrap gap-2">
            <button className="btn" onClick={() => setReembedConfirm(true)}>Re-embed all</button>
            {vgJob?.running ? (
              <button className="btn danger" disabled={cancelGroups.isPending} onClick={() => cancelGroups.mutate()}>
                Cancel grouping
              </button>
            ) : (
              <button
                className="btn"
                disabled={rebuildGroups.isPending || (vg?.currentModelEmbedded ?? 0) < 4}
                onClick={() => rebuildGroups.mutate()}
              >
                {vg?.built ? "Rebuild visual groups" : "Build visual groups"}
              </button>
            )}
          </div>
        </>
      )}
      {reembedConfirm && (
        <ConfirmDialog
          title="Re-embed all"
          body="Drop all embeddings and regenerate? This takes hours for large libraries on CPU. Required after changing the model."
          confirmLabel="Re-embed"
          onConfirm={() => reembed.mutate()}
          onClose={() => setReembedConfirm(false)}
        />
      )}
      {pendingPreset && (
        <ConfirmDialog
          title={`Switch CLIP model to ${pendingPreset.label}?`}
          body={`${pendingPreset.note}. Switching restarts the ML sidecar, downloads weights if not cached, and re-embeds your library in the background (existing embeddings will be replaced progressively).`}
          confirmLabel="Switch model"
          onConfirm={() => {
            const target = pendingPreset;
            setPendingPreset(null);
            patch.mutate(
              { ml: { model: target.model, pretrained: target.pretrained } },
              {
                onSuccess: () => {
                  void utils.ml.status.invalidate();
                  void utils.clusters.summary.invalidate();
                },
              },
            );
          }}
          onClose={() => setPendingPreset(null)}
        />
      )}
    </div>
  );
}

/** Export / import tags, favorites, sources and notes as JSON lines (backup.ts). */
function TagExportControls() {
  const utils = api.useUtils();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const onFile = async (file: File) => {
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch("/api/import", { method: "POST", body: file });
      if (!res.ok) throw new Error(`Import failed (${res.status})`);
      const r = (await res.json()) as { lines: number; matched: number; unmatched: number; invalid: number; changedFiles: number };
      setResult(`Read ${r.lines} entries: ${r.matched} matched, ${r.unmatched} not in this library${r.invalid ? `, ${r.invalid} unreadable` : ""}. ${r.changedFiles} files updated.`);
      void utils.invalidate();
    } catch (e) {
      setResult(e instanceof Error ? e.message : "Import failed.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <a className="btn" href="/api/export" download>Export tags</a>
        <label className={`btn ${busy ? "pointer-events-none opacity-60" : ""}`}>
          {busy ? "Importing…" : "Import tags…"}
          <input
            type="file"
            accept=".jsonl,.json,application/x-ndjson"
            className="sr-only"
            disabled={busy}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void onFile(f);
            }}
          />
        </label>
      </div>
      {result && <p role="status" className="text-xs text-fg-muted">{result}</p>}
    </div>
  );
}

/** Nightly `VACUUM INTO` snapshots of refr.db in data/backups/. */
function SnapshotControls({ enabled, keep, onChange }: { enabled: boolean; keep: number; onChange: (b: { enabled?: boolean; keep?: number }) => void }) {
  const utils = api.useUtils();
  const snapshots = api.settings.snapshots.useQuery();
  const backupNow = api.settings.backupNow.useMutation({ onSuccess: () => void utils.settings.snapshots.invalidate() });
  const latest = snapshots.data?.[0];
  return (
    <div className="flex flex-col gap-2">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={enabled} onChange={(e) => onChange({ enabled: e.target.checked })} />
        Snapshot the database after each nightly scan
      </label>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        Keep the newest
        <input
          className="input w-20"
          type="number"
          min={1}
          max={100}
          defaultValue={keep}
          onBlur={(e) => onChange({ keep: Math.max(1, Math.min(100, Number(e.target.value) || 7)) })}
        />
        snapshots
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn" disabled={backupNow.isPending} onClick={() => backupNow.mutate()}>
          {backupNow.isPending ? "Backing up…" : "Back up now"}
        </button>
        <span className="text-xs text-fg-subtle">
          {latest
            ? `Latest: ${new Date(latest.createdAt).toLocaleString()} (${(latest.size / (1 << 20)).toFixed(1)} MB), ${snapshots.data!.length} kept in data/backups/`
            : "No snapshots yet."}
        </span>
      </div>
    </div>
  );
}
