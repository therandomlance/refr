"use client";

import { useMemo, useState } from "react";
import { api } from "refr/trpc/react";
import { Icon } from "refr/app/_components/icon";
import { Highlight } from "./highlight";
import {
  MONTH_LABELS,
  formatBytes,
  type ArchiveYearStat,
  type TagTreeStatNode,
} from "refr/lib/stats";

function splitTagPath(value: string): { ns: string; leaf: string } {
  const i = value.lastIndexOf("/");
  return i === -1 ? { ns: "", leaf: value } : { ns: value.slice(0, i + 1), leaf: value.slice(i + 1) };
}

function libraryLabel(lib: { path: string; alias?: string }): string {
  const alias = lib.alias?.trim();
  if (alias) return alias;
  return lib.path;
}

export function StatsPanel({ onOpenTagRules }: { onOpenTagRules: () => void }) {
  const statsQ = api.settings.stats.useQuery();
  const [ruleFilter, setRuleFilter] = useState("");
  const [expandedTags, setExpandedTags] = useState<Set<string>>(() => new Set());
  const [selectedYear, setSelectedYear] = useState<number | null>(null);

  const data = statsQ.data;

  const filteredRules = useMemo(() => {
    if (!data) return [];
    const q = ruleFilter.trim().toLowerCase();
    if (!q) return data.tagRules.targets;
    return data.tagRules.targets.filter((r) => r.target.toLowerCase().includes(q));
  }, [data, ruleFilter]);

  if (statsQ.isLoading || !data) {
    return <p className="py-6 text-sm text-fg-subtle">Loading stats…</p>;
  }

  const taggedPct =
    data.media.totalFiles > 0 ? (data.tagging.taggedFiles / data.media.totalFiles) * 100 : 0;
  const totalLibFiles = data.libraries.reduce((sum, l) => sum + l.files, 0);
  const totalFormatFiles = data.formats.reduce((sum, f) => sum + f.count, 0);
  const hasExpandableTags = data.tagTree.some((n) => n.children.length > 0);
  const activeYear: ArchiveYearStat | null =
    selectedYear !== null ? data.timeline.find((y) => y.year === selectedYear) ?? null : null;

  const toggleTagNode = (name: string) => {
    setExpandedTags((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const expandTopTags = () => {
    const first = data.tagTree.find((n) => n.children.length > 0);
    if (first) setExpandedTags(new Set([first.name]));
  };

  return (
    <div className="stats-wrap">
      {/* Row 1: 3 Hero KPI cards */}
      <div className="stats-kpi-grid">
        <section className="stats-kpi-card">
          <div className="stats-kpi-top">
            <span><Highlight text="Total media" /></span>
            <span className="stats-pill">{formatBytes(data.media.totalBytes)}</span>
          </div>
          <div className="stats-kpi-val">{data.media.totalFiles.toLocaleString()}</div>
          <div className="stats-kpi-sub">
            <span>{data.media.images.toLocaleString()} <Highlight text="images" /></span>
            <span>·</span>
            <span>{data.media.videos.toLocaleString()} <Highlight text="videos" /></span>
          </div>
          <div className="stats-kpi-foot">
            <span>{data.media.totalPaths.toLocaleString()} <Highlight text="paths" /></span>
            {data.media.duplicateCopies > 0 && (
              <>
                <span>·</span>
                <span>{data.media.duplicateCopies.toLocaleString()} <Highlight text="duplicate copies" /></span>
              </>
            )}
          </div>
        </section>

        <section className="stats-kpi-card">
          <div className="stats-kpi-top">
            <span><Highlight text="Tagged coverage" /></span>
            <span className="stats-pill accent">{taggedPct.toFixed(1)}%</span>
          </div>
          <div className="stats-kpi-headline">
            <div className="stats-kpi-val">{data.tagging.taggedFiles.toLocaleString()}</div>
            <div className="stats-kpi-sub">
              <span>{data.tagging.untaggedFiles.toLocaleString()} <Highlight text="untagged" /></span>
              <span>·</span>
              <span>{data.tagging.avgTagsPerTagged.toFixed(1)} <Highlight text="tags / file" /></span>
            </div>
          </div>
          <div className="stats-bar-track sm">
            <div className="stats-bar-fill" style={{ width: `${Math.min(100, taggedPct)}%` }} />
          </div>
          {data.libraries.length > 0 && (
            <div className="stats-kpi-libs scroll-thin">
              {data.libraries.map((lib) => {
                const pct = lib.files > 0 ? Math.round((lib.taggedFiles / lib.files) * 100) : 0;
                return (
                  <div key={lib.path} className="stats-kpi-lib-row">
                    <span className="stats-kpi-lib-name" title={lib.path}>
                      {libraryLabel(lib)}
                    </span>
                    <div className="stats-bar-track xs">
                      <div className="stats-bar-fill" style={{ width: `${pct}%` }} />
                    </div>
                    <span className="stats-kpi-lib-pct">{pct}%</span>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="stats-kpi-card">
          <div className="stats-kpi-top">
            <span><Highlight text="Curated metadata" /></span>
          </div>
          <div className="stats-kpi-val">{data.curated.favorites.toLocaleString()}</div>
          <div className="stats-kpi-sub">
            <span><Highlight text="favorites" /></span>
          </div>
          <div className="stats-kpi-foot">
            <span>{data.curated.notes.toLocaleString()} <Highlight text="notes" /></span>
            <span>·</span>
            <span>{data.curated.sources.toLocaleString()} <Highlight text="sources" /></span>
            <span>·</span>
            <span>{data.curated.hiddenDuplicates.toLocaleString()} <Highlight text="hidden dups" /></span>
          </div>
        </section>
      </div>

      {/* Row 2: Libraries & media | Top tags tree */}
      <div className="stats-row">
        <section className="stats-card">
          <div className="stats-card-head">
            <h2><Highlight text="Libraries & media" /></h2>
          </div>

          {data.libraries.length > 0 ? (
            <div className="stats-lib-list scroll-thin">
              {data.libraries.map((lib) => {
                const share = totalLibFiles > 0 ? (lib.files / totalLibFiles) * 100 : 0;
                return (
                  <div key={lib.path} className="stats-lib-row">
                    <span className="stats-lib-name" title={lib.path}>
                      {libraryLabel(lib)}
                    </span>
                    <span className="stats-lib-pct">{share.toFixed(1)}%</span>
                    <div className="stats-bar-track">
                      <div className="stats-bar-fill" style={{ width: `${Math.min(100, share)}%` }} />
                    </div>
                    <span className="stats-lib-count">{lib.files.toLocaleString()}</span>
                    <span className="stats-lib-size">{formatBytes(lib.bytes)}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-xs text-fg-subtle">No library paths configured.</p>
          )}

          <div className="stats-sec-sep mt-auto">
            <div className="stats-sub-lbl">
              <Highlight text="Formats" />
            </div>
            {data.formats.length > 0 ? (
              <>
                <div className="stats-stack-bar">
                  {data.formats.map((f, i) => {
                    const pct = totalFormatFiles > 0 ? (f.count / totalFormatFiles) * 100 : 0;
                    return (
                      <div
                        key={f.label}
                        className={`stats-stack-seg stats-fmt-${i % 6}`}
                        style={{ width: `${pct}%` }}
                        title={`${f.label}: ${f.count.toLocaleString()} (${pct.toFixed(1)}%)`}
                      />
                    );
                  })}
                </div>
                <div className="stats-legend-grid">
                  {data.formats.map((f, i) => (
                    <div key={f.label} className="stats-legend-item">
                      <span className={`stats-legend-swatch stats-fmt-${i % 6}`} />
                      <span><Highlight text={f.label} /></span>
                      <b>{f.count.toLocaleString()}</b>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <p className="text-xs text-fg-subtle">No indexed media yet.</p>
            )}
          </div>
        </section>

        <section className="stats-card">
          <div className="stats-card-head">
            <h2><Highlight text="Top tags" /></h2>
            {hasExpandableTags && (
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => (expandedTags.size > 0 ? setExpandedTags(new Set()) : expandTopTags())}
              >
                {expandedTags.size > 0 ? "Collapse all" : "Expand top"}
              </button>
            )}
          </div>

          {data.tagTree.length > 0 ? (
            <div className="stats-tag-tree scroll-thin">
              <TagTreeBranch
                nodes={data.tagTree}
                depth={0}
                parentTotal={null}
                expanded={expandedTags}
                onToggle={toggleTagNode}
              />
            </div>
          ) : (
            <p className="text-xs text-fg-subtle">No tags yet.</p>
          )}
        </section>
      </div>

      {/* Row 3: Tag rules | Storage & workspace */}
      <div className="stats-row">
        <section className="stats-card">
          <div className="stats-card-head">
            <h2><Highlight text="Tag rules" /></h2>
            <button type="button" className="btn ghost sm" onClick={onOpenTagRules}>
              Edit rules →
            </button>
          </div>

          <div className="stats-rule-summary">
            <div className="stats-mini-tile">
              <strong>{data.tagging.uniqueTags.toLocaleString()}</strong>
              <span><Highlight text="Unique tags" /></span>
            </div>
            <div className="stats-mini-tile">
              <strong>{data.tagging.tagLinks.toLocaleString()}</strong>
              <span><Highlight text="Tag links" /></span>
            </div>
            <div className="stats-mini-tile">
              <strong>{data.tagRules.implicationCount.toLocaleString()}</strong>
              <span><Highlight text="Implications" /></span>
            </div>
            <div className="stats-mini-tile">
              <strong>{data.tagRules.aliasCount.toLocaleString()}</strong>
              <span><Highlight text="Aliases" /></span>
            </div>
            <div className="stats-mini-tile">
              <strong>{data.tagRules.exclusivityCount.toLocaleString()}</strong>
              <span><Highlight text="Exclusivity" /></span>
            </div>
          </div>

          {data.tagRules.targets.length > 0 ? (
            <>
              <input
                type="search"
                className="input w-full py-1.5 text-xs"
                value={ruleFilter}
                onChange={(e) => setRuleFilter(e.target.value)}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                data-1p-ignore="true"
                data-lpignore="true"
                data-bwignore="true"
                placeholder="Filter implied tags…"
                aria-label="Filter implied tags"
              />
              <div className="stats-cov-scroll scroll-thin">
                <table className="stats-cov-table">
                  <thead>
                    <tr>
                      <th><Highlight text="Implied tag" /></th>
                      <th className="num"><Highlight text="Rules" /></th>
                      <th className="num"><Highlight text="Tagged files" /></th>
                      <th className="num"><Highlight text="Folder matches" /></th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRules.length > 0 ? (
                      filteredRules.map((r) => {
                        const { ns, leaf } = splitTagPath(r.target);
                        return (
                          <tr key={r.target}>
                            <td>
                              {ns && <span className="text-fg-subtle">{ns}</span>}
                              <span className="font-medium text-fg">{leaf}</span>
                            </td>
                            <td className="num text-fg-subtle">{r.ruleCount}</td>
                            <td className="num">{r.taggedFiles.toLocaleString()}</td>
                            <td className={`num ${r.folderMatches > 0 ? "" : "text-fg-subtle"}`}>
                              {r.folderMatches > 0 ? r.folderMatches.toLocaleString() : "—"}
                            </td>
                          </tr>
                        );
                      })
                    ) : (
                      <tr>
                        <td colSpan={4} className="py-5 text-center text-xs text-fg-subtle">
                          No matching rules.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <p className="text-xs text-fg-subtle">No implication rules configured yet.</p>
          )}
        </section>

        <section className="stats-card">
          <div className="stats-card-head">
            <h2><Highlight text="Storage & workspace" /></h2>
            <span className="stats-pill">{formatBytes(data.storage.totalBytes)}</span>
          </div>

          <div className="stats-storage-list">
            <div className="kv">
              <span><Highlight text="Database" /></span>
              <b>{formatBytes(data.storage.dbBytes)}</b>
            </div>
            <div className="kv">
              <span><Highlight text="Thumbnail cache" /></span>
              <b>{formatBytes(data.storage.thumbBytes)}</b>
            </div>
            <div className="kv">
              <span>
                <Highlight text="Database backups" /> ({data.storage.backupCount} kept)
              </span>
              <b>{formatBytes(data.storage.backupBytes)}</b>
            </div>
            <div className="kv">
              <span><Highlight text="ML model & neighbor graph" /></span>
              <b>{formatBytes(data.storage.mlBytes)}</b>
            </div>
          </div>

          <div className="stats-sec-sep mt-auto">
            <div className="stats-sub-lbl">
              <Highlight text="Workspace" />
            </div>
            <div className="stats-ws-strip">
              <div className="stats-mini-tile">
                <strong>{data.workspace.boards.toLocaleString()}</strong>
                <span><Highlight text="Boards" /></span>
              </div>
              <div className="stats-mini-tile">
                <strong>{data.workspace.palettes.toLocaleString()}</strong>
                <span><Highlight text="Palettes" /></span>
              </div>
              <div className="stats-mini-tile">
                <strong>{data.workspace.queues.toLocaleString()}</strong>
                <span><Highlight text="Queues" /></span>
              </div>
              <div className="stats-mini-tile">
                <strong>{data.workspace.searches.toLocaleString()}</strong>
                <span><Highlight text="Searches" /></span>
              </div>
              <div className="stats-mini-tile">
                <strong>{data.workspace.sessions.toLocaleString()}</strong>
                <span><Highlight text="Sessions" /></span>
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Row 4: Archive timeline (clickable years -> monthly breakdown) */}
      <section className="stats-card">
        <div className="stats-card-head">
          <div className="flex items-center gap-2.5">
            <h2>
              <Highlight text="Archive timeline" />
              {activeYear ? ` · ${activeYear.year}` : ""}
            </h2>
            {activeYear ? (
              <span className="stats-pill accent">{activeYear.count.toLocaleString()} files</span>
            ) : (
              data.timeline.length > 0 && <span className="stats-pill">Click a year</span>
            )}
          </div>
          {activeYear && (
            <button type="button" className="btn sm" onClick={() => setSelectedYear(null)}>
              <Icon name="left" size={14} />
              All years
            </button>
          )}
        </div>

        {data.timeline.length > 0 ? (
          <ArchiveTimelineChart
            years={data.timeline}
            activeYear={activeYear}
            onSelectYear={setSelectedYear}
          />
        ) : (
          <p className="text-xs text-fg-subtle">No dated files indexed yet.</p>
        )}
      </section>
    </div>
  );
}

function TagTreeBranch({
  nodes,
  depth,
  parentTotal,
  expanded,
  onToggle,
}: {
  nodes: TagTreeStatNode[];
  depth: number;
  parentTotal: number | null;
  expanded: Set<string>;
  onToggle: (name: string) => void;
}) {
  const maxSibling = Math.max(...nodes.map((n) => n.count), 1);
  const clampedDepth = Math.min(depth, 3);

  return (
    <>
      {nodes.map((node) => {
        const hasKids = node.children.length > 0;
        const isOpen = hasKids && expanded.has(node.name);
        const barPct = (node.count / maxSibling) * 100;
        const sharePct = parentTotal && parentTotal > 0 ? Math.round((node.count / parentTotal) * 100) : null;

        return (
          <div key={node.name} className={`stats-tag-node ${isOpen ? "open" : ""}`} data-depth={clampedDepth}>
            {hasKids ? (
              <button
                type="button"
                className="stats-tag-line expandable"
                aria-expanded={isOpen}
                onClick={() => onToggle(node.name)}
              >
                <span className={`stats-tag-caret ${isOpen ? "open" : ""}`}>
                  <Icon name="right" size={13} />
                </span>
                <span className="stats-tag-name" title={node.name}>
                  <span className="stats-tag-seg">{node.label}</span>
                  <span className="stats-tag-kids-cnt">{node.children.length}</span>
                </span>
                <div className="stats-bar-track sm">
                  <div className="stats-bar-fill" style={{ width: `${barPct}%` }} />
                </div>
                <span className="stats-tag-nums">
                  <b>{node.count.toLocaleString()}</b>
                  {sharePct !== null && <small>{sharePct}%</small>}
                </span>
              </button>
            ) : (
              <div className="stats-tag-line">
                <span className="stats-tag-caret leaf" aria-hidden="true">•</span>
                <span className="stats-tag-name" title={node.name}>
                  <span className="stats-tag-seg">{node.label}</span>
                </span>
                <div className="stats-bar-track sm">
                  <div className="stats-bar-fill" style={{ width: `${barPct}%` }} />
                </div>
                <span className="stats-tag-nums">
                  <b>{node.count.toLocaleString()}</b>
                  {sharePct !== null && <small>{sharePct}%</small>}
                </span>
              </div>
            )}

            {isOpen && (
              <div className="stats-tag-kids" data-depth={Math.min(depth + 1, 3)}>
                <TagTreeBranch
                  nodes={node.children}
                  depth={depth + 1}
                  parentTotal={node.count}
                  expanded={expanded}
                  onToggle={onToggle}
                />
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

function ArchiveTimelineChart({
  years,
  activeYear,
  onSelectYear,
}: {
  years: ArchiveYearStat[];
  activeYear: ArchiveYearStat | null;
  onSelectYear: (year: number) => void;
}) {
  const W = 720;
  const H = 150;
  const padT = 22;
  const padB = 24;
  const plotH = H - padT - padB;

  const formatShort = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

  if (activeYear) {
    const max = Math.max(...activeYear.months, 1);
    const slot = W / 12;
    const barW = Math.min(34, slot * 0.58);
    return (
      <svg className="stats-chart-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Monthly breakdown for ${activeYear.year}`}>
        <line x1="0" y1={padT + plotH} x2={W} y2={padT + plotH} className="stats-chart-grid" />
        <line x1="0" y1={padT + plotH * 0.5} x2={W} y2={padT + plotH * 0.5} className="stats-chart-grid" strokeDasharray="3 4" />
        {activeYear.months.map((count, idx) => {
          const h = count > 0 ? Math.max(3, (count / max) * plotH) : 0;
          const x = idx * slot + (slot - barW) / 2;
          const y = padT + plotH - h;
          return (
            <g key={MONTH_LABELS[idx]}>
              {h > 0 && (
                <rect className="stats-chart-bar" x={x} y={y} width={barW} height={h} rx="4">
                  <title>{`${MONTH_LABELS[idx]} ${activeYear.year}: ${count.toLocaleString()} files`}</title>
                </rect>
              )}
              {count > 0 && (
                <text className="stats-chart-val" x={x + barW / 2} y={y - 5} textAnchor="middle">
                  {formatShort(count)}
                </text>
              )}
              <text className="stats-chart-lbl" x={x + barW / 2} y={H - 6} textAnchor="middle">
                {MONTH_LABELS[idx]}
              </text>
            </g>
          );
        })}
      </svg>
    );
  }

  const max = Math.max(...years.map((y) => y.count), 1);
  const slot = W / Math.max(years.length, 1);
  const barW = Math.min(54, slot * 0.56);

  return (
    <svg className="stats-chart-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Archive files by year">
      <line x1="0" y1={padT + plotH} x2={W} y2={padT + plotH} className="stats-chart-grid" />
      <line x1="0" y1={padT + plotH * 0.5} x2={W} y2={padT + plotH * 0.5} className="stats-chart-grid" strokeDasharray="3 4" />
      {years.map((d, idx) => {
        const h = Math.max(3, (d.count / max) * plotH);
        const x = idx * slot + (slot - barW) / 2;
        const y = padT + plotH - h;
        return (
          <g
            key={d.year}
            className="stats-chart-col"
            role="button"
            tabIndex={0}
            aria-label={`${d.year}: ${d.count.toLocaleString()} files. View monthly breakdown`}
            onClick={() => onSelectYear(d.year)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelectYear(d.year);
              }
            }}
          >
            {/* Full-slot hit area makes short bars easy to click */}
            <rect x={idx * slot} y={0} width={slot} height={H} fill="transparent" />
            <rect className="stats-chart-bar clickable" x={x} y={y} width={barW} height={h} rx="4">
              <title>{`${d.year}: ${d.count.toLocaleString()} files — click for monthly breakdown`}</title>
            </rect>
            <text className="stats-chart-val" x={x + barW / 2} y={y - 5} textAnchor="middle">
              {formatShort(d.count)}
            </text>
            <text className="stats-chart-lbl" x={x + barW / 2} y={H - 6} textAnchor="middle">
              {d.year}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
