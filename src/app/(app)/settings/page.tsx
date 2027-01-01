"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "refr/trpc/react";
import { ConfirmDialog } from "refr/app/_components/dialog";
import { useActionFeedback } from "refr/app/_components/action-feedback";
import { SidePanel } from "refr/app/_components/side-panel";
import { THEMES, ACCENTS, DENSITIES, type Theme, type Accent, type Density } from "refr/lib/themes";
import { DEFAULT_NAV_CONFIG, normalizeNavConfig, reorderNavPage, resolveAllNavPages, type NavConfig, type NavPageId } from "refr/lib/nav";
import { useMobileChrome } from "refr/app/_components/mobile-chrome";
import { formatRelativeAge, type ClusterStrictness } from "refr/lib/clusters";
import {
  ML_MODEL_PRESETS,
  TAG_MODEL_OPTIONS,
  findModelPreset,
  modelPresetKey,
  type MlModelPreset,
  type TagModelMode,
} from "refr/lib/ml-models";
import {
  SETTINGS_SECTIONS,
  filterSettingsSections,
  resolveSettingsHash,
  type SettingsGroupLabel,
  type SettingsSectionId,
} from "refr/lib/settings-search";
import { Icon } from "refr/app/_components/icon";
import { Hint } from "refr/app/_components/hint";
import { TagInput } from "refr/app/_components/tag-input";
import { TagLabel } from "refr/app/_components/tag-label";
import { normalize } from "refr/lib/tag-names";
import type { SuggestionBlacklistEntry } from "refr/lib/suggestion-blacklist";
import { TagRulesEditor } from "./tag-rules";
import { StatsPanel } from "./stats";
import { Highlight, SelectOptionMatches, SettingsSearchProvider } from "./highlight";

