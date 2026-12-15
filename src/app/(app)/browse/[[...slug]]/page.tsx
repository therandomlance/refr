"use client";
import { Icon } from "refr/app/_components/icon";

import { useCallback, useMemo, useState, useEffect, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";
import { api } from "refr/trpc/react";
import { MediaGrid, type GridSource } from "refr/app/_components/media-grid";
import { SidePanel } from "refr/app/_components/side-panel";
import { Tree, childSegments, type TreeNodeData } from "refr/app/_components/tree";
import { useFileContextMenu } from "refr/app/_components/file-menu";
import { ContextMenu } from "refr/app/_components/context-menu";
import { ConfirmDialog, PromptDialog, TagPromptDialog } from "refr/app/_components/dialog";
import { publishViewerList } from "refr/app/_components/viewer-store";
import { useActionFeedback } from "refr/app/_components/action-feedback";
import { VisualGroupCard, VisualGroupsStrip } from "refr/app/_components/visual-groups";
import { usePersistentBoolean, usePersistentString } from "refr/lib/persistent-state";
import { staticSuggestionOptions, useSuggestionActions } from "refr/app/_components/tag-actions";
import { SIZE_SCALE } from "refr/lib/grid-rows";
import { thumbUrl } from "refr/lib/thumbs";
import {
  isAutoVisualGroupLabel,
  UNCLUSTERED_ID,
  visualGroupTitle,
  type AdHocRegroupResult,
  type AdHocVisualGroup,
  type VisualGroupNode,
} from "refr/lib/clusters";
import type { Sort, Token } from "refr/server/services/search";

type BrowseMode = "tags" | "folders" | "visual";
const VISUAL_SORTS: readonly Sort[] = ["similarity", "date", "name", "size", "random"];

export default function BrowsePage() {
  const router = useRouter();
  const pathname = usePathname();
  const notify = useActionFeedback();

  // Client-side browse path synced with `window.history.pushState` / `popstate`
  // so clicking tree rows, cards, or breadcrumbs updates immediately without a
  // `force-dynamic` Next.js RSC round-trip.
  const [browsePath, setBrowsePath] = useState(pathname);
  useEffect(() => {
    if (window.location.pathname === pathname) setBrowsePath(pathname);
  }, [pathname]);
  useEffect(() => {
    const onPop = () => setBrowsePath(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Derive mode + selected from the URL path:
  //   /browse/tags/reference/figure  → tags, "reference/figure"
  //   /browse/folders/mnt/network    → folders, "/mnt/network"
  //   /browse/visual/12              → visual, clusterId 12
  //   /browse/visual/unclustered     → visual, UNCLUSTERED_ID (-1)
  //   /browse                        → tags (default), null
  const slug = useMemo(() => {
    const rest =
      browsePath === "/browse" || browsePath === "/browse/"
        ? ""
        : browsePath.startsWith("/browse/")
          ? browsePath.slice("/browse/".length)
          : "";
    if (!rest) return [];
    return rest
      .split("/")
      .filter(Boolean)
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      });
  }, [browsePath]);
  const mode: BrowseMode =
    slug[0] === "folders" ? "folders" : slug[0] === "visual" ? "visual" : "tags";
  const selectedPath = slug.slice(1).join("/");
  const selected = slug.length > 1 ? (mode === "folders" ? "/" + selectedPath : selectedPath) : null;

  const selectedVisualId: number | null = useMemo(() => {
    if (mode !== "visual" || slug.length <= 1) return null;
    const tail = slug[slug.length - 1];
    if (tail === "unclustered") return UNCLUSTERED_ID;
    if (tail && /^\d+$/.test(tail)) {
      const n = Number.parseInt(tail, 10);
      return n > 0 ? n : null;
    }
    return null;
  }, [mode, slug]);

  // Navigate within /browse without triggering a server RSC round-trip while
  // preserving query params (especially ?v= for the viewer).
  const push = useCallback((path: string) => {
    const qs = window.location.search;
    const nextUrl = qs ? `${path}${qs}` : path;
    if (window.location.pathname !== path) {
      window.history.pushState(null, "", nextUrl);
    }
    setBrowsePath(path);
  }, []);
  const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
  const selectNode = useCallback(
    (key: string | null) => {
      if (!key) push(`/browse/${mode}`);
      else if (mode === "folders") push(`/browse/folders/${encodePath(key.replace(/^\//, ""))}`);
      else if (mode === "visual") push(`/browse/visual/${encodePath(key)}`);
      else push(`/browse/tags/${encodePath(key)}`);
    },
    [mode, push],
  );
  const switchMode = useCallback(
    (m: BrowseMode) => push(`/browse/${m}`),
    [push],
  );

  const [selection, setSelection] = useState<Set<string>>(new Set());
  const fileMenu = useFileContextMenu(selection, setSelection);

  // Visual mode state
  const [visualSort, setVisualSort] = usePersistentString<Sort>("refr:browse:visual-sort", "similarity", VISUAL_SORTS);
  const [untaggedOnly, setUntaggedOnly] = useState(false);
  const [visualTagTarget, setVisualTagTarget] = useState<number | null>(null);
  const [visualBoardTarget, setVisualBoardTarget] = useState<number | null>(null);
  const [visualRenameTarget, setVisualRenameTarget] = useState<number | null>(null);
  const [visualMenu, setVisualMenu] = useState<{ clusterId: number; x: number; y: number } | null>(null);
  const [rootCardLimit, setRootCardLimit] = useState(60);
  const [showAllSubgroups, setShowAllSubgroups] = useState(false);
  const [similarGroupsOpen, setSimilarGroupsOpen] = usePersistentBoolean("refr:browse:similar-groups-open", () => false);

  // In-place ad-hoc regrouping & recursive state for Tags/Folders mode
  const [includeKids, setIncludeKids] = useState(true);
  const [adHocResult, setAdHocResult] = useState<AdHocRegroupResult | null>(null);
  const [activeAdHoc, setActiveAdHoc] = useState<AdHocVisualGroup | null>(null);
  useEffect(() => {
    setAdHocResult(null);
    setActiveAdHoc(null);
  }, [mode, selected, includeKids]);
  useEffect(() => {
    setSelection((prev) => (prev.size === 0 ? prev : new Set()));
    setShowAllSubgroups(false);
  }, [mode, selected, selectedVisualId, untaggedOnly, activeAdHoc]);

  // Tag management dialogs
  const [tagMenu, setTagMenu] = useState<{ key: string; x: number; y: number } | null>(null);
  const [renameOf, setRenameOf] = useState<string | null>(null);
  const [mergeOf, setMergeOf] = useState<string | null>(null);
  const [deleteOf, setDeleteOf] = useState<string | null>(null);

  const utils = api.useUtils();
  const folders = api.browse.folderTree.useQuery(undefined, {
    enabled: mode === "folders",
    staleTime: 60_000,
  });
  const tags = api.browse.tagTree.useQuery(undefined, {
    enabled: mode === "tags",
    staleTime: 60_000,
  });
  const mlStatus = api.ml.ready.useQuery();
  const visualTreeQ = api.clusters.tree.useQuery(undefined, {
    enabled: mode === "visual",
    staleTime: 60_000,
  });
  const hasVisualGroupsQ = api.clusters.hasGroups.useQuery(undefined, {
    enabled: mode !== "visual",
    staleTime: 60_000,
  });
  const clusterStatusQ = api.clusters.status.useQuery(undefined, {
    enabled: mode === "visual",
    refetchInterval: (q) => (q.state.data?.running ? 1200 : false),
  });
  const clusterReadinessQ = api.clusters.readiness.useQuery(undefined, {
    enabled: mode === "visual" || (selected !== null && mlStatus.data?.enabled === true),
    staleTime: 60_000,
  });

  // Refresh visual tree when a rebuild finishes
  const prevBuilding = useRef(false);
  useEffect(() => {
    const st = clusterStatusQ.data;
    if (!st) return;
    if (prevBuilding.current && !st.running) {
      void utils.clusters.tree.invalidate();
      void utils.clusters.summary.invalidate();
      void utils.clusters.facets.invalidate();
      void utils.clusters.readiness.invalidate();
      if (st.stage === "cancelled") notify({ message: "Visual grouping cancelled." });
      else if (st.error) notify({ message: st.error, error: true });
      else notify({ message: "Visual groups updated." });
    }
    prevBuilding.current = st.running;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clusterStatusQ.data?.running, clusterStatusQ.data?.error, clusterStatusQ.data?.stage]);

  const rebuildM = api.clusters.rebuild.useMutation({
    meta: { customFeedback: true },
    onSuccess: () => void utils.clusters.status.invalidate(),
    onError: (err) => notify({ message: err.message, error: true }),
  });
  const cancelBuildM = api.clusters.cancel.useMutation({
    meta: { customFeedback: true },
    onSuccess: () => void utils.clusters.status.invalidate(),
  });

  const invalidateAfterTag = () => {
    void utils.clusters.tree.invalidate();
    void utils.clusters.facets.invalidate();
    void utils.clusters.forFile.invalidate();
    void utils.files.invalidate();
    void utils.search.invalidate();
    void utils.tags.invalidate();
    void utils.browse.tagTree.invalidate();
    void utils.ml.invalidate();
  };

  const tagGroupM = api.clusters.tagGroup.useMutation({
    meta: { customFeedback: true },
    onSuccess: (r, v) => {
      invalidateAfterTag();
      const added = v.add ?? [];
      if (r.count === 0) {
        notify({
          message: v.untaggedOnly
            ? "No untagged images in this group."
            : "All images in this group already carry that tag.",
        });
        return;
      }
      const changes = r.changes;
      notify({
        message: `Added “${added.join(", ")}” to ${r.count.toLocaleString()} ${r.count === 1 ? "image" : "images"}.`,
        undo:
          changes.length > 0
            ? async () => {
                await utils.client.clusters.undoGroupTags.mutate({ changes });
                invalidateAfterTag();
              }
            : undefined,
      });
    },
    onError: (err) => notify({ message: err.message, error: true }),
  });
  const createBoardM = api.clusters.createBoard.useMutation({
    meta: { customFeedback: true },
    onSuccess: (r) => {
      void utils.boards.invalidate();
      notify({ message: `Created board “${r.name}” with ${r.added.toLocaleString()} images.` });
    },
    onError: (err) => notify({ message: err.message, error: true }),
  });
  const addToQueueM = api.clusters.addToQueue.useMutation({
    meta: { customFeedback: true },
    onSuccess: (r, v) => {
      void utils.queue.get.invalidate();
      notify({
        message:
          r.matched === 0
            ? (v.untaggedOnly ? "No untagged images in this group." : "No matching images in this group.")
            : r.added > 0
              ? `Added ${r.added.toLocaleString()} images to queue (${r.total.toLocaleString()} total).`
              : "All images in this group are already in the queue.",
      });
    },
  });

  const renameGroupM = api.clusters.rename.useMutation({
    meta: { customFeedback: true },
    onSuccess: (r) => {
      void utils.clusters.tree.invalidate();
      void utils.clusters.facets.invalidate();
      void utils.clusters.forFile.invalidate();
      void utils.clusters.similar.invalidate();
      notify({
        message: r.custom
          ? r.propagatedCount > 0
            ? `Renamed group to “${r.label}” (auto-labeled ${r.propagatedCount} similar ${r.propagatedCount === 1 ? "group" : "groups"}).`
            : `Renamed group to “${r.label}”.`
          : r.label
            ? `Restored automatic name “${r.label}”.`
            : "Cleared custom group name.",
      });
    },
    onError: (err) => notify({ message: err.message, error: true }),
  });

  const invalidateAfterTagStructure = () => {
    void utils.browse.tagTree.invalidate();
    void utils.tags.invalidate();
    void utils.files.invalidate();
    void utils.search.invalidate();
  };
  const renameM = api.tags.rename.useMutation({ onSuccess: invalidateAfterTagStructure });
  const mergeM = api.tags.merge.useMutation({ onSuccess: invalidateAfterTagStructure });
  const deleteM = api.tags.delete.useMutation({ onSuccess: invalidateAfterTagStructure });
  const decisions = useSuggestionActions(mode === "tags" ? selected : null);

  const tagNames = useMemo(() => (tags.data ?? []).filter((t) => t.count > 0).map((t) => t.name), [tags.data]);
  const tagCounts = useMemo(() => new Map((tags.data ?? []).map((t) => [t.name, t.count])), [tags.data]);

  // Visual group lookups & path keys (e.g. "1/5/12") so Tree auto-expands ancestors cleanly.
  const visualSummary = mode === "visual" ? visualTreeQ.data?.summary : undefined;
  const visualNodes = useMemo(() => visualTreeQ.data?.nodes ?? [], [visualTreeQ.data?.nodes]);
  const visualById = useMemo(() => new Map(visualNodes.map((n) => [n.id, n])), [visualNodes]);
  const visualKeyFor = useCallback(
    (id: number): string => {
      if (id === UNCLUSTERED_ID) return "unclustered";
      const parts: string[] = [];
      let cur: number | null = id;
      const seen = new Set<number>();
      while (cur !== null && !seen.has(cur)) {
        seen.add(cur);
        parts.unshift(String(cur));
        cur = visualById.get(cur)?.parentId ?? null;
      }
      return parts.join("/");
    },
    [visualById],
  );
  const selectedVisualNode: VisualGroupNode | null =
    selectedVisualId !== null && selectedVisualId > 0 ? (visualById.get(selectedVisualId) ?? null) : null;
  const selectedVisualTreeKey = selectedVisualId !== null ? visualKeyFor(selectedVisualId) : null;

  const visualRoots: VisualGroupNode[] = useMemo(
    () => visualNodes.filter((n) => n.parentId === null),
    [visualNodes],
  );
  const visualChildNodes: VisualGroupNode[] = useMemo(() => {
    if (!selectedVisualNode) return [];
    return selectedVisualNode.childIds
      .map((cid) => visualById.get(cid))
      .filter((n): n is VisualGroupNode => n !== undefined);
  }, [selectedVisualNode, visualById]);

  const labelHintFor = useCallback(
    (n: VisualGroupNode): string => {
      if (n.labelSource === "manual") return "Manually named";
      if (n.labelSource === "propagated") {
        const src = n.propagatedFrom ? visualById.get(n.propagatedFrom.id) : undefined;
        const pct = n.propagatedFrom ? Math.round(n.propagatedFrom.score * 100) : null;
        const srcName = src ? visualGroupTitle(src.label, "another group", src.labelSource) : "a similar group";
        return `Auto-labeled from “${srcName}”${pct !== null ? ` (${pct}% match)` : ""}`;
      }
      if (n.labelSource === "auto") return "Auto-labeled from tags";
      return "Untitled group";
    },
    [visualById],
  );

  const visualTreeRoots: TreeNodeData[] = useMemo(() => {
    const out: TreeNodeData[] = visualRoots.map((n) => ({
      name: visualGroupTitle(n.label, "Untitled group", n.labelSource),
      key: String(n.id),
      count: n.size,
      thumbId: n.previewIds[0],
      autoLabel: isAutoVisualGroupLabel(n.labelSource),
      tooltip: `${isAutoVisualGroupLabel(n.labelSource) ? "*" : ""}${visualGroupTitle(n.label, "Untitled group", n.labelSource)} — ${labelHintFor(n)}`,
      hasChildren: n.childIds.length > 0,
    }));
    if (visualSummary && visualSummary.unclusteredCount > 0) {
      out.push({
        name: "Unclustered",
        key: "unclustered",
        count: visualSummary.unclusteredCount,
        thumbId: visualSummary.unclusteredPreviewIds[0],
        hasChildren: false,
      });
    }
    return out;
  }, [visualRoots, visualSummary, labelHintFor]);

  const visualChildren = useCallback(
    async (key: string): Promise<TreeNodeData[]> => {
      const tail = key.split("/").pop();
      if (!tail || !/^\d+$/.test(tail)) return [];
      const parent = visualById.get(Number.parseInt(tail, 10));
      if (!parent) return [];
      return parent.childIds
        .map((cid) => visualById.get(cid))
        .filter((n): n is VisualGroupNode => n !== undefined)
        .map((n) => ({
          name: visualGroupTitle(n.label, "Untitled group", n.labelSource),
          key: `${key}/${n.id}`,
          count: n.size,
          thumbId: n.previewIds[0],
          autoLabel: isAutoVisualGroupLabel(n.labelSource),
          tooltip: `${isAutoVisualGroupLabel(n.labelSource) ? "*" : ""}${visualGroupTitle(n.label, "Untitled group", n.labelSource)} — ${labelHintFor(n)}`,
          hasChildren: n.childIds.length > 0,
        }));
    },
    [visualById, labelHintFor],
  );

  const tagChildren = useCallback(
    async (key: string | null): Promise<TreeNodeData[]> => {
      return childSegments(tagNames, key).map((n) => ({ ...n, count: tagCounts.get(n.key) }));
    },
    [tagNames, tagCounts],
  );

  const folderChildren = useCallback(
    async (key: string): Promise<TreeNodeData[]> => {
      const client = await utils.browse.children.fetch({ path: key }, { staleTime: 60_000 });
      return client.map((c) => ({ name: c.name, key: c.path, hasChildren: c.hasChildren, count: c.count }));
    },
    [utils],
  );

  // cards of the selected node's children shown atop the grid (folders / tags)
  const [childCards, setChildCards] = useState<TreeNodeData[]>([]);
  const rootCards: TreeNodeData[] = useMemo(() => {
    if (mode === "folders") {
      return (folders.data ?? []).map((f) => ({ name: f.name, key: f.path, hasChildren: f.hasChildren, count: f.count }));
    }
    if (mode === "tags") {
      return childSegments(tagNames, null).map((n) => ({ ...n, count: tagCounts.get(n.key) }));
    }
    return [];
  }, [mode, folders.data, tagNames, tagCounts]);

  useEffect(() => {
    if (selected === null || mode === "visual") {
      setChildCards([]);
      return;
    }
    let cancelled = false;
    setChildCards([]);
    void (mode === "folders" ? folderChildren(selected) : tagChildren(selected)).then((cards) => {
      if (!cancelled) setChildCards(cards);
    });
    return () => {
      cancelled = true;
    };
  }, [selected, mode, folderChildren, tagChildren]);

  // suggested strips for tag mode.
  const suggestions = api.ml.suggestImagesForTag.useQuery(
    { tag: selected ?? "" },
    { ...staticSuggestionOptions, enabled: mode === "tags" && selected !== null && mlStatus.data?.state === "ready" },
  );
  const parentTag = selected ? (selected.includes("/") ? selected.slice(0, selected.lastIndexOf("/")) : null) : null;
  const withinParent = api.ml.suggestImagesWithinParent.useQuery(
    { tag: selected ?? "" },
    { ...staticSuggestionOptions, enabled: mode === "tags" && selected !== null && parentTag !== null && mlStatus.data?.state === "ready" },
  );
  const outsideRoot = api.ml.suggestImagesOutsideRoot.useQuery(
    { tag: selected ?? "" },
    { ...staticSuggestionOptions, enabled: mode === "tags" && selected !== null && parentTag !== null && mlStatus.data?.state === "ready" },
  );
  const [suggestionsOpen, setSuggestionsOpen] = usePersistentBoolean("refr:browse:suggestions-open", () => true);
  const [stripOpen, setStripOpen] = usePersistentBoolean("refr:browse:strip-suggested", () => true);
  const [parentStripOpen, setParentStripOpen] = usePersistentBoolean("refr:browse:strip-parent", () => true);
  const [outsideStripOpen, setOutsideStripOpen] = usePersistentBoolean("refr:browse:strip-outside", () => true);
  const openWith = useCallback((items: { fileId: string }[], id: string) => {
    publishViewerList({ items: items.map((s) => ({ id: s.fileId, mediaType: "image", width: null, height: null, duration: null, mtime: 0 })), loadMore: null, hasMore: false });
    const p = new URLSearchParams(window.location.search);
    p.set("v", id);
    window.history.pushState(null, "", `${window.location.pathname}?${p.toString()}`);
  }, []);

  const suggestedItems = (suggestions.data ?? []).filter((s) => !decisions.hiddenIds.has(s.fileId));
  const parentItems = (withinParent.data ?? []).filter((s) => !decisions.hiddenIds.has(s.fileId));
  const outsideItems = (outsideRoot.data ?? []).filter((s) => !decisions.hiddenIds.has(s.fileId));
  const anySuggestionData =
    (suggestions.data?.length ?? 0) > 0 || (withinParent.data?.length ?? 0) > 0 || (outsideRoot.data?.length ?? 0) > 0;
  const totalSuggestions = suggestedItems.length + parentItems.length + outsideItems.length;

  // Breadcrumbs for all 3 modes
  const visualCrumbs = useMemo(() => {
    if (mode !== "visual" || selectedVisualId === null) return [];
    if (selectedVisualId === UNCLUSTERED_ID) {
      return [{ label: "Unclustered", autoLabel: false, hint: "", key: "unclustered" }];
    }
    const chain: VisualGroupNode[] = [];
    let cur: number | null = selectedVisualId;
    const seen = new Set<number>();
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const node = visualById.get(cur);
      if (!node) break;
      chain.unshift(node);
      cur = node.parentId;
    }
    return chain.map((n) => ({
      label: visualGroupTitle(n.label, "Untitled group", n.labelSource),
      autoLabel: isAutoVisualGroupLabel(n.labelSource),
      hint: labelHintFor(n),
      key: visualKeyFor(n.id),
    }));
  }, [mode, selectedVisualId, visualById, visualKeyFor, labelHintFor]);

  const crumbs = selected && mode !== "visual" ? selected.split("/").filter(Boolean) : [];
  const crumbPath = (i: number) => {
    const joined = crumbs.slice(0, i + 1).join("/");
    return mode === "folders" && selected!.startsWith("/") ? "/" + joined : joined;
  };

  const showVisualTab =
    mode === "visual" || mlStatus.data?.enabled === true || (visualSummary?.built ?? false) || (hasVisualGroupsQ.data ?? false);
  const visualJob = clusterStatusQ.data;
  const visualReadiness = clusterReadinessQ.data;
  const visualAvailable =
    mode === "visual"
      ? (visualSummary?.built ?? false) && (visualSummary?.groupCount ?? 0) > 0
      : (hasVisualGroupsQ.data ?? false);
  const visualStripEnabled = visualAvailable || mlStatus.data?.state === "ready";
  const canRegroup =
    mlStatus.data?.enabled === true &&
    (visualReadiness ? visualReadiness.pythonExists && visualReadiness.evocInstalled : mlStatus.data?.state === "ready");
  const regroupDisabledReason = !mlStatus.data?.enabled
    ? "Enable Semantic Search in Settings to regroup images."
    : visualReadiness && !visualReadiness.evocInstalled
      ? "EVoC clustering package is not installed yet."
      : undefined;
  const visualIsStale =
    (visualSummary?.staleCount ?? 0) > 0 ||
    (visualSummary?.staleModel ?? false) ||
    (visualSummary?.staleStrictness ?? false);
  const missingVisualGroup =
    mode === "visual" &&
    selectedVisualId !== null &&
    selectedVisualId > 0 &&
    !visualTreeQ.isLoading &&
    selectedVisualNode === null;
  const similarGroupsQ = api.clusters.similar.useQuery(
    { clusterId: selectedVisualId ?? 1, limit: 8 },
    {
      // Load lazily when expanded so switching visual groups never stalls on centroid computation.
      enabled: mode === "visual" && similarGroupsOpen && selectedVisualId !== null && selectedVisualId > 0 && !missingVisualGroup,
      staleTime: 60_000,
    },
  );
  const similarGroupsList = similarGroupsQ.data ?? [];

  const onTagContext = useCallback((key: string, x: number, y: number) => {
    setTagMenu({ key, x, y });
  }, []);
  const onVisualContext = useCallback((key: string, x: number, y: number) => {
    const tail = key.split("/").pop();
    const cid = tail === "unclustered" ? UNCLUSTERED_ID : Number.parseInt(tail ?? "", 10);
    if (Number.isInteger(cid)) setVisualMenu({ clusterId: cid, x, y });
  }, []);

  // Active MediaGrid source (handles Tags, Folders, Visual, and active in-place ad-hoc regroup)
  const gridSource: GridSource = useMemo(() => {
    if (activeAdHoc) return { kind: "ids", ids: activeAdHoc.fileIds };
    if (mode === "visual" && selectedVisualId !== null) {
      return { kind: "files", clusterId: selectedVisualId, untaggedOnly };
    }
    if (mode === "folders") return { kind: "files", pathPrefix: selected ?? undefined };
    return { kind: "files", tag: selected ?? undefined };
  }, [activeAdHoc, mode, selectedVisualId, untaggedOnly, selected]);

  const openFacetInSearch = (clusterId: number) => {
    const tokens: Token[] = [];
    if (mode === "folders" && selected) {
      tokens.push({ kind: "tag", tag: `path:${selected}`, negate: false, exact: !includeKids, or: false, wildcard: false });
    } else if (mode === "tags" && selected) {
      tokens.push({ kind: "tag", tag: selected, negate: false, exact: !includeKids, or: false, wildcard: false });
    }
    tokens.push({ kind: "cluster", tag: String(clusterId), negate: false, exact: false, or: false, wildcard: false });
    router.push(`/search?q=${encodeURIComponent(JSON.stringify(tokens))}`);
  };

  const visualTitleFor = (cid: number) => {
    if (cid === UNCLUSTERED_ID) return "Unclustered";
    const node = visualById.get(cid);
    return node ? visualGroupTitle(node.label, "Untitled group", node.labelSource) : "Visual group";
  };

  const visualPreviewFor = (cid: number): string[] | undefined => {
    if (cid === UNCLUSTERED_ID) return visualSummary?.unclusteredPreviewIds.slice(0, 6);
    return visualById.get(cid)?.previewIds.slice(0, 6);
  };

  return (
    <div className="flex min-h-0 flex-1">
      <SidePanel head={<h2 className="text-[13px] font-semibold">Browse</h2>}>
        <div className="px-3 pb-2">
          <div className="seg seg-fill">
            <button className={mode === "tags" ? "on" : ""} onClick={() => switchMode("tags")}>Tags</button>
            <button className={mode === "folders" ? "on" : ""} onClick={() => switchMode("folders")}>Folders</button>
            {showVisualTab && (
              <button className={mode === "visual" ? "on" : ""} onClick={() => switchMode("visual")}>Visual</button>
            )}
          </div>
        </div>
        {mode === "visual" && visualJob?.running && (
          <div className="mx-3 mb-2 rounded-md border border-accent/40 bg-accent-soft p-2.5 text-xs">
            <div className="flex items-center justify-between gap-2 font-medium text-fg">
              <span>Building groups</span>
              <span className="tabular-nums text-fg-muted">{visualJob.percent}%</span>
            </div>
            <div
              className="cluster-progress-bar my-1.5"
              role="progressbar"
              aria-label="Visual group build progress"
              aria-valuenow={visualJob.percent}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div className="cluster-progress-fill" style={{ width: `${Math.max(4, visualJob.percent)}%` }} />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-[11px] text-fg-muted">{visualJob.message ?? "Working…"}</span>
              <button
                type="button"
                className="text-[11px] text-fg-muted hover:text-fg"
                disabled={cancelBuildM.isPending}
                onClick={() => cancelBuildM.mutate()}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        <div className="flex-1 px-2 pb-4">
          {mode === "folders" && (
            <Tree
              roots={rootCards}
              loadChildren={folderChildren}
              selected={selected}
              onSelect={selectNode}
            />
          )}
          {mode === "tags" && (
            <Tree
              roots={rootCards}
              loadChildren={tagChildren}
              selected={selected}
              onSelect={selectNode}
              onContext={onTagContext}
            />
          )}
          {mode === "visual" && (
            visualTreeRoots.length > 0 ? (
              <Tree
                roots={visualTreeRoots}
                loadChildren={visualChildren}
                selected={selectedVisualTreeKey}
                onSelect={selectNode}
                onContext={onVisualContext}
              />
            ) : (
              <p className="px-2 py-2 text-xs text-fg-subtle">
                {visualTreeQ.isLoading ? "Loading…" : "No visual groups yet."}
              </p>
            )
          )}
        </div>

        {mode === "visual" && visualSummary?.built && !visualJob?.running && (
          <div className="sticky bottom-0 flex items-center justify-between gap-2 border-t border-line bg-surface-1 px-3 py-2 text-[11px] text-fg-muted">
            <span className="truncate tabular-nums">
              {visualSummary.staleModel
                ? "Model changed"
                : visualSummary.staleStrictness
                  ? "Strictness changed"
                  : visualSummary.staleCount > 0
                    ? `${visualSummary.staleCount.toLocaleString()} changed image${visualSummary.staleCount === 1 ? "" : "s"}`
                    : `${visualSummary.groupCount.toLocaleString()} groups · ${visualSummary.strictness}`}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {mlStatus.data?.enabled && (
                <button
                  type="button"
                  className={`font-medium hover:underline ${visualIsStale ? "text-accent" : "text-fg-muted hover:text-fg"}`}
                  disabled={rebuildM.isPending}
                  onClick={() => rebuildM.mutate()}
                >
                  {visualIsStale ? "Refresh" : "Rebuild"}
                </button>
              )}
              <button
                type="button"
                className="text-fg-subtle hover:text-fg"
                title="Visual grouping settings"
                aria-label="Visual grouping settings"
                onClick={() => router.push("/settings#services")}
              >
                <Icon name="settings" size={13} />
              </button>
            </div>
          </div>
        )}
      </SidePanel>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="page-header">
          <div>
            <h1>Browse</h1>
            <nav className="page-breadcrumbs" aria-label="Breadcrumb">
              <button
                className={`crumb ${selected !== null || selectedVisualId !== null ? "" : "current"}`}
                onClick={() => selectNode(null)}
              >
                {mode === "folders" ? "Libraries" : mode === "visual" ? "Visual" : "Tags"}
              </button>
              {mode === "visual"
                ? visualCrumbs.map((c, i) => (
                    <span key={c.key} className="flex items-center gap-1">
                      <span className="text-fg-subtle"><Icon name="right" size={12} /></span>
                      <button
                        className={`crumb ${i === visualCrumbs.length - 1 ? "current" : ""}`}
                        title={c.hint || undefined}
                        onClick={() => selectNode(c.key)}
                      >
                        {c.autoLabel && <span className="mr-0.5 text-fg-subtle" aria-hidden="true">*</span>}
                        {c.label}
                      </button>
                    </span>
                  ))
                : crumbs.map((c, i) => (
                    <span key={i} className="flex items-center gap-1">
                      <span className="text-fg-subtle"><Icon name="right" size={12} /></span>
                      <button
                        className={`crumb ${i === crumbs.length - 1 ? "current" : ""}`}
                        onClick={() => selectNode(crumbPath(i))}
                      >
                        {c}
                      </button>
                    </span>
                  ))}
            </nav>
          </div>

          {mode === "visual" && selectedVisualId !== null && !missingVisualGroup && (
            <div className="flex flex-wrap items-center gap-1.5">
              {selectedVisualNode?.label &&
                isAutoVisualGroupLabel(selectedVisualNode.labelSource) && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={renameGroupM.isPending}
                    onClick={() =>
                      renameGroupM.mutate({
                        clusterId: selectedVisualNode.id,
                        name: visualGroupTitle(
                          selectedVisualNode.label,
                          "",
                          selectedVisualNode.labelSource,
                        ),
                      })
                    }
                    title={`Apply “${visualGroupTitle(selectedVisualNode.label, "", selectedVisualNode.labelSource)}” manually (locks the name and propagates to similar groups)`}
                  >
                    <Icon name="check" size={14} /> Confirm name
                  </button>
                )}
              {selectedVisualId > 0 && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={renameGroupM.isPending}
                  onClick={() => setVisualRenameTarget(selectedVisualId)}
                  title="Rename this visual group"
                >
                  <Icon name="pencil" size={14} /> Rename
                </button>
              )}
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  const tag = selectedVisualId === UNCLUSTERED_ID ? "unclustered" : String(selectedVisualId);
                  const tokens: Token[] = [
                    { kind: "cluster", tag, negate: false, exact: false, or: false, wildcard: false },
                  ];
                  router.push(`/search?q=${encodeURIComponent(JSON.stringify(tokens))}`);
                }}
                title="Open this visual group in Search"
              >
                <Icon name="search" size={14} /> Search
              </button>
            </div>
          )}
        </header>

        {missingVisualGroup ? (
          <div className="scroll-thin flex flex-1 overflow-y-auto px-5 py-4">
            <div className="empty-state m-auto max-w-sm">
              <p className="font-medium text-fg">Visual group not found</p>
              <p className="mt-1 text-xs text-fg-muted">
                This group may have been removed or merged when visual groups were rebuilt.
              </p>
              <button type="button" className="btn mt-3" onClick={() => selectNode(null)}>
                Back to visual groups
              </button>
            </div>
          </div>
        ) : mode === "visual" && selectedVisualId === null ? (
          <div className="scroll-thin flex-1 overflow-y-auto px-5 py-4">
            {visualJob?.error && !visualJob.running && (
              <p role="alert" className="mb-3 rounded-md border border-danger/40 bg-surface-1 px-3 py-2 text-xs text-danger">
                Last build failed: {visualJob.error}
              </p>
            )}
            {visualJob?.running ? (
              <div className="empty-state m-auto max-w-sm">
                <p className="font-medium text-fg">Building visual groups ({visualJob.percent}%)</p>
                <div
                  className="cluster-progress-bar my-3 w-full"
                  role="progressbar"
                  aria-label="Visual group build progress"
                  aria-valuenow={visualJob.percent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div className="cluster-progress-fill" style={{ width: `${Math.max(4, visualJob.percent)}%` }} />
                </div>
                <p className="text-xs text-fg-muted">{visualJob.message ?? "Working…"}</p>
              </div>
            ) : visualRoots.length > 0 ? (
              <>
                <div className="vgroup-grid">
                  {visualRoots.slice(0, rootCardLimit).map((g) => (
                    <VisualGroupCard
                      key={g.id}
                      label={g.label}
                      labelSource={g.labelSource}
                      labelHint={labelHintFor(g)}
                      count={g.size}
                      previewIds={g.previewIds}
                      subgroups={g.childIds.length}
                      onOpen={() => selectNode(String(g.id))}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setVisualMenu({ clusterId: g.id, x: e.clientX, y: e.clientY });
                      }}
                    />
                  ))}
                  {visualRoots.length <= rootCardLimit && visualSummary && visualSummary.unclusteredCount > 0 && (
                    <VisualGroupCard
                      label="Unclustered"
                      count={visualSummary.unclusteredCount}
                      previewIds={visualSummary.unclusteredPreviewIds}
                      unclustered
                      onOpen={() => selectNode("unclustered")}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setVisualMenu({ clusterId: UNCLUSTERED_ID, x: e.clientX, y: e.clientY });
                      }}
                    />
                  )}
                </div>
                {visualRoots.length > rootCardLimit && (
                  <div className="mt-4 flex justify-center">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setRootCardLimit((n) => n + 60)}
                    >
                      Show more ({(visualRoots.length - rootCardLimit).toLocaleString()} remaining)
                    </button>
                  </div>
                )}
              </>
            ) : (
              <div className="empty-state m-auto max-w-sm">
                {visualTreeQ.isLoading ? (
                  <p>Loading…</p>
                ) : !mlStatus.data?.enabled ? (
                  <p>Enable Semantic Search (CLIP) in Settings to group your library visually.</p>
                ) : mlStatus.data?.state === "bootstrapping" || mlStatus.data?.state === "starting" ? (
                  <p>ML environment is still setting up — visual groups will be available once it finishes.</p>
                ) : visualReadiness && !visualReadiness.evocInstalled ? (
                  <p>
                    Missing Python clustering dependency (<code>evoc</code>). Restart the ML service or run{" "}
                    <code>ml/.venv/bin/python -m pip install -r ml/requirements.txt</code>.
                  </p>
                ) : (visualSummary?.currentModelEmbedded ?? 0) < 4 ? (
                  <p>Waiting for CLIP embeddings (at least 4 embedded images required).</p>
                ) : (
                  <>
                    <p>
                      Group your {(visualSummary?.currentModelEmbedded ?? 0).toLocaleString()} embedded images visually to browse and batch-tag by theme.
                    </p>
                    <button
                      type="button"
                      className="btn primary mt-3"
                      disabled={rebuildM.isPending}
                      onClick={() => rebuildM.mutate()}
                    >
                      Build visual groups
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        ) : mode !== "visual" && selected === null ? (
          <div className="scroll-thin flex-1 overflow-y-auto px-5 py-4">
            <div className="folder-card-grid">
              {rootCards.map((c) => (
                <Card key={c.key} node={c} onOpen={() => selectNode(c.key)} />
              ))}
            </div>
            {rootCards.length === 0 && (
              <p className="text-sm text-fg-subtle">
                {mode === "folders"
                  ? "No libraries configured. Add library paths in Settings."
                  : "No tags yet. Tag some files first."}
              </p>
            )}
          </div>
        ) : (
          <MediaGrid
            source={gridSource}
            sort={mode === "visual" && !activeAdHoc ? visualSort : undefined}
            onSortChange={mode === "visual" && !activeAdHoc ? setVisualSort : undefined}
            recursive={mode !== "visual" ? includeKids : undefined}
            onRecursiveChange={mode !== "visual" ? setIncludeKids : undefined}
            tagBadges={{ context: mode === "tags" ? selected : null }}
            selection={selection}
            onSelectionChange={setSelection}
            onContextMenu={fileMenu.open}
            onFileKey={fileMenu.handleKey}
            toolbarActions={
              mode === "visual" ? (
                <label className="flex items-center gap-1 text-xs text-fg-muted" title="Show only untagged images in this group">
                  <input
                    type="checkbox"
                    checked={untaggedOnly}
                    onChange={(e) => setUntaggedOnly(e.target.checked)}
                  />
                  Untagged only
                </label>
              ) : activeAdHoc ? (
                <span className="chip">
                  {activeAdHoc.id === UNCLUSTERED_ID ? "Unclustered" : visualGroupTitle(activeAdHoc.label)}
                  <button
                    type="button"
                    className="x"
                    aria-label="Show all images"
                    onClick={() => setActiveAdHoc(null)}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </span>
              ) : undefined
            }
            header={
              <>
                {mode === "visual" && selectedVisualId !== null && selectedVisualId > 0 && (visualSummary?.groupCount ?? 0) > 1 && (
                  <div className="mb-2 mt-1 rounded card">
                    <div className="flex items-center gap-2 px-3 py-2 text-xs font-semibold">
                      <button
                        type="button"
                        className="hover:underline"
                        aria-expanded={similarGroupsOpen}
                        onClick={() => setSimilarGroupsOpen(!similarGroupsOpen)}
                      >
                        <Icon name={similarGroupsOpen ? "down" : "right"} /> Similar groups
                      </button>
                      {similarGroupsOpen && (
                        <span className="font-normal tabular-nums text-fg-subtle">
                          {similarGroupsQ.isLoading ? "…" : similarGroupsList.length}
                        </span>
                      )}
                    </div>
                    {similarGroupsOpen && (
                      similarGroupsQ.isLoading ? (
                        <p className="px-3 pb-3 text-xs text-fg-subtle">Loading similar groups…</p>
                      ) : similarGroupsList.length > 0 ? (
                        <div className="scroll-thin flex gap-2.5 overflow-x-auto px-3 pb-3">
                          {similarGroupsList.map((g) => {
                            const thumbs = g.previewIds.slice(0, 4);
                            const collageClass =
                              thumbs.length <= 1 ? "c1" : thumbs.length === 2 ? "c2" : thumbs.length === 3 ? "c3" : "c4";
                            const title = visualGroupTitle(g.label, "Untitled group", g.labelSource);
                            const isAuto = isAutoVisualGroupLabel(g.labelSource);
                            const pct = Math.round(g.score * 100);
                            return (
                              <button
                                key={g.id}
                                type="button"
                                className="vgroup-strip-card"
                                title={`${isAuto ? "*" : ""}${title} — ${pct}% visual match (${g.size.toLocaleString()} images)`}
                                onClick={() => selectNode(visualKeyFor(g.id))}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  setVisualMenu({ clusterId: g.id, x: e.clientX, y: e.clientY });
                                }}
                              >
                                <div className={`vgroup-strip-collage ${collageClass}`}>
                                  {thumbs.map((id) => (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img key={id} src={thumbUrl(id)} alt="" loading="lazy" decoding="async" />
                                  ))}
                                  <span className="vgroup-count-badge">{pct}%</span>
                                </div>
                                <span className={`vgroup-strip-label ${isAuto ? "text-fg-muted" : ""}`}>
                                  {isAuto && <span className="mr-0.5 text-fg-subtle" aria-hidden="true">*</span>}
                                  {title}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="px-3 pb-3 text-xs text-fg-subtle">No similar groups found.</p>
                      )
                    )}
                  </div>
                )}
                {mode === "visual" && visualChildNodes.length > 0 && (
                  <div className="pb-2 pt-1">
                    <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">
                      <span>Subgroups ({visualChildNodes.length})</span>
                      {visualChildNodes.length > 12 && (
                        <button
                          type="button"
                          className="font-medium normal-case tracking-normal text-accent hover:underline"
                          onClick={() => setShowAllSubgroups((v) => !v)}
                        >
                          {showAllSubgroups ? "Show fewer" : `Show all ${visualChildNodes.length}`}
                        </button>
                      )}
                    </div>
                    <div className="vgroup-grid pb-3">
                      {(showAllSubgroups ? visualChildNodes : visualChildNodes.slice(0, 12)).map((child) => (
                        <VisualGroupCard
                          key={child.id}
                          label={child.label}
                          labelSource={child.labelSource}
                          labelHint={labelHintFor(child)}
                          count={child.size}
                          previewIds={child.previewIds}
                          subgroups={child.childIds.length}
                          onOpen={() => selectNode(visualKeyFor(child.id))}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setVisualMenu({ clusterId: child.id, x: e.clientX, y: e.clientY });
                          }}
                        />
                      ))}
                    </div>
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">
                      {untaggedOnly ? "Untagged images in this group" : "All images in this group"}
                    </div>
                  </div>
                )}
                {mode !== "visual" && selected !== null && (
                  <VisualGroupsStrip
                    storageKey="refr:browse:visual-strip-open"
                    scope={
                      mode === "folders"
                        ? { pathPrefix: selected, recursive: includeKids }
                        : { tag: selected, recursive: includeKids }
                    }
                    enabled={visualStripEnabled}
                    hasCanonical={visualAvailable}
                    canRegroup={canRegroup}
                    regroupDisabledReason={regroupDisabledReason}
                    onSelectFacet={(g) => openFacetInSearch(g.id)}
                    adHocResult={adHocResult}
                    activeAdHocId={activeAdHoc?.id ?? null}
                    onAdHocChange={setAdHocResult}
                    onSelectAdHoc={setActiveAdHoc}
                  />
                )}
                {mode === "tags" && anySuggestionData && (
                  <div className="mb-2 mt-1 rounded card">
                    <div className="flex w-full items-center gap-2 px-3 py-2 text-xs font-semibold">
                      <button className="hover:underline" aria-expanded={suggestionsOpen} onClick={() => setSuggestionsOpen(!suggestionsOpen)}>
                        <Icon name={suggestionsOpen ? "down" : "right"} /> Image suggestions
                      </button>
                      <span className="font-normal text-fg-subtle">{totalSuggestions}</span>
                    </div>
                    {suggestionsOpen && (
                      <div className="px-1 pb-1">
                        <SuggestionStrip
                          title="Suggested for this tag"
                          items={suggestedItems}
                          hasData={(suggestions.data?.length ?? 0) > 0}
                          refreshKey={suggestions.dataUpdatedAt}
                          open={stripOpen}
                          setOpen={setStripOpen}
                          onRefresh={() => void suggestions.refetch()}
                          onOpen={(id) => openWith(suggestedItems, id)}
                          onAccept={decisions.accept}
                          onDeny={decisions.deny}
                          isPending={decisions.isPending}
                        />
                        {parentTag !== null && (
                          <SuggestionStrip
                            title="Suggested within parent tag"
                            items={parentItems}
                            hasData={(withinParent.data?.length ?? 0) > 0}
                            refreshKey={withinParent.dataUpdatedAt}
                            open={parentStripOpen}
                            setOpen={setParentStripOpen}
                            onRefresh={() => void withinParent.refetch()}
                            onOpen={(id) => openWith(parentItems, id)}
                            onAccept={decisions.accept}
                            onDeny={decisions.deny}
                            isPending={decisions.isPending}
                          />
                        )}
                        {parentTag !== null && (
                          <SuggestionStrip
                            title="Suggested outside root tag"
                            items={outsideItems}
                            hasData={(outsideRoot.data?.length ?? 0) > 0}
                            refreshKey={outsideRoot.dataUpdatedAt}
                            open={outsideStripOpen}
                            setOpen={setOutsideStripOpen}
                            onRefresh={() => void outsideRoot.refetch()}
                            onOpen={(id) => openWith(outsideItems, id)}
                            onAccept={decisions.accept}
                            onDeny={decisions.deny}
                            isPending={decisions.isPending}
                          />
                        )}
                      </div>
                    )}
                  </div>
                )}
                {mode !== "visual" && childCards.length > 0 && (
                  <div className="folder-card-grid pb-3 pt-1">
                    {childCards.map((c) => (
                      <Card key={c.key} node={c} onOpen={() => selectNode(c.key)} />
                    ))}
                  </div>
                )}
              </>
            }
          />
        )}
      </main>

      {fileMenu.element}
      {tagMenu && (
        <ContextMenu
          x={tagMenu.x}
          y={tagMenu.y}
          onClose={() => setTagMenu(null)}
          items={[
            { label: "Rename…", onClick: () => setRenameOf(tagMenu.key) },
            { label: "Merge into…", onClick: () => setMergeOf(tagMenu.key) },
            { label: "Delete…", onClick: () => setDeleteOf(tagMenu.key), danger: true },
          ]}
        />
      )}
      {visualMenu && (() => {
        const scopedUntagged = visualMenu.clusterId === selectedVisualId && untaggedOnly;
        const menuNode = visualMenu.clusterId > 0 ? visualById.get(visualMenu.clusterId) : undefined;
        const canConfirmName =
          menuNode !== undefined &&
          menuNode.label.trim().length > 0 &&
          isAutoVisualGroupLabel(menuNode.labelSource);
        return (
          <ContextMenu
            x={visualMenu.x}
            y={visualMenu.y}
            onClose={() => setVisualMenu(null)}
            items={[
              ...(visualMenu.clusterId > 0
                ? [{ label: "Rename…", onClick: () => setVisualRenameTarget(visualMenu.clusterId) }]
                : []),
              ...(canConfirmName
                ? [
                    {
                      label: "Confirm name",
                      onClick: () =>
                        renameGroupM.mutate({
                          clusterId: menuNode.id,
                          name: visualGroupTitle(menuNode.label, "", menuNode.labelSource),
                        }),
                    },
                  ]
                : []),
              { label: scopedUntagged ? "Tag untagged…" : "Tag all…", onClick: () => setVisualTagTarget(visualMenu.clusterId) },
              { label: scopedUntagged ? "Create board (untagged)…" : "Create board…", onClick: () => setVisualBoardTarget(visualMenu.clusterId) },
              {
                label: scopedUntagged ? "Add untagged to queue" : "Add to queue",
                onClick: () =>
                  addToQueueM.mutate({
                    clusterId: visualMenu.clusterId,
                    untaggedOnly: scopedUntagged,
                  }),
              },
            ]}
          />
        );
      })()}
      {visualRenameTarget !== null && (
        <PromptDialog
          title="Rename visual group"
          label="Name (leave blank to restore auto-label)"
          initial={visualById.get(visualRenameTarget)?.label ?? ""}
          allowEmpty
          onSubmit={(name) =>
            renameGroupM.mutate({
              clusterId: visualRenameTarget,
              name,
            })
          }
          onClose={() => setVisualRenameTarget(null)}
        />
      )}
      {visualTagTarget !== null && (
        <TagPromptDialog
          title={`Tag ${visualTitleFor(visualTagTarget)}`}
          label={
            visualTagTarget === selectedVisualId && untaggedOnly
              ? "Tag to add to untagged images in this group"
              : "Tag to add to all images in this group"
          }
          suggestFor={visualPreviewFor(visualTagTarget)}
          onSubmit={(tag) =>
            tagGroupM.mutate({
              clusterId: visualTagTarget,
              untaggedOnly: visualTagTarget === selectedVisualId ? untaggedOnly : false,
              add: [tag],
              remove: [],
            })
          }
          onClose={() => setVisualTagTarget(null)}
        />
      )}
      {visualBoardTarget !== null && (
        <PromptDialog
          title="Create board"
          label="Board name"
          initial={visualTitleFor(visualBoardTarget)}
          onSubmit={(boardName) =>
            createBoardM.mutate({
              clusterId: visualBoardTarget,
              untaggedOnly: visualBoardTarget === selectedVisualId ? untaggedOnly : false,
              boardName,
            })
          }
          onClose={() => setVisualBoardTarget(null)}
        />
      )}
      {renameOf && (
        <PromptDialog
          title="Rename tag"
          label={`Rename '${renameOf}' (and all subtags) to:`}
          initial={renameOf}
          onSubmit={(v) => renameM.mutate({ oldName: renameOf, newName: v })}
          onClose={() => setRenameOf(null)}
        />
      )}
      {mergeOf && (
        <PromptDialog
          title="Merge tag"
          label={`Merge '${mergeOf}' into:`}
          onSubmit={(v) => mergeM.mutate({ sources: [mergeOf], target: v })}
          onClose={() => setMergeOf(null)}
        />
      )}
      {deleteOf && (
        <ConfirmDialog
          title="Delete tag"
          body={<>Delete <b>{deleteOf}</b> and all subtags? This removes the tag from <b>{tagCounts.get(deleteOf) ?? 0}</b> files. Files are not deleted.</>}
          confirmLabel="Delete"
          danger
          onConfirm={() => deleteM.mutate({ name: deleteOf })}
          onClose={() => setDeleteOf(null)}
        />
      )}
    </div>
  );
}

