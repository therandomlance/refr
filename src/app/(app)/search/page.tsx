"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { api } from "refr/trpc/react";
import { MediaGrid } from "refr/app/_components/media-grid";
import { SidePanel } from "refr/app/_components/side-panel";
import { TagInput } from "refr/app/_components/tag-input";
import { useFileContextMenu } from "refr/app/_components/file-menu";
import { SavedSearches } from "refr/app/_components/saved-searches";
import { PromptDialog } from "refr/app/_components/dialog";
import { VisualGroupsStrip } from "refr/app/_components/visual-groups";
import { commitToken, isVectorToken, parseQuery, serializeQuery, tokenSchema, type Sort, type Token } from "refr/server/services/search";
import { KEYWORD_HINTS, KEYWORD_NAMES } from "refr/lib/keywords";
import { useSuggestionActions } from "refr/app/_components/tag-actions";
import { Icon } from "refr/app/_components/icon";
import type { SavedNode } from "refr/lib/saved-searches";
import { thumbUrl } from "refr/lib/thumbs";
import { UNCLUSTERED_ID, visualGroupTitle, type AdHocRegroupResult, type AdHocVisualGroup } from "refr/lib/clusters";

function isPositiveClusterToken(t: Token): boolean {
  return t.kind === "cluster" && !t.negate && !t.or && /^\d+$/.test(t.tag) && Number(t.tag) > 0;
}

