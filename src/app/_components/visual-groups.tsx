"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "refr/trpc/react";
import { Icon } from "./icon";
import { usePersistentBoolean } from "refr/lib/persistent-state";
import { thumbUrl } from "refr/lib/thumbs";
import {
  isAutoVisualGroupLabel,
  UNCLUSTERED_ID,
  visualGroupTitle,
  type AdHocRegroupResult,
  type AdHocVisualGroup,
  type VisualGroupFacet,
  type VisualGroupLabelSource,
} from "refr/lib/clusters";
import type { Token } from "refr/server/services/search";

/** Clean 2x2 collage card for a visual group (used in Browse -> Visual). */
export function VisualGroupCard({
  label,
  labelSource,
  labelHint,
  count,
  previewIds,
  subgroups = 0,
  unclustered = false,
  onOpen,
  onContextMenu,
}: {
  label: string;
  labelSource?: VisualGroupLabelSource;
  labelHint?: string;
  count: number;
  previewIds: string[];
  subgroups?: number;
  unclustered?: boolean;
  onOpen: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  const thumbs = previewIds.slice(0, 4);
  const collageClass =
    thumbs.length <= 1 ? "c1" : thumbs.length === 2 ? "c2" : thumbs.length === 3 ? "c3" : "c4";
  const title = unclustered ? "Unclustered" : visualGroupTitle(label, "Untitled group", labelSource);
  const isAuto = !unclustered && isAutoVisualGroupLabel(labelSource);
  const fullTooltip = labelHint ? `${isAuto ? `*${title}` : title} — ${labelHint}` : (label || title);

  return (
    <button
      type="button"
      className={`vgroup-card ${unclustered ? "unclustered" : ""}`}
      onClick={onOpen}
      onContextMenu={onContextMenu}
      aria-label={`Open ${title} (${count.toLocaleString()} images)`}
      title={fullTooltip}
    >
      <div className="vgroup-collage-wrap">
        <div className={`vgroup-collage ${collageClass}`}>
          {thumbs.length > 0 ? (
            thumbs.map((id) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img key={id} src={thumbUrl(id)} alt="" loading="lazy" decoding="async" />
            ))
          ) : (
            <div className="grid place-items-center text-xs text-fg-subtle">—</div>
          )}
        </div>
        <span className="vgroup-count-badge">{count.toLocaleString()}</span>
      </div>
      <div className="vgroup-card-footer flex w-full items-baseline justify-between gap-2 px-2.5 py-2 text-left">
        <span
          className={`min-w-0 flex-1 truncate text-[13px] ${
            unclustered || !label
              ? "font-medium text-fg-muted"
              : isAuto
                ? "font-medium text-fg-muted"
                : "font-semibold text-fg"
          }`}
        >
          {isAuto && <span className="mr-0.5 text-fg-subtle" aria-hidden="true">*</span>}
          {title}
        </span>
        {subgroups > 0 && (
          <span className="shrink-0 text-[11px] tabular-nums text-fg-subtle">
            {subgroups} {subgroups === 1 ? "subgroup" : "subgroups"}
          </span>
        )}
      </div>
    </button>
  );
}

/**
 * Collapsible horizontal strip of visual groups inside the current Search or Browse view.
 * Queries canonical facets lazily (only while expanded) to avoid running SQL joins on every
 * view change, and always keeps the "Regroup these" action reachable for narrow slices.
 */
const AD_HOC_INITIAL_CARDS = 24;