function SuggestionStrip({
  title,
  items,
  hasData,
  refreshKey,
  open,
  setOpen,
  onRefresh,
  onOpen,
  onAccept,
  onDeny,
  isPending,
}: {
  title: string;
  items: { fileId: string; score: number }[];
  hasData: boolean;
  refreshKey: number;
  open: boolean;
  setOpen: (v: boolean | ((p: boolean) => boolean)) => void;
  onRefresh: () => void;
  onOpen: (id: string) => void;
  onAccept: (id: string) => void;
  onDeny: (id: string) => void;
  isPending: (id: string) => boolean;
}) {
  const settings = api.settings.get.useQuery();
  const thumbSize = `calc(var(--row-h) * ${SIZE_SCALE[settings.data?.defaultThumbnailSize ?? "medium"]})`;
  const scrollRef = useRef<HTMLDivElement>(null);
  const tilesMounted = open && items.length > 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY !== 0 && e.deltaX === 0) {
        el.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [tilesMounted]);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollLeft = 0;
  }, [refreshKey, tilesMounted]);
  if (!hasData) return null;
  return (
    <div className="mx-1 mb-2 flex-none rounded card">
      <div className="flex w-full items-center gap-2 px-3 py-2 text-xs font-semibold">
        <button className="hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name={open ? "down" : "right"} /> {title}
        </button>
        <button title="Refresh suggestions" onClick={onRefresh} className="text-fg-muted">↻</button>
        <span className="font-normal text-fg-subtle">{items.length}</span>
      </div>
      {open && (
        items.length > 0 ? (
          <div ref={scrollRef} className="scroll-thin flex gap-3 overflow-x-auto px-3 pb-3">
            {items.map((s) => (
              <div key={s.fileId} className="tile" style={{ width: thumbSize, height: thumbSize }}>
                <button type="button" className="tile-open" aria-label="Open suggested image" onClick={() => onOpen(s.fileId)}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={thumbUrl(s.fileId)} alt="" loading="lazy" decoding="async" />
                </button>
                <button
                  className="check review"
                  title="Accept tag"
                  disabled={isPending(s.fileId)}
                  onClick={() => onAccept(s.fileId)}
                >
                  <Icon name="check" />
                </button>
                <button
                  className="deny review"
                  title="Exclude from suggestions"
                  disabled={isPending(s.fileId)}
                  onClick={() => onDeny(s.fileId)}
                >
                  <Icon name="close" />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="px-3 pb-3 text-xs text-fg-subtle">All done ✓</div>
        )
      )}
    </div>
  );
}

function Card({ node, onOpen }: { node: TreeNodeData; onOpen: () => void }) {
  return (
    <button type="button" className="folder-card" onClick={onOpen}>
      <span className="folder-card-icon"><Icon name="folder" size={18} /></span>
      <span className="min-w-0">
        <span className="block truncate text-[13px] font-medium">{node.name}</span>
        {node.count !== undefined && <span className="block text-[11px] tabular-nums text-fg-subtle">{node.count} items</span>}
      </span>
    </button>
  );
}