const GROUP_ORDER: readonly SettingsGroupLabel[] = ["Catalog", "Organization", "Interface", "System"];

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

  const [section, setSection] = useState<SettingsSectionId>("libraries");
  const [pendingAnchor, setPendingAnchor] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const contentRef = useRef<HTMLDivElement>(null);

  // Sync section from URL hash on mount and hashchange (preserving deep links like /settings#services).
  useEffect(() => {
    const syncFromHash = () => {
      const { section: nextSection, anchorId } = resolveSettingsHash(location.hash);
      setSection(nextSection);
      setPendingAnchor(anchorId ?? null);
    };
    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, []);

  const filtered = useMemo(() => filterSettingsSections(searchQuery), [searchQuery]);
  const isSearching = searchQuery.trim().length > 0;

  // When searching, auto-switch to the first matching section if the current one has no matches.
  const activeSection: SettingsSectionId | null = useMemo(() => {
    if (filtered.length === 0) return null;
    if (filtered.some((m) => m.section.id === section)) return section;
    return filtered[0]!.section.id;
  }, [filtered, section]);

  const activeMeta = useMemo(
    () => (activeSection ? SETTINGS_SECTIONS.find((m) => m.id === activeSection) ?? null : null),
    [activeSection],
  );

  // Scroll to hash anchor (e.g. #maintenance or #sessions) when arriving via deep link.
  useEffect(() => {
    if (!pendingAnchor || !settings.data) return;
    const el = document.getElementById(pendingAnchor);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      setPendingAnchor(null);
    }
  }, [pendingAnchor, activeSection, settings.data]);

  // When searching, scroll the first highlighted match inside the active pane into view.
  useEffect(() => {
    if (!isSearching || !activeSection) return;
    const raf = requestAnimationFrame(() => {
      const mark = contentRef.current?.querySelector<HTMLElement>("mark.settings-highlight");
      mark?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
    return () => cancelAnimationFrame(raf);
  }, [searchQuery, activeSection, isSearching]);

  const selectSection = (id: SettingsSectionId) => {
    setSection(id);
    setPendingAnchor(null);
    history.replaceState(null, "", `#${id}`);
    contentRef.current?.scrollTo({ top: 0, behavior: "instant" });
  };

  if (!settings.data) return <p className="p-6 text-sm text-fg-subtle">Loading…</p>;
  const s = settings.data;
  const save = (p: Parameters<typeof patch.mutate>[0]) => patch.mutate(p);

  const libraryAliases = s.libraries.flatMap((l) => (l.alias ? [l.alias.toLowerCase()] : []));
  const isFullBleed = activeSection === "tags";

  return (
    <SettingsSearchProvider query={searchQuery}>
      <div className="flex min-h-0 flex-1">
        <SidePanel title="Settings">
          <div className="settings-sidebar-body">
            <form
              role="search"
              autoComplete="off"
              className="settings-sidebar-search"
              onSubmit={(e) => e.preventDefault()}
            >
              <Icon name="search" size={14} />
              <input
                type="search"
                name="settings-filter"
                className="input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && searchQuery) {
                    e.stopPropagation();
                    setSearchQuery("");
                  }
                }}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                data-1p-ignore="true"
                data-lpignore="true"
                data-bwignore="true"
                data-form-type="other"
                placeholder="Search settings…"
                aria-label="Search settings"
              />
              {searchQuery && (
                <button
                  type="button"
                  className="settings-sidebar-search-clear"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery("")}
                >
                  <Icon name="close" size={13} />
                </button>
              )}
            </form>

            <nav className="settings-sidebar-nav" aria-label="Settings sections">
              {filtered.length === 0 ? (
                <p className="px-2 py-4 text-xs text-fg-subtle">No matching settings.</p>
              ) : (
                GROUP_ORDER.map((group) => {
                  const items = filtered.filter((m) => m.section.group === group);
                  if (items.length === 0) return null;
                  return (
                    <div key={group} className="settings-sidebar-group">
                      <div className="settings-sidebar-group-label">
                        <Highlight text={group} />
                      </div>
                      {items.map(({ section: meta, matchCount }) => {
                        const selected = activeSection === meta.id;
                        return (
                          <button
                            key={meta.id}
                            type="button"
                            data-close-drawer="true"
                            className={`settings-sidebar-item ${selected ? "on" : ""}`}
                            aria-current={selected ? "page" : undefined}
                            onClick={() => selectSection(meta.id)}
                          >
                            <Icon name={meta.icon} size={16} />
                            <span className="settings-sidebar-label">
                              <Highlight text={meta.label} />
                            </span>
                            {isSearching && (
                              <span className="settings-sidebar-meta">
                                <span className="settings-match-pill" title={`${matchCount} matching entries`}>
                                  {matchCount}
                                </span>
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  );
                })
              )}
            </nav>
          </div>
        </SidePanel>

        <main data-chrome-static className="flex min-h-0 min-w-0 flex-1 flex-col">
          {activeMeta ? (
            <>
              <header className="page-header settings-page-header">
                <div>
                  <h1>
                    <Highlight text={activeMeta.title} />
                  </h1>
                </div>
                {activeSection === "stats" && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => void utils.settings.stats.invalidate()}
                  >
                    Refresh
                  </button>
                )}
              </header>

              <div
                ref={contentRef}
                data-settings-scroller
                className={
                  isFullBleed
                    ? "settings-pane-full"
                    : "scroll-thin flex-1 overflow-y-auto px-4 pt-3 pb-8 sm:px-7"
                }
                onScroll={
                  isFullBleed
                    ? undefined
                    : (e) => {
                        const el = e.currentTarget;
                        mobileChrome.reportScroll(el.scrollTop, el.clientHeight, el.scrollHeight);
                      }
                }
              >
                {activeSection === "libraries" && (
                  <div className="settings-stack">
                    <SettingsCard
                      title="Library paths"
                      hint="Libraries are read-only. Removing a path keeps its files in the database until they vanish or you purge."
                    >
                      <LibraryList values={s.libraries} onChange={(libraries) => save({ libraries })} />
                    </SettingsCard>

                    <SettingsCard title="Scanning">
                      <ScanControls scanTime={s.scanTime} onTimeChange={(scanTime) => save({ scanTime })} />
                    </SettingsCard>

                    <SettingsCard title="Background activity">
                      <BackgroundStatus />
                    </SettingsCard>
                  </div>
                )}

                {activeSection === "timeline" && (
                  <div className="settings-stack">
                    <TimelineExclusions
                      value={s.timelineExclude}
                      aliases={libraryAliases}
                      onChange={(timelineExclude) => save({ timelineExclude })}
                    />
                  </div>
                )}

                {activeSection === "stats" && (
                  <StatsPanel onOpenTagRules={() => selectSection("tags")} />
                )}

                {activeSection === "tags" && (
                  <div className="settings-tags-canvas">
                    <TagRulesEditor
                      aliases={libraryAliases}
                      onOpenMaintenance={() => {
                        selectSection("backup");
                        setPendingAnchor("maintenance");
                      }}
                    />
                  </div>
                )}

                {activeSection === "appearance" && (
                  <div className="settings-stack">
                    <SettingsCard title="Theme, accent & density">
                      <AppearanceControls theme={s.theme} accent={s.accent} density={s.density} />
                    </SettingsCard>

                    <SettingsCard title="Gallery defaults">
                      <div className="flex flex-col gap-3">
                        <div className="flex flex-col gap-1">
                          <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
                            <span>
                              <Highlight text="Default thumbnail size" />
                            </span>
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
                          <SelectOptionMatches options={["Small", "Medium", "Large"]} />
                        </div>
                        <div className="flex flex-col gap-1">
                          <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
                            <span>
                              <Highlight text="Default thumbnail layout" />
                            </span>
                            <select
                              className="input max-w-full min-w-0"
                              value={s.defaultThumbnailLayout}
                              onChange={(e) =>
                                save({ defaultThumbnailLayout: e.target.value as "horizontal" | "vertical" | "square" })
                              }
                            >
                              <option value="horizontal">Rows (full)</option>
                              <option value="vertical">Columns (full)</option>
                              <option value="square">Square (cropped)</option>
                            </select>
                          </label>
                          <SelectOptionMatches options={["Rows (full)", "Columns (full)", "Square (cropped)"]} />
                        </div>
                        <label className="mt-1 flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={s.animatedVideoThumbnails}
                            onChange={(e) => save({ animatedVideoThumbnails: e.target.checked })}
                          />
                          <span>
                            <Highlight text="Animated video thumbnails" />
                            <Hint text="Play a short looping preview when hovering over video and GIF tiles in the gallery. Generated on the fly without saving extra files to disk." />
                          </span>
                        </label>
                        <label className="mt-1 flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={s.showThumbnailTags}
                            onChange={(e) => save({ showThumbnailTags: e.target.checked })}
                          />
                          <span>
                            <Highlight text="Show tags on thumbnails" />
                          </span>
                        </label>
                        <label className={`ml-5 flex items-center gap-2 text-sm ${s.showThumbnailTags ? "" : "opacity-50"}`}>
                          <input
                            type="checkbox"
                            disabled={!s.showThumbnailTags}
                            checked={s.thumbnailTagHoverPanel}
                            onChange={(e) => save({ thumbnailTagHoverPanel: e.target.checked })}
                          />
                          <span>
                            <Highlight text="Show expanded tag panel when hovering thumbnail tags" />
                          </span>
                        </label>
                        <div className={`ml-5 flex flex-col gap-2 ${s.showThumbnailTags ? "" : "pointer-events-none opacity-50"}`}>
                          <span className="text-sm">
                            <Highlight text="Hidden thumbnail tags" />
                            <Hint text="These tags and their children are hidden from thumbnail badges, but still appear in the hover panel." />
                          </span>
                          <div className="max-w-sm">
                            <TagInput
                              placeholder="Hide tag from thumbnails…"
                              onCommit={(raw, suggestion) => {
                                const t = normalize(suggestion ?? raw);
                                if (t && !s.thumbnailTagExclude.includes(t)) {
                                  save({ thumbnailTagExclude: [...s.thumbnailTagExclude, t] });
                                }
                              }}
                            />
                          </div>
                          {s.thumbnailTagExclude.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {s.thumbnailTagExclude.map((t) => (
                                <span key={t} className="chip" title={t}>
                                  <TagLabel tag={t} />
                                  <button
                                    type="button"
                                    className="x"
                                    aria-label={`Show ${t} on thumbnails again`}
                                    onClick={() => save({ thumbnailTagExclude: s.thumbnailTagExclude.filter((x) => x !== t) })}
                                  >
                                    <Icon name="close" />
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                        <label className="mt-1 flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={s.skipTagRemoveConfirm}
                            onChange={(e) => save({ skipTagRemoveConfirm: e.target.checked })}
                          />
                          <span>
                            <Highlight text="Skip confirmation when removing tags" />
                          </span>
                        </label>
                      </div>
                    </SettingsCard>
                  </div>
                )}

                {activeSection === "navigation" && (
                  <div className="settings-stack">
                    <SettingsCard
                      title="Tab order"
                      hint="Reorder pages in the sidebar and mobile bar, or hide pages you don’t use. On mobile, the first four visible pages appear in the bottom bar."
                    >
                      <NavigationControls value={s.nav} onChange={(nav) => save({ nav })} />
                    </SettingsCard>
                  </div>
                )}

                {activeSection === "workflow" && (
                  <div className="settings-stack">
                    <SettingsCard
                      id="send-to"
                      title="Send-to destinations"
                      hint="Existing filenames are skipped, never overwritten or renamed."
                    >
                      <DestinationList values={s.sendToPaths} onChange={(sendToPaths) => save({ sendToPaths })} />
                    </SettingsCard>

                    <SettingsCard id="sessions" title="Sessions">
                      <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
                        <span>
                          <Highlight text="Session history per template" />
                        </span>
                        <input
                          className="input w-24"
                          type="number"
                          inputMode="numeric"
                          min={1}
                          defaultValue={s.sessionHistoryCap}
                          onBlur={(e) => save({ sessionHistoryCap: Math.max(1, Number(e.target.value) || 1000) })}
                        />
                      </label>
                    </SettingsCard>
                  </div>
                )}

                {activeSection === "ml" && (
                  <div className="settings-stack">
                    <MlControls ml={s.ml} />
                  </div>
                )}

                {activeSection === "security" && (
                  <div className="settings-stack">
                    <SettingsCard title="Password">
                      <PasswordControls hasPassword={s.hasPassword} />
                    </SettingsCard>
                  </div>
                )}

                {activeSection === "backup" && (
                  <div className="settings-stack">
                    <SettingsCard id="backup" title="Backup">
                      <SubSection
                        title="Tags and notes"
                        hint="Tags, favorites, sources and notes live only in the database. Export them as a .jsonl file; importing merges a file back in (matched by content, then path) and only ever adds."
                      >
                        <TagExportControls />
                      </SubSection>
                      <SubSection title="Database snapshots">
                        <SnapshotControls
                          enabled={s.backup.enabled}
                          keep={s.backup.keep}
                          onChange={(backup) => save({ backup })}
                        />
                      </SubSection>
                    </SettingsCard>

                    <SettingsCard id="maintenance" title="Maintenance">
                      <MaintenanceControls />
                    </SettingsCard>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="empty-state flex-1">
              <p>No settings match &ldquo;{searchQuery}&rdquo;.</p>
              <button type="button" className="btn sm mt-2" onClick={() => setSearchQuery("")}>
                Clear search
              </button>
            </div>
          )}
        </main>
      </div>
    </SettingsSearchProvider>
  );
}

function SettingsCard({
  id,
  title,
  hint,
  children,
}: {
  id?: string;
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="settings-group" id={id}>
      <div className="settings-card-head">
        <h2>
          <Highlight text={title} />
          {hint && <Hint text={hint} />}
        </h2>
      </div>
      {children}
    </div>
  );
}

function SubSection({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="settings-subsection">
      <h3 className="mb-3 text-[13px] font-semibold text-fg-muted">
        <Highlight text={title} />
        {hint && <Hint text={hint} />}
      </h3>
      {children}
    </section>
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
        <legend className="mb-2 text-xs text-fg-subtle">
          <Highlight text="Theme" />
        </legend>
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
                  <span>
                    <Highlight text={t} />
                  </span>
                  {theme === t && <span className="text-accent"><Icon name="check" size={14} /></span>}
                </div>
              </div>
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="mb-2 text-xs text-fg-subtle">
          <Highlight text="Accent" />
        </legend>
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
        <SelectOptionMatches options={ACCENTS} />
      </fieldset>
      <fieldset>
        <legend className="mb-2 text-xs text-fg-subtle">
          <Highlight text="Density" />
        </legend>
        <div className="seg" role="group" aria-label="Density" title="Spacing between thumbnails, row height, and corner rounding">
          {DENSITIES.map((d) => (
            <button
              key={d}
              className={`capitalize ${density === d ? "on" : ""}`}
              aria-pressed={density === d}
              disabled={patch.isPending}
              onClick={() => apply("density", d, density)}
            >
              <Highlight text={d} />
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
            <Highlight text={p.label} />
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
            <Highlight text="Reset to default" />
          </button>
        </div>
      )}
    </div>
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
            if (next.path) onChange(values.map((value, j) => (j === i ? next : value)));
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
          <button className="btn" type="submit">
            <Highlight text="Save" />
          </button>
          <button className="btn" type="button" aria-label={`Remove destination ${v.path}`} onClick={() => onChange(values.filter((_, j) => j !== i))}>
            <Icon name="close" />
          </button>
        </form>
      ))}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) {
            onChange([...values, { path: draft.trim() }]);
            setDraft("");
          }
        }}
      >
        <input
          className="input flex-1"
          aria-label="New destination path"
          placeholder="/absolute/path"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button className="btn" type="submit">
          <Highlight text="Add destination" />
        </button>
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
          <code className="min-w-40 flex-1 overflow-hidden text-ellipsis rounded bg-fill px-2 py-1 text-xs">{v.path}</code>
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
          <button className="btn" aria-label={`Remove library ${v.path}`} onClick={() => onChange(values.filter((_, j) => j !== i))}>
            <Icon name="close" />
          </button>
        </div>
      ))}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) {
            onChange([...values, { path: draft.trim() }]);
            setDraft("");
          }
        }}
      >
        <input className="input flex-1" placeholder="/absolute/path" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button className="btn" type="submit">
          <Highlight text="Add library path" />
        </button>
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
      <SettingsCard
        title="Excluded folders"
        hint="A whole library (its alias or root path) or any folder inside one. A file stays on the timeline if it also has a copy outside every excluded folder."
      >
        <div className="flex flex-col gap-2">
          {value.paths.length > 0 && (
            <ul className="flex flex-col gap-1">
              {value.paths.map((p) => (
                <li key={p} className="flex flex-wrap items-center gap-2">
                  <code className="min-w-40 flex-1 overflow-hidden text-ellipsis rounded bg-fill px-2 py-1 text-xs">{p}</code>
                  {unresolved(p) && (
                    <span className="text-xs text-danger" title="No library has this alias, so nothing is excluded">
                      No such library
                    </span>
                  )}
                  <button
                    className="btn"
                    aria-label={`Show ${p} in the timeline again`}
                    onClick={() => onChange({ ...value, paths: value.paths.filter((x) => x !== p) })}
                  >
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
      </SettingsCard>

      <SettingsCard
        title="Excluded tags"
        hint="Files carrying one of these tags, or a tag beneath it, stay off the timeline. Tag aliases are followed."
      >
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
                <span key={t} className="chip" title={t}>
                  <TagLabel tag={t} />
                  <button
                    className="x"
                    aria-label={`Show ${t} in the timeline again`}
                    onClick={() => onChange({ ...value, tags: value.tags.filter((x) => x !== t) })}
                  >
                    <Icon name="close" />
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <p className="text-xs text-fg-subtle">
              <Highlight text="No excluded tags." />
            </p>
          )}
        </div>
      </SettingsCard>
    </>
  );
}

function ScanControls({ scanTime, onTimeChange }: { scanTime: string | null; onTimeChange: (t: string | null) => void }) {
  const utils = api.useUtils();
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
        <span>
          <Highlight text="Nightly scan" />
        </span>
        <select
          className="input"
          value={scanTime ?? "off"}
          onChange={(e) => onTimeChange(e.target.value === "off" ? null : e.target.value)}
        >
          <option value="off">Off</option>
          {Array.from({ length: 24 }, (_, h) => (
            <option key={h} value={`${String(h).padStart(2, "0")}:00`}>
              {String(h).padStart(2, "0")}:00
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn" onClick={() => scanNow.mutate()} disabled={status.data?.running}>
          {status.data?.running ? "Scanning…" : <Highlight text="Scan now" />}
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
  const redundantParents = api.tags.countRedundantParents.useQuery();
  const clearRedundantParents = api.tags.clearRedundantParents.useMutation({
    onSuccess: () => {
      void utils.tags.countRedundantParents.invalidate();
      void utils.tags.forFiles.invalidate();
      void utils.tags.tree.invalidate();
      void utils.browse.tagTree.invalidate();
      void utils.files.invalidate();
      void utils.search.invalidate();
    },
  });
  const [redundantConfirm, setRedundantConfirm] = useState(false);
  const hardConflicts = api.tags.countHardExclusivityConflicts.useQuery();
  const clearHardConflicts = api.tags.clearHardExclusivityConflicts.useMutation({
    onSuccess: () => {
      void utils.tags.countHardExclusivityConflicts.invalidate();
      void utils.tags.countRedundantParents.invalidate();
      void utils.tags.forFiles.invalidate();
      void utils.tags.tree.invalidate();
      void utils.browse.tagTree.invalidate();
      void utils.files.invalidate();
      void utils.search.invalidate();
      void utils.ml.invalidate();
    },
  });
  const [hardConflictsConfirm, setHardConflictsConfirm] = useState(false);
  return (
    <div className="maintenance-panel">
      <div className="maintenance-row">
        <div>
          <div className="text-sm font-medium text-fg">
            <Highlight text="Purge vanished files" />
          </div>
          <div className="text-xs text-fg-subtle">
            {orphans.data ?? 0} <Highlight text="files have no existing paths" />
          </div>
        </div>
        <button className="btn sm" onClick={() => setPurgeConfirm(true)} disabled={!orphans.data}>
          <Highlight text="Purge" />
        </button>
      </div>
      <div className="maintenance-row">
        <div>
          <div className="text-sm font-medium text-fg">
            <Highlight text="Remove images outside libraries" />
          </div>
          <div className="text-xs text-fg-subtle">
            {external.data ?? 0} <Highlight text="images have no path in a current library" />
          </div>
        </div>
        <button className="btn sm" onClick={() => setExternalConfirm(true)} disabled={!external.data}>
          <Highlight text="Remove" />
        </button>
      </div>
      <div className="maintenance-row">
        <div>
          <div className="text-sm font-medium text-fg">
            <Highlight text="Clear orphaned thumbnails" />
          </div>
          <div className="text-xs text-fg-subtle">
            {purgeThumbs.data !== undefined ? (
              `Removed ${purgeThumbs.data} cached thumbnails`
            ) : (
              <Highlight text="Deletes cached thumbnails with no matching image" />
            )}
          </div>
        </div>
        <button className="btn sm" onClick={() => setThumbsConfirm(true)}>
          <Highlight text="Clear" />
        </button>
      </div>
      <div className="maintenance-row">
        <div>
          <div className="text-sm font-medium text-fg">
            <Highlight text="Rebuild thumbnails" />
          </div>
          <div className="text-xs text-fg-subtle">
            {rebuildThumbs.isSuccess ? (
              "Rebuilding thumbnails in the background"
            ) : (
              <Highlight text="Re-reads photo orientation/dimensions and regenerates all thumbnails" />
            )}
          </div>
        </div>
        <button className="btn sm" onClick={() => setRebuildConfirm(true)} disabled={rebuildThumbs.isPending}>
          <Highlight text="Rebuild" />
        </button>
      </div>
      <div className="maintenance-row">
        <div>
          <div className="text-sm font-medium text-fg">
            <Highlight text="Clear redundant parent tags" />
          </div>
          <div className="text-xs text-fg-subtle">
            {clearRedundantParents.data !== undefined ? (
              clearRedundantParents.data.removed > 0
                ? `Removed ${clearRedundantParents.data.removed.toLocaleString()} redundant parent ${clearRedundantParents.data.removed === 1 ? "tag" : "tags"} across ${clearRedundantParents.data.files.toLocaleString()} ${clearRedundantParents.data.files === 1 ? "image" : "images"}`
                : "No redundant parent tags found"
            ) : redundantParents.data && redundantParents.data.links > 0 ? (
              <>
                {redundantParents.data.links.toLocaleString()}{" "}
                <Highlight
                  text={`redundant parent ${redundantParents.data.links === 1 ? "tag" : "tags"} across ${redundantParents.data.files.toLocaleString()} ${redundantParents.data.files === 1 ? "image" : "images"}`}
                />
              </>
            ) : (
              <Highlight text="Removes parent tags on images that already have a more specific child tag" />
            )}
          </div>
        </div>
        <button
          className="btn sm"
          onClick={() => setRedundantConfirm(true)}
          disabled={!redundantParents.data?.links || clearRedundantParents.isPending}
        >
          <Highlight text="Clear" />
        </button>
      </div>
      <div className="maintenance-row">
        <div>
          <div className="text-sm font-medium text-fg">
            <Highlight text="Clear hard exclusivity conflicts" />
          </div>
          <div className="text-xs text-fg-subtle">
            {clearHardConflicts.data !== undefined ? (
              clearHardConflicts.data.removed > 0
                ? `Removed ${clearHardConflicts.data.removed.toLocaleString()} conflicting ${clearHardConflicts.data.removed === 1 ? "tag" : "tags"} across ${clearHardConflicts.data.files.toLocaleString()} ${clearHardConflicts.data.files === 1 ? "image" : "images"}`
                : "No hard exclusivity conflicts found"
            ) : hardConflicts.data && hardConflicts.data.links > 0 ? (
              <>
                {hardConflicts.data.links.toLocaleString()}{" "}
                <Highlight
                  text={`conflicting ${hardConflicts.data.links === 1 ? "tag" : "tags"} across ${hardConflicts.data.files.toLocaleString()} ${hardConflicts.data.files === 1 ? "image" : "images"}`}
                />
              </>
            ) : (
              <Highlight text="Removes conflicting tags on images that violate a hard mutual-exclusivity rule" />
            )}
          </div>
        </div>
        <button
          className="btn sm"
          onClick={() => setHardConflictsConfirm(true)}
          disabled={!hardConflicts.data?.links || clearHardConflicts.isPending}
        >
          <Highlight text="Clear" />
        </button>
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
      {redundantConfirm && (
        <ConfirmDialog
          title="Clear redundant parent tags"
          body={
            <>
              Remove <b>{(redundantParents.data?.links ?? 0).toLocaleString()}</b> redundant parent{" "}
              {redundantParents.data?.links === 1 ? "tag" : "tags"} across{" "}
              <b>{(redundantParents.data?.files ?? 0).toLocaleString()}</b>{" "}
              {redundantParents.data?.files === 1 ? "image" : "images"}? Each affected image keeps its more specific child tag.
            </>
          }
          confirmLabel="Clear"
          onConfirm={() => clearRedundantParents.mutate()}
          onClose={() => setRedundantConfirm(false)}
        />
      )}
      {hardConflictsConfirm && (
        <ConfirmDialog
          title="Clear hard exclusivity conflicts"
          body={
            <>
              Remove <b>{(hardConflicts.data?.links ?? 0).toLocaleString()}</b> conflicting{" "}
              {hardConflicts.data?.links === 1 ? "tag" : "tags"} across{" "}
              <b>{(hardConflicts.data?.files ?? 0).toLocaleString()}</b>{" "}
              {hardConflicts.data?.files === 1 ? "image" : "images"}? All conflicting tags from each violated hard
              exclusivity rule are removed from those images so they can be re-tagged cleanly.
            </>
          }
          confirmLabel="Clear"
          danger
          onConfirm={() => clearHardConflicts.mutate()}
          onClose={() => setHardConflictsConfirm(false)}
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
    <div className="card rounded-lg p-3 text-xs">
      {rows.length === 0 ? (
        <span className="text-fg-subtle">
          <Highlight text="Idle" />
        </span>
      ) : (
        rows.map((r) => (
          <div key={r.label} className="kv">
            <span>
              <Highlight text={r.label} />
            </span>
            <b>{r.detail}</b>
          </div>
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
    onSuccess: () => {
      setMsg("Password updated");
      setCurrent("");
      setNext("");
      void utils.settings.get.invalidate();
    },
    onError: (e) => setMsg(e.message),
  });
  const clearPw = api.settings.clearPassword.useMutation({
    onSuccess: () => {
      setMsg("Password cleared — app is open");
      setCurrent("");
      void utils.settings.get.invalidate();
    },
    onError: (e) => setMsg(e.message),
  });
  return (
    <form
      autoComplete="off"
      className="flex max-w-sm flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (next) setPw.mutate({ current: current || undefined, next });
      }}
    >
      {/* Keeps browser/password-manager username heuristics scoped to this form instead of autofilling the sidebar search bar. */}
      <input
        type="text"
        name="username"
        autoComplete="username"
        value="refr"
        readOnly
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
      />
      {hasPassword && (
        <input
          className="input"
          type="password"
          name="current-password"
          autoComplete="current-password"
          placeholder="Current password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
        />
      )}
      <input
        className="input"
        type="password"
        name="new-password"
        autoComplete="new-password"
        placeholder="New password"
        value={next}
        onChange={(e) => setNext(e.target.value)}
      />
      <div className="flex gap-2">
        <button className="btn" type="submit" disabled={!next}>
          <Highlight text={hasPassword ? "Change password" : "Set password"} />
        </button>
        {hasPassword && (
          <button
            className="btn danger"
            type="button"
            onClick={() => clearPw.mutate({ current: current || undefined })}
          >
            <Highlight text="Clear password" />
          </button>
        )}
      </div>
      {msg && <p className="text-xs text-fg-subtle">{msg}</p>}
    </form>
  );
}

type MlSettings = {
  enabled: boolean;
  port: number;
  model: string;
  pretrained: string;
  tagModel: TagModelMode;
  exclusivityTraining: boolean;
  suggestionBlacklist: SuggestionBlacklistEntry[];
  autoCluster: boolean;
  clusterStrictness: ClusterStrictness;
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
  const [newBlacklistIncludeChildren, setNewBlacklistIncludeChildren] = useState(true);
  const st = status.data;

  const saveSuggestionBlacklist = (next: SuggestionBlacklistEntry[]) => {
    patch.mutate(
      { ml: { suggestionBlacklist: next } },
      {
        onSuccess: () => {
          void utils.ml.suggestTagGroupsForFile.invalidate();
          void utils.ml.suggestTagGroupsForFiles.invalidate();
          void utils.ml.suggestTagsForFile.invalidate();
          void utils.ml.suggestTagsForFiles.invalidate();
          void utils.ml.suggestImages.reset();
          void utils.search.query.reset();
        },
      },
    );
  };
  const addBlacklistEntry = (raw: string, suggestion?: string) => {
    const tag = normalize(suggestion ?? raw);
    if (!tag) return;
    const existing = ml.suggestionBlacklist.find((e) => e.tag === tag);
    if (existing) {
      if (existing.includeChildren !== newBlacklistIncludeChildren) {
        saveSuggestionBlacklist(
          ml.suggestionBlacklist.map((e) =>
            e.tag === tag ? { ...e, includeChildren: newBlacklistIncludeChildren } : e,
          ),
        );
      }
      return;
    }
    saveSuggestionBlacklist([
      ...ml.suggestionBlacklist,
      { tag, includeChildren: newBlacklistIncludeChildren },
    ]);
  };
  const setBlacklistEntryScope = (tag: string, includeChildren: boolean) => {
    const existing = ml.suggestionBlacklist.find((e) => e.tag === tag);
    if (!existing || existing.includeChildren === includeChildren) return;
    saveSuggestionBlacklist(
      ml.suggestionBlacklist.map((e) => (e.tag === tag ? { ...e, includeChildren } : e)),
    );
  };
  const removeBlacklistEntry = (tag: string) => {
    saveSuggestionBlacklist(ml.suggestionBlacklist.filter((e) => e.tag !== tag));
  };
  const vg = vgSummary.data;
  const vgJob = vgStatus.data;
  const currentPresetKey = modelPresetKey(ml.model, ml.pretrained);
  const currentPreset = findModelPreset(ml.model, ml.pretrained);
  const currentTagOption = TAG_MODEL_OPTIONS.find((o) => o.value === ml.tagModel);

  const disabledClass = ml.enabled ? "" : "opacity-50";

  return (
    <>
      <SettingsCard title="CLIP model">
        <div className="flex flex-col gap-3">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={ml.enabled}
              onChange={(e) => setEnabled.mutate({ enabled: e.target.checked })}
            />
            <span>
              <Highlight text="Enable semantic features (downloads several GB on first run)" />
            </span>
          </label>
          {ml.enabled && st && (
            <div className="card rounded-lg p-3 text-xs">
              <div className="kv">
                <span><Highlight text="Status" /></span>
                <b>{st.state}{st.error ? ` — ${st.error}` : ""}</b>
              </div>
              {st.device && (
                <div className="kv">
                  <span><Highlight text="Device" /></span>
                  <b>{st.device}</b>
                </div>
              )}
              {st.model && (
                <div className="kv">
                  <span><Highlight text="Model" /></span>
                  <b>{st.model}</b>
                </div>
              )}
              <div className="kv">
                <span><Highlight text="Embedded" /></span>
                <b>{st.embedded} / {st.total}</b>
              </div>
              {(st.state === "bootstrapping" || st.state === "starting") && st.log.length > 0 && (
                <pre className="scroll-thin mt-2 max-h-32 overflow-y-auto text-[10px] text-fg-subtle">
                  {st.log.slice(-8).join("\n")}
                </pre>
              )}
            </div>
          )}
          <div className={`flex flex-col gap-1 ${disabledClass}`}>
            <label className="flex flex-wrap items-center gap-2 text-sm">
              <span><Highlight text="Embedding model" /></span>
              <select
                className="input w-full max-w-full min-w-0 sm:w-auto"
                title="Drop-in open_clip embedding model; switching restarts the sidecar and re-embeds in the background"
                disabled={!ml.enabled}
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
            <SelectOptionMatches options={ML_MODEL_PRESETS.map((p) => p.label)} />
            {currentPreset && (
              <p className="text-xs text-fg-subtle">
                <Highlight text={currentPreset.note} />
              </p>
            )}
          </div>
        </div>
      </SettingsCard>

      <SettingsCard title="Suggestions">
        <div className="flex flex-col gap-3">
          {ml.enabled && st?.tags?.shared && (
            <div className="card rounded-lg p-3 text-xs">
              <div className="kv">
                <span><Highlight text="Suggestion model" /></span>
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
                  <span><Highlight text="Neighbor graph" /></span>
                  <b>
                    {st.tags.shared.graphLoaded
                      ? `${st.tags.shared.graphFiles.toLocaleString()} files loaded`
                      : "not built yet — build visual groups in Maintenance below"}
                  </b>
                </div>
              )}
            </div>
          )}
          <div className={`flex flex-col gap-1 ${disabledClass}`}>
            <label className="flex flex-wrap items-center gap-2 text-sm">
              <span><Highlight text="Suggestion mode" /></span>
              <select
                className="input w-full max-w-full min-w-0 sm:w-auto"
                title="Controls how suggested images and tags are ranked"
                disabled={!ml.enabled}
                value={ml.tagModel}
                onChange={(e) =>
                  patch.mutate(
                    { ml: { tagModel: e.target.value as TagModelMode } },
                    { onSuccess: () => void utils.ml.status.invalidate() },
                  )
                }
              >
                {TAG_MODEL_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <SelectOptionMatches options={TAG_MODEL_OPTIONS.map((opt) => opt.label)} />
            {currentTagOption && (
              <p className="text-xs text-fg-subtle">
                <Highlight text={currentTagOption.description} />
              </p>
            )}
            {ml.enabled && ml.tagModel === "graph" && st?.tags?.shared && !st.tags.shared.graphLoaded && (
              <p className="text-xs text-fg-subtle">
                Neighbor graph is exported automatically when you build or rebuild Visual groups in Maintenance below; until then, this falls back to the base model.
              </p>
            )}
          </div>
          <div className={`flex flex-col gap-1 ${disabledClass}`}>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                disabled={!ml.enabled}
                checked={ml.exclusivityTraining}
                onChange={(e) =>
                  patch.mutate(
                    { ml: { exclusivityTraining: e.target.checked } },
                    { onSuccess: () => void utils.ml.status.invalidate() },
                  )
                }
              />
              <span>
                <Highlight text="Train suggestions with hard exclusivity rules" />
              </span>
            </label>
            <p className="text-xs text-fg-subtle">
              <Highlight text="Uses hard tag exclusivity rules as negative training signals for the suggestion models. Disabling this still hides conflicting tags from suggestion results." />
            </p>
          </div>
          <div className={`flex flex-col gap-2 border-t border-line pt-3 ${ml.enabled ? "" : "pointer-events-none opacity-50"}`}>
            <span className="text-sm">
              <Highlight text="Blacklisted tags" />
              <Hint text="Blacklisted tags won't be recommended on images, won't show the suggestion strip in the tag browser, and won't return results in suggest: searches." />
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-44 max-w-sm flex-1">
                <TagInput
                  placeholder="Blacklist tag…"
                  onCommit={(raw, suggestion) => addBlacklistEntry(raw, suggestion)}
                />
              </div>
              <div className="seg seg-sm" role="group" aria-label="Scope for newly blacklisted tag">
                <button
                  type="button"
                  className={newBlacklistIncludeChildren ? "on" : ""}
                  aria-pressed={newBlacklistIncludeChildren}
                  title="Blacklist this tag and all of its children"
                  disabled={!ml.enabled}
                  onClick={() => setNewBlacklistIncludeChildren(true)}
                >
                  <Highlight text="Tag & children" />
                </button>
                <button
                  type="button"
                  className={!newBlacklistIncludeChildren ? "on" : ""}
                  aria-pressed={!newBlacklistIncludeChildren}
                  title="Blacklist only this specific tag (child tags can still be suggested)"
                  disabled={!ml.enabled}
                  onClick={() => setNewBlacklistIncludeChildren(false)}
                >
                  <Highlight text="Tag only" />
                </button>
              </div>
            </div>
            {ml.suggestionBlacklist.length > 0 ? (
              <ul className="flex max-w-xl flex-col gap-1.5">
                {ml.suggestionBlacklist.map((entry) => (
                  <li
                    key={entry.tag}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface-2 px-2.5 py-1.5 text-sm"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium" title={entry.tag}>
                      <TagLabel tag={entry.tag} />
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <div className="seg seg-sm" role="group" aria-label={`Blacklist scope for ${entry.tag}`}>
                        <button
                          type="button"
                          className={entry.includeChildren ? "on" : ""}
                          aria-pressed={entry.includeChildren}
                          title="Blacklist this tag and all of its children"
                          disabled={!ml.enabled}
                          onClick={() => setBlacklistEntryScope(entry.tag, true)}
                        >
                          Tag &amp; children
                        </button>
                        <button
                          type="button"
                          className={!entry.includeChildren ? "on" : ""}
                          aria-pressed={!entry.includeChildren}
                          title="Blacklist only this specific tag (child tags can still be suggested)"
                          disabled={!ml.enabled}
                          onClick={() => setBlacklistEntryScope(entry.tag, false)}
                        >
                          Tag only
                        </button>
                      </div>
                      <button
                        type="button"
                        className="btn ghost sm px-1.5"
                        aria-label={`Remove ${entry.tag} from suggestion blacklist`}
                        title={`Remove ${entry.tag}`}
                        disabled={!ml.enabled}
                        onClick={() => removeBlacklistEntry(entry.tag)}
                      >
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-fg-subtle">
                <Highlight text="No blacklisted tags." />
              </p>
            )}
          </div>
        </div>
      </SettingsCard>

      <SettingsCard title="Visual Grouping">
        <div className="flex flex-col gap-3">
          {ml.enabled && (Boolean(vg) || Boolean(vgJob?.error && !vgJob.running)) && (
            <div className="card rounded-lg p-3 text-xs">
              {vg && (
                <div className="kv">
                  <span><Highlight text="Visual groups" /></span>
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
            </div>
          )}
          <div className={`flex flex-col gap-1 ${disabledClass}`}>
            <label className="flex flex-wrap items-center gap-2 text-sm">
              <span><Highlight text="Strictness" /></span>
              <select
                className="input w-full max-w-full min-w-0 sm:w-auto"
                title="Controls how strictly images are grouped in Browse → Visual and Search"
                disabled={!ml.enabled}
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
            <SelectOptionMatches
              options={[
                "Broad — include more images per group",
                "Balanced",
                "Tight — cleaner groups, more unclustered",
              ]}
            />
          </div>
          <label className={`flex items-center gap-2 text-sm ${disabledClass}`}>
            <input
              type="checkbox"
              disabled={!ml.enabled}
              checked={ml.autoCluster}
              onChange={(e) => patch.mutate({ ml: { autoCluster: e.target.checked } })}
            />
            <span>
              <Highlight text="Refresh visual groups after nightly scan" />
            </span>
          </label>
        </div>
      </SettingsCard>

      <SettingsCard title="Maintenance">
        <div className={`maintenance-panel ${disabledClass}`}>
          <div className="maintenance-row">
            <div>
              <div className="text-sm font-medium text-fg">
                <Highlight text="Re-embed all" />
              </div>
              <div className="text-xs text-fg-subtle">
                <Highlight text="Drops all embeddings and regenerates them in the background. Required after changing models." />
              </div>
            </div>
            <button
              className="btn sm"
              disabled={!ml.enabled || reembed.isPending}
              onClick={() => setReembedConfirm(true)}
            >
              <Highlight text="Re-embed" />
            </button>
          </div>
          <div className="maintenance-row">
            <div>
              <div className="text-sm font-medium text-fg">
                <Highlight text={vg?.built ? "Rebuild visual groups" : "Build visual groups"} />
              </div>
              <div className="text-xs text-fg-subtle">
                {ml.enabled && vgJob?.running ? (
                  `${vgJob.percent}% — ${vgJob.message ?? "building…"}`
                ) : ml.enabled && (vg?.currentModelEmbedded ?? 0) < 4 ? (
                  "Requires at least 4 embedded images for the active model"
                ) : (
                  <Highlight text="Recomputes visual groups and refreshes the neighbor graph from current embeddings" />
                )}
              </div>
            </div>
            {ml.enabled && vgJob?.running ? (
              <button
                className="btn danger sm"
                disabled={cancelGroups.isPending}
                onClick={() => cancelGroups.mutate()}
              >
                Cancel
              </button>
            ) : (
              <button
                className="btn sm"
                disabled={!ml.enabled || rebuildGroups.isPending || (vg?.currentModelEmbedded ?? 0) < 4}
                onClick={() => rebuildGroups.mutate()}
              >
                <Highlight text={vg?.built ? "Rebuild" : "Build"} />
              </button>
            )}
          </div>
        </div>
      </SettingsCard>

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
    </>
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
        <a className="btn" href="/api/export" download>
          <Highlight text="Export tags (json)" />
        </a>
        <label className={`btn ${busy ? "pointer-events-none opacity-60" : ""}`}>
          {busy ? "Importing…" : <Highlight text="Import tags (json)" />}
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
        <span>
          <Highlight text="Snapshot the database after each nightly scan" />
        </span>
      </label>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        <span><Highlight text="Keep the newest" /></span>
        <input
          className="input w-20"
          type="number"
          min={1}
          max={100}
          defaultValue={keep}
          onBlur={(e) => onChange({ keep: Math.max(1, Math.min(100, Number(e.target.value) || 7)) })}
        />
        <span><Highlight text="snapshots" /></span>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn" disabled={backupNow.isPending} onClick={() => backupNow.mutate()}>
          {backupNow.isPending ? "Backing up…" : <Highlight text="Back up now" />}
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