export function VisualGroupsStrip({
  storageKey,
  scope,
  enabled,
  hasCanonical = true,
  canRegroup = true,
  regroupDisabledReason,
  onSelectFacet,
  adHocResult,
  activeAdHocId,
  onAdHocChange,
  onSelectAdHoc,
}: {
  storageKey: string;
  scope: { tokens?: Token[]; pathPrefix?: string; tag?: string; recursive?: boolean };
  enabled: boolean;
  hasCanonical?: boolean;
  canRegroup?: boolean;
  regroupDisabledReason?: string;
  onSelectFacet: (group: VisualGroupFacet) => void;
  adHocResult: AdHocRegroupResult | null;
  activeAdHocId: number | null;
  onAdHocChange: (result: AdHocRegroupResult | null) => void;
  onSelectAdHoc: (group: AdHocVisualGroup | null) => void;
}) {
  const [open, setOpen] = usePersistentBoolean(storageKey, () => false);
  const [adHocLimit, setAdHocLimit] = useState(AD_HOC_INITIAL_CARDS);
  const scrollRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);
  const scopeKey = JSON.stringify(scope);

  const isAdHoc = adHocResult !== null;
  const facetsQ = api.clusters.facets.useQuery(
    { ...scope, limit: 18 },
    { enabled: enabled && hasCanonical && open && !isAdHoc, staleTime: 60_000 },
  );

  const regroupM = api.clusters.regroup.useMutation({
    meta: { customFeedback: true },
  });
  const resetRegroup = regroupM.reset;

  // Invalidate in-flight regroup completions and clear stale errors when scope changes.
  useEffect(() => {
    requestSeqRef.current++;
    resetRegroup();
    setAdHocLimit(AD_HOC_INITIAL_CARDS);
  }, [scopeKey, resetRegroup]);

  const runRegroup = () => {
    const seq = ++requestSeqRef.current;
    regroupM.mutate(scope, {
      onSuccess: (res) => {
        if (seq !== requestSeqRef.current) return;
        setAdHocLimit(AD_HOC_INITIAL_CARDS);
        onAdHocChange(res);
        onSelectAdHoc(null);
        setOpen(true);
      },
    });
  };

  const facetList = facetsQ.data?.groups ?? [];
  const adHocCards: AdHocVisualGroup[] = adHocResult
    ? [
        ...adHocResult.groups,
        ...(adHocResult.unclusteredIds.length > 0
          ? [
              {
                id: UNCLUSTERED_ID,
                label: "Unclustered",
                size: adHocResult.unclusteredIds.length,
                topTags: [],
                previewIds: adHocResult.unclusteredIds.slice(0, 4),
                fileIds: adHocResult.unclusteredIds,
              },
            ]
          : []),
      ]
    : [];
  const itemCount = isAdHoc ? adHocResult.groups.length : facetList.length;

  // Horizontal mouse-wheel scroll while hovering the strip (only when horizontally scrollable).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !open || (isAdHoc ? adHocCards.length : facetList.length) === 0) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY !== 0 && e.deltaX === 0 && el.scrollWidth > el.clientWidth) {
        el.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [open, isAdHoc, adHocCards.length, facetList.length]);

  if (!enabled) return null;

  return (
    <div className="mb-2 mt-1 rounded card">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs font-semibold">
        <button
          type="button"
          className="hover:underline"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? "down" : "right"} /> {isAdHoc ? "Regrouped" : "Visual groups"}
        </button>
        {(open || isAdHoc) && (
          <span className="font-normal tabular-nums text-fg-subtle">
            {!isAdHoc && facetsQ.isLoading ? "…" : itemCount}
          </span>
        )}
        {isAdHoc && adHocResult.truncated && (
          <span className="font-normal text-[11px] text-fg-subtle">
            (newest {adHocResult.totalFiles.toLocaleString()} images)
          </span>
        )}

        <div className="ml-auto flex items-center gap-1.5 font-normal">
          {isAdHoc ? (
            <button
              type="button"
              className="btn ghost sm"
              title="Discard temporary regrouping and return to saved visual groups"
              onClick={() => {
                onSelectAdHoc(null);
                onAdHocChange(null);
              }}
            >
              Clear regroup
            </button>
          ) : (
            <button
              type="button"
              className="btn ghost sm"
              disabled={!canRegroup || regroupM.isPending}
              title={
                !canRegroup
                  ? (regroupDisabledReason ?? "Enable Semantic Search with EVoC installed to regroup")
                  : "Run fresh visual grouping on just these results"
              }
              onClick={runRegroup}
            >
              {regroupM.isPending ? "Grouping…" : "Regroup these"}
            </button>
          )}
        </div>
      </div>

      {regroupM.error && (
        <p role="alert" className="px-3 pb-2 text-xs text-danger">
          {regroupM.error.message}
        </p>
      )}

      {open && (
        isAdHoc ? (
          adHocCards.length > 0 ? (
            <div ref={scrollRef} className="scroll-thin flex gap-2.5 overflow-x-auto px-3 pb-3">
              {adHocCards.slice(0, adHocLimit).map((g) => {
                const selected = activeAdHocId === g.id;
                const unclustered = g.id === UNCLUSTERED_ID;
                const thumbs = g.previewIds.slice(0, 4);
                const collageClass =
                  thumbs.length <= 1 ? "c1" : thumbs.length === 2 ? "c2" : thumbs.length === 3 ? "c3" : "c4";
                const title = unclustered ? "Unclustered" : visualGroupTitle(g.label);
                return (
                  <button
                    key={g.id}
                    type="button"
                    className={`vgroup-strip-card ${selected ? "sel" : ""} ${unclustered ? "unclustered" : ""}`}
                    aria-pressed={selected}
                    title={selected ? `${title} — click to show all results` : `${title} (${g.size.toLocaleString()} images)`}
                    onClick={() => onSelectAdHoc(selected ? null : g)}
                  >
                    <div className={`vgroup-strip-collage ${collageClass}`}>
                      {thumbs.map((id) => (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img key={id} src={thumbUrl(id)} alt="" loading="lazy" decoding="async" />
                      ))}
                      <span className="vgroup-count-badge">{g.size.toLocaleString()}</span>
                    </div>
                    <span className={`vgroup-strip-label ${unclustered ? "text-fg-muted" : ""}`}>{title}</span>
                  </button>
                );
              })}
              {adHocCards.length > adHocLimit && (
                <button
                  type="button"
                  className="vgroup-strip-card items-center justify-center p-3 text-center text-xs font-medium text-fg-muted hover:text-accent"
                  onClick={() => setAdHocLimit((n) => n + AD_HOC_INITIAL_CARDS)}
                >
                  Show {(adHocCards.length - adHocLimit).toLocaleString()} more
                </button>
              )}
            </div>
          ) : (
            <p className="px-3 pb-3 text-xs text-fg-subtle">
              Not enough similar images here to form separate groups.
            </p>
          )
        ) : facetsQ.isLoading ? (
          <p className="px-3 pb-3 text-xs text-fg-subtle">Loading visual groups…</p>
        ) : facetsQ.isError ? (
          <div role="alert" className="flex items-center gap-2 px-3 pb-3 text-xs text-danger">
            <span>Could not load visual groups: {facetsQ.error.message}</span>
            <button type="button" className="btn ghost sm" onClick={() => void facetsQ.refetch()}>
              Retry
            </button>
          </div>
        ) : facetList.length > 0 ? (
          <div ref={scrollRef} className="scroll-thin flex gap-2.5 overflow-x-auto px-3 pb-3">
            {facetList.map((g) => {
              const thumbs = g.previewIds.slice(0, 4);
              const collageClass =
                thumbs.length <= 1 ? "c1" : thumbs.length === 2 ? "c2" : thumbs.length === 3 ? "c3" : "c4";
              const title = visualGroupTitle(g.label);
              const countDetail =
                g.matchCount < g.totalSize
                  ? `${g.matchCount.toLocaleString()} of ${g.totalSize.toLocaleString()} in group`
                  : `${g.matchCount.toLocaleString()} images`;
              return (
                <button
                  key={g.id}
                  type="button"
                  className="vgroup-strip-card"
                  title={`${title} — ${countDetail}`}
                  onClick={() => onSelectFacet(g)}
                >
                  <div className={`vgroup-strip-collage ${collageClass}`}>
                    {thumbs.map((id) => (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img key={id} src={thumbUrl(id)} alt="" loading="lazy" decoding="async" />
                    ))}
                    <span className="vgroup-count-badge">
                      {g.matchCount < g.totalSize
                        ? `${g.matchCount.toLocaleString()}/${g.totalSize.toLocaleString()}`
                        : g.matchCount.toLocaleString()}
                    </span>
                  </div>
                  <span className="vgroup-strip-label">{title}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <p className="px-3 pb-3 text-xs text-fg-subtle">
            {hasCanonical
              ? "No saved visual groups split these results — use “Regroup these” to group this slice."
              : "Visual groups aren’t built yet — use “Regroup these” for a quick grouping, or build groups in Browse → Visual."}
          </p>
        )
      )}
    </div>
  );
}