export default function SearchPage() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  const [tokens, setTokens] = useState<Token[]>(() => tokensFromUrl(params));
  const [sort, setSort] = useState<Sort>(() => {
    const initial = tokensFromUrl(params);
    return initial.some(isVectorToken) || initial.some(isPositiveClusterToken) ? "similarity" : "date";
  });
  const skipAutoSortRef = useRef(false);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [savePrompt, setSavePrompt] = useState(false);
  // name of the saved search loaded via "Edit search" — Update overwrites it
  const [editingSaved, setEditingSaved] = useState<string | null>(null);
  const [hideReviewed, setHideReviewed] = useState(false);
  const [adHocResult, setAdHocResult] = useState<AdHocRegroupResult | null>(null);
  const [activeAdHoc, setActiveAdHoc] = useState<AdHocVisualGroup | null>(null);
  const fileMenu = useFileContextMenu(selection, setSelection);
  // click-to-edit: the chip leaves the bar and its text goes back into the input;
  // the next commit is inserted where the chip was.
  const [seed, setSeed] = useState<{ text: string; key: number } | null>(null);
  const editAt = useRef<number | null>(null);

  const saved = api.searches.list.useQuery();
  const utils = api.useUtils();
  const saveM = api.searches.save.useMutation({ onSuccess: () => void utils.searches.list.invalidate() });

  // a deleted (or externally renamed) search ends edit mode
  useEffect(() => {
    if (editingSaved && saved.data && !hasSearch(saved.data, editingSaved)) setEditingSaved(null);
  }, [saved.data, editingSaved]);
  const updateSaved = () => {
    if (!editingSaved || tokens.length === 0) return;
    saveM.mutate({ name: editingSaved, tokens, sort }, { onSuccess: () => setEditingSaved(null) });
  };

  // suggest:<tag> chip → tiles get the same accept/deny actions as the browse
  // suggestion strips, scoped to that tag.
  const suggestTag = tokens.find((t) => t.kind === "tag" && t.tag.startsWith("suggest:"))?.tag.slice("suggest:".length);
  const decisions = useSuggestionActions(suggestTag ?? null);

  // Clear ephemeral ad-hoc grouping when query tokens change
  const tokensKey = JSON.stringify(tokens);
  useEffect(() => {
    setAdHocResult(null);
    setActiveAdHoc(null);
  }, [tokensKey]);

  // keep ?q= in sync (JSON form — shareable)
  useEffect(() => {
    const p = new URLSearchParams(params.toString());
    if (tokens.length === 0) p.delete("q");
    else p.set("q", JSON.stringify(tokens));
    const next = p.toString();
    const current = params.toString();
    if (next !== current) router.replace(next ? `${pathname}?${next}` : pathname);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokens]);

  // reverse sync: external URL changes (e.g. file-menu "Find similar" / "Show visual group" push,
  // back/forward) → tokens.
  useEffect(() => {
    const urlTokens = tokensFromUrl(params);
    if (JSON.stringify(urlTokens) !== JSON.stringify(tokens)) setTokens(urlTokens);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);

  const hasVectorChip = tokens.some(isVectorToken);
  const hasPositiveClusterChip = tokens.some(isPositiveClusterToken);
  const mlStatus = api.ml.status.useQuery();
  const visualTreeQ = api.clusters.tree.useQuery(undefined, {
    staleTime: 60_000,
  });
  const visualById = useMemo(
    () => new Map((visualTreeQ.data?.nodes ?? []).map((n) => [n.id, n])),
    [visualTreeQ.data?.nodes],
  );
  const visualAvailable =
    (visualTreeQ.data?.summary.built ?? false) && (visualTreeQ.data?.summary.groupCount ?? 0) > 0;
  const visualStripEnabled = visualAvailable || mlStatus.data?.state === "ready";
  const clusterReadinessQ = api.clusters.readiness.useQuery(undefined, {
    enabled: visualStripEnabled && mlStatus.data?.enabled === true,
    staleTime: 60_000,
  });
  const canRegroup =
    mlStatus.data?.enabled === true &&
    (clusterReadinessQ.data
      ? clusterReadinessQ.data.pythonExists && clusterReadinessQ.data.evocInstalled
      : mlStatus.data?.state === "ready");
  const regroupDisabledReason = !mlStatus.data?.enabled
    ? "Enable Semantic Search in Settings to regroup images."
    : clusterReadinessQ.data && !clusterReadinessQ.data.evocInstalled
      ? "EVoC clustering package is not installed yet."
      : undefined;

  // similarity ("Most typical" for groups) is the natural ordering for semantic/similar
  // and visual-group searches; revert to date when neither chip is active.
  const prevPositiveCluster = useRef(hasPositiveClusterChip);
  useEffect(() => {
    if (skipAutoSortRef.current) {
      skipAutoSortRef.current = false;
      prevPositiveCluster.current = hasPositiveClusterChip;
      return;
    }
    if (hasVectorChip) {
      if (sort !== "similarity") setSort("similarity");
    } else if (hasPositiveClusterChip && !prevPositiveCluster.current) {
      if (sort !== "similarity") setSort("similarity");
    } else if (sort === "similarity" && !hasPositiveClusterChip) {
      setSort("date");
    }
    prevPositiveCluster.current = hasPositiveClusterChip;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasVectorChip, hasPositiveClusterChip]);

  const addChip = useCallback(
    (raw: string, suggestion?: string) => {
      const at = editAt.current;
      editAt.current = null;
      const insert = (ts: Token[], token: Token) =>
        at === null || at > ts.length ? [...ts, token] : [...ts.slice(0, at), token, ...ts.slice(at)];
      if (raw.startsWith('"')) {
        const value = raw.replace(/^"+/, "").replace(/"$/, "").trim();
        if (!value) return;
        setTokens((ts) =>
          ts.some(isVectorToken) ? ts : insert(ts, { kind: "text", tag: value, negate: false, exact: false, or: false, wildcard: false }),
        );
        return;
      }
      const token = commitToken(raw, suggestion);
      if (!token) return;
      if (isVectorToken(token)) {
        setTokens((ts) => (ts.some(isVectorToken) ? ts : insert(ts, token)));
        return;
      }
      setTokens((ts) => insert(ts, token));
    },
    [],
  );

  const selectVisualGroupChip = (clusterId: number) => {
    const chip: Token = {
      kind: "cluster",
      tag: String(clusterId),
      negate: false,
      exact: false,
      or: false,
      wildcard: false,
    };
    setTokens((ts) => {
      // Replace any existing positive visual-group chip so drilling into subgroups stays clean.
      const rest = ts.filter((t) => !(t.kind === "cluster" && !t.negate && !t.or));
      return [...rest, chip];
    });
  };

  const removeChip = (i: number) => {
    if (editAt.current !== null && editAt.current > i) editAt.current--;
    setTokens((ts) => ts.filter((_, j) => j !== i));
  };
  const editChip = (i: number) => {
    const t = tokens[i];
    if (!t || t.kind === "similar" || t.kind === "cluster") return;
    const text = t.kind === "text" ? `"${t.tag}` : serializeQuery([t]);
    setTokens((ts) => ts.filter((_, j) => j !== i));
    editAt.current = i;
    setSeed({ text, key: Date.now() });
  };

  const saveLabel = () => {
    const text = serializeQuery(tokens);
    if (text) return text;
    const clusterTok = tokens.find((t) => t.kind === "cluster");
    if (clusterTok) {
      if (clusterTok.tag === "unclustered" || clusterTok.tag === "-1") return "Unclustered";
      const node = visualById.get(Number(clusterTok.tag));
      return node ? visualGroupTitle(node.label) : "Visual group";
    }
    return "Search";
  };

  return (
    <div className="flex min-h-0 flex-1">
      <SidePanel
        head={
          <>
            <h2 className="text-[13px] font-semibold">Saved searches</h2>
            <button className="btn" style={{ padding: "3px 10px", fontSize: 12 }} onClick={() => setSavePrompt(true)} disabled={tokens.length === 0} title={editingSaved ? "Save as a new search" : undefined}>
              Save
            </button>
          </>
        }
      >
        <SavedSearches
          nodes={saved.data ?? []}
          onOpen={(s) => {
            editAt.current = null;
            setEditingSaved(null);
            if (s.sort) skipAutoSortRef.current = true;
            setTokens(s.tokens);
            if (s.sort) setSort(s.sort);
          }}
          onEdit={(s) => {
            editAt.current = null;
            setEditingSaved(s.name);
            if (s.sort) skipAutoSortRef.current = true;
            setTokens(s.tokens);
            if (s.sort) setSort(s.sort);
          }}
          editing={editingSaved}
          onRenamed={(oldName, newName) => setEditingSaved((cur) => (cur === oldName ? newName : cur))}
        />
      </SidePanel>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="page-header">
          <div><h1>Search</h1></div>
          {editingSaved && (
            <div role="status" className="flex items-center gap-2 text-xs text-fg-muted">
              <span>Editing saved search <b className="text-fg">{editingSaved}</b></span>
              <button className="btn primary" style={{ padding: "3px 10px", fontSize: 12 }} title={`Overwrite “${editingSaved}” with the current search`} onClick={updateSaved} disabled={tokens.length === 0 || saveM.isPending}>Update</button>
              <button className="btn" style={{ padding: "3px 10px", fontSize: 12 }} onClick={() => setEditingSaved(null)}>Cancel</button>
            </div>
          )}
        </header>
        <MediaGrid
          tagBadges={{}}
          toolbarSearch={
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {tokens.map((t, i) => {
            const clusterNode = t.kind === "cluster" ? visualById.get(Number(t.tag)) : undefined;
            const clusterLabel =
              t.kind === "cluster"
                ? t.tag === "unclustered" || t.tag === "-1"
                  ? "Unclustered"
                  : visualGroupTitle(clusterNode?.label ?? "", "Visual group")
                : "";
            return (
              <span key={i} className="chip">
                {t.kind !== "similar" && t.kind !== "cluster" && (
                  <button type="button" className="chip-edit" aria-label={`Edit ${t.tag} filter`} title="Click to edit" onClick={() => editChip(i)} />
                )}
                {t.kind === "similar" ? (
                  <>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={thumbUrl(t.tag)} className="h-5 w-5 rounded object-cover" alt="" />
                    <span className="mod">↭</span>
                    Similar
                  </>
                ) : t.kind === "cluster" ? (
                  <>
                    {clusterNode?.previewIds[0] && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={thumbUrl(clusterNode.previewIds[0])} className="h-5 w-5 rounded object-cover" alt="" />
                    )}
                    {t.negate && <span className="mod">-</span>}
                    <span className="mod"><Icon name="clusters" size={12} /></span>
                    {clusterLabel}
                  </>
                ) : (
                  <>
                    {t.kind === "text" ? (
                      <span className="mod">⌕</span>
                    ) : t.kind === "tag" && t.tag.startsWith("suggest:") ? (
                      <span className="mod">✦</span>
                    ) : (
                      (t.negate || t.or || t.exact) && (
                        <span className="mod">{t.negate ? "-" : ""}{t.or ? "~" : ""}{t.exact ? "=" : ""}</span>
                      )
                    )}
                    {t.tag}
                  </>
                )}
                <button className="x" aria-label={`Remove ${t.kind === "cluster" ? clusterLabel : t.tag} filter`} onClick={() => removeChip(i)}><Icon name="close" /></button>
              </span>
            );
          })}
          <div className="min-w-0 basis-48 flex-1">
            <TagInput
              placeholder={tokens.length === 0 ? "Search tags…  (/ to focus, - not, ~ or, = exact, * wildcard, path:<folder|alias> (= exact), suggest: for-tag, w>2000, added:7d, date:2024, tags=0)" : ""}
              onCommit={addChip}
              keywords={KEYWORD_NAMES}
              keywordHints={KEYWORD_HINTS}
              semanticFallback={mlStatus.data?.state === "ready" && !hasVectorChip}
              pathAutocomplete
              suggestAutocomplete
              hotkey
              seed={seed}
            />
          </div>
        </div>
          }
          header={
            <>
              {hasVectorChip && mlStatus.data?.state !== "ready" && (
                <p role="status" className="state-message">Semantic search is unavailable. Tag filters still work.</p>
              )}
              {!hasVectorChip && !suggestTag && (
                <VisualGroupsStrip
                  storageKey="refr:search:visual-strip-open"
                  scope={{ tokens }}
                  enabled={visualStripEnabled}
                  hasCanonical={visualAvailable}
                  canRegroup={canRegroup}
                  regroupDisabledReason={regroupDisabledReason}
                  onSelectFacet={(g) => selectVisualGroupChip(g.id)}
                  adHocResult={adHocResult}
                  activeAdHocId={activeAdHoc?.id ?? null}
                  onAdHocChange={setAdHocResult}
                  onSelectAdHoc={setActiveAdHoc}
                />
              )}
            </>
          }
          source={activeAdHoc ? { kind: "ids", ids: activeAdHoc.fileIds } : { kind: "search", tokens }}
          sort={sort}
          onSortChange={setSort}
          selection={selection}
          onSelectionChange={setSelection}
          onContextMenu={fileMenu.open}
          onFileKey={fileMenu.handleKey}
          emptyState={tokens.length === 0 ? "Type a tag to search." : "No matches."}
          hiddenIds={suggestTag && hideReviewed ? decisions.hiddenIds : undefined}
          toolbarActions={
            suggestTag ? (
              <label className="flex items-center gap-2 text-xs text-fg-muted" title="Later thumbnails shift forward without resizing">
                <input type="checkbox" checked={hideReviewed} onChange={(e) => setHideReviewed(e.target.checked)} />
                Hide reviewed thumbnails
              </label>
            ) : activeAdHoc ? (
              <span className="chip">
                {activeAdHoc.id === UNCLUSTERED_ID ? "Unclustered" : visualGroupTitle(activeAdHoc.label)}
                <button
                  type="button"
                  className="x"
                  aria-label="Show all results"
                  onClick={() => setActiveAdHoc(null)}
                >
                  <Icon name="close" size={12} />
                </button>
              </span>
            ) : undefined
          }
          tileActions={
            suggestTag
              ? (f) => (
                  decisions.hiddenIds.has(f.id) ? (
                    <span className="absolute top-2 left-2 rounded px-2 py-1 text-xs bg-surface-1 text-fg">Reviewed ✓</span>
                  ) : (
                  <>
                    <button
                      className="check review"
                      title="Accept tag"
                      disabled={decisions.isPending(f.id)}
                      onClick={(e) => { e.stopPropagation(); decisions.accept(f.id); }}
                    >
                      <Icon name="check" />
                    </button>
                    <button
                      className="deny review"
                      title="Exclude from suggestions"
                      disabled={decisions.isPending(f.id)}
                      onClick={(e) => { e.stopPropagation(); decisions.deny(f.id); }}
                    >
                      <Icon name="close" />
                    </button>
                  </>
                  )
                )
              : undefined
          }
        />
      </main>

      {fileMenu.element}
      {savePrompt && (
        <PromptDialog
          title="Save search"
          label={`Name for: ${saveLabel()}`}
          onSubmit={(name) => saveM.mutate({ name, tokens, sort })}
          onClose={() => setSavePrompt(false)}
        />
      )}
    </div>
  );
}

function hasSearch(nodes: SavedNode[], name: string): boolean {
  return nodes.some((n) => (n.t === "search" ? n.name === name : hasSearch(n.children, name)));
}

function tokensFromUrl(params: URLSearchParams): Token[] {
  const q = params.get("q");
  if (!q) return [];
  try {
    const parsed: unknown = JSON.parse(q);
    return Array.isArray(parsed) ? parsed.map((t) => tokenSchema.parse(t)) : [];
  } catch {
    // tolerate legacy pretty-string URLs
    return parseQuery(q);
  }
}
