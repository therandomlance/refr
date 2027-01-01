"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { api } from "refr/trpc/react";
import { MediaGrid } from "refr/app/_components/media-grid";
import { NewFolderButton, SidePanel } from "refr/app/_components/side-panel";
import { TagInput } from "refr/app/_components/tag-input";
import { useFileContextMenu } from "refr/app/_components/file-menu";
import { SavedSearches } from "refr/app/_components/saved-searches";
import { PromptDialog } from "refr/app/_components/dialog";
import { commitToken, isPositiveColorToken, isVectorToken, parseQuery, serializeQuery, tokenSchema, type Sort, type Token } from "refr/server/services/search";
import { KEYWORD_HINTS, KEYWORD_NAMES, parseColorKeyword } from "refr/lib/keywords";
import { QUICK_SEARCH_COLORS } from "refr/lib/color";
import { useSuggestionActions } from "refr/app/_components/tag-actions";
import { useActionFeedback } from "refr/app/_components/action-feedback";
import { FILE_SHORTCUTS, isTypingTarget, matchSuggestionShortcut, overlayOpen } from "refr/lib/keyboard";
import { Icon } from "refr/app/_components/icon";
import { useMobileChrome } from "refr/app/_components/mobile-chrome";
import { NARROW_MEDIA_QUERY, useMediaQuery } from "refr/lib/media-query";
import { usePersistentBoolean } from "refr/lib/persistent-state";
import type { SavedNode } from "refr/lib/saved-searches";
import { searchImageThumbUrl, thumbUrl } from "refr/lib/thumbs";
import { isAutoVisualGroupLabel, visualGroupTitle } from "refr/lib/clusters";
import {
  isTagSuggestionBlacklisted,
  resolveSuggestionBlacklist,
} from "refr/lib/suggestion-blacklist";
import { resolveAlias } from "refr/lib/tag-rules";
import {
  dataTransferMayContainImage,
  dataUrlToBlob,
  extractImageFromClipboard,
  extractImageFromDataTransfer,
  type DroppedImageSource,
} from "refr/lib/search-image";

function isPositiveClusterToken(t: Token): boolean {
  return t.kind === "cluster" && !t.negate && !t.or && /^\d+$/.test(t.tag) && Number(t.tag) > 0;
}

function hasRankedNonVectorTokens(tokens: Token[]): boolean {
  return tokens.some(isPositiveClusterToken) || tokens.some(isPositiveColorToken);
}

/** Similarity ("Most typical" for groups / "Color match" for colors) is the natural
 *  ordering when entering a semantic, visual-group, or color search; revert to date otherwise.
 *  Computed synchronously alongside `setTokens` so the grid never fires a throwaway `sort="date"`
 *  request before switching to `"similarity"`. */
function nextSortForTokens(prevTokens: Token[], nextTokens: Token[], currentSort: Sort): Sort {
  if (nextTokens.some(isVectorToken)) return "similarity";
  const prevRanked = hasRankedNonVectorTokens(prevTokens);
  const nextRanked = hasRankedNonVectorTokens(nextTokens);
  if (nextRanked && !prevRanked) return "similarity";
  if (currentSort === "similarity" && !nextRanked) return "date";
  return currentSort;
}

export default function SearchPage() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  const [tokens, setTokens] = useState<Token[]>(() => tokensFromUrl(params));
  const [sort, setSort] = useState<Sort>(() => {
    const initial = tokensFromUrl(params);
    return initial.some(isVectorToken) || hasRankedNonVectorTokens(initial)
      ? "similarity"
      : "date";
  });
  const tokensRef = useRef(tokens);
  tokensRef.current = tokens;
  const applyTokens = useCallback(
    (nextOrFn: Token[] | ((prev: Token[]) => Token[]), explicitSort?: Sort) => {
      const prev = tokensRef.current;
      const next = typeof nextOrFn === "function" ? nextOrFn(prev) : nextOrFn;
      tokensRef.current = next;
      setTokens(next);
      if (explicitSort !== undefined) {
        setSort(explicitSort);
      } else {
        setSort((cur) => nextSortForTokens(prev, next, cur));
      }
    },
    [],
  );
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [savePrompt, setSavePrompt] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const [pickerColors, setPickerColors] = useState<string[]>([]);
  const [customHex, setCustomHex] = useState("#e05a47");
  const [exactColor, setExactColor] = useState(false);
  const [colorMods, setColorMods] = useState("");
  const colorPickerRef = useRef<HTMLDivElement>(null);
  const savedPalettes = api.palettes.list.useQuery(undefined, { enabled: colorPickerOpen, staleTime: 30_000 });
  const isNarrow = useMediaQuery(NARROW_MEDIA_QUERY);
  const mobileChrome = useMobileChrome();
  useEffect(() => {
    mobileChrome.setPinned("search-color-picker", colorPickerOpen);
    return () => mobileChrome.setPinned("search-color-picker", false);
  }, [mobileChrome, colorPickerOpen]);
  // name of the saved search loaded via "Edit search" — Update overwrites it
  const [editingSaved, setEditingSaved] = useState<string | null>(null);
  const [hideReviewed, setHideReviewed] = usePersistentBoolean("refr:search:hide-reviewed", () => false);
  const [applyTimelineFilter, setApplyTimelineFilter] = usePersistentBoolean("refr:search:timeline-filter", () => false);
  const fileMenu = useFileContextMenu(selection, setSelection);
  const notify = useActionFeedback();
  const [dragOverSearch, setDragOverSearch] = useState(false);
  const dragDepthRef = useRef(0);
  const [uploadingImage, setUploadingImage] = useState<{ previewUrl: string } | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const uploadSeqRef = useRef(0);
  const uploadPreviewRef = useRef<string | null>(null);
  // Deferred chip editing: clicking a chip keeps `tokens` untouched (so the grid
  // does NOT re-query until the edit is committed) and replaces the chip in-place
  // when done. Escape / outside-click cancels without re-running the search.
  const [seed, setSeed] = useState<{ text: string; key: number; open?: boolean; focus?: boolean } | null>(null);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const editingIndexRef = useRef<number | null>(null);
  editingIndexRef.current = editingIndex;

  const closeColorPicker = useCallback((clearInput = false) => {
    setColorPickerOpen(false);
    setPickerColors([]);
    setColorMods("");
    setEditingIndex((cur) => (cur !== null ? null : cur));
    if (clearInput) setSeed({ text: "", key: Date.now(), open: false, focus: false });
  }, []);

  useEffect(() => {
    if (!colorPickerOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!colorPickerRef.current?.contains(e.target as Node)) closeColorPicker(true);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeColorPicker(true);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [colorPickerOpen, closeColorPicker]);

  const saved = api.searches.list.useQuery();
  const utils = api.useUtils();
  const saveM = api.searches.save.useMutation({ onSuccess: () => void utils.searches.list.invalidate() });

  // a deleted (or externally renamed) search ends edit mode
  useEffect(() => {
    if (editingSaved && saved.data && !hasSearch(saved.data, editingSaved)) setEditingSaved(null);
  }, [saved.data, editingSaved]);
  const updateSaved = () => {
    if (!editingSaved || tokens.length === 0) return;
    saveM.mutate(
      { name: editingSaved, tokens, sort, timelineFilter: applyTimelineFilter },
      { onSuccess: () => setEditingSaved(null) },
    );
  };

  // suggest:<tag> chip → tiles get the same accept/deny actions as the browse
  // suggestion strips, scoped to that tag.
  const suggestTag = tokens.find((t) => t.kind === "tag" && t.tag.startsWith("suggest:"))?.tag.slice("suggest:".length);
  const decisions = useSuggestionActions(suggestTag ?? null);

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
  // back/forward) → tokens + sort in one render.
  useEffect(() => {
    const urlTokens = tokensFromUrl(params);
    if (JSON.stringify(urlTokens) !== JSON.stringify(tokens)) {
      setEditingIndex(null);
      setColorPickerOpen(false);
      applyTokens(urlTokens);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);

  const hasVectorChip = tokens.some(isVectorToken);
  const hasClusterChip = tokens.some((t) => t.kind === "cluster");
  const mlStatus = api.ml.ready.useQuery();
  const settingsQ = api.settings.get.useQuery(undefined, { enabled: Boolean(suggestTag) });
  const tagRulesQ = api.tagRules.get.useQuery(undefined, {
    enabled: Boolean(suggestTag),
    staleTime: 5 * 60_000,
  });
  const suggestTagBlacklisted = useMemo(() => {
    if (!suggestTag) return false;
    const rules = tagRulesQ.data;
    const resolvedTag = rules ? resolveAlias(rules, suggestTag) : suggestTag;
    const blacklist = resolveSuggestionBlacklist(settingsQ.data?.ml.suggestionBlacklist, rules);
    return isTagSuggestionBlacklisted(resolvedTag, blacklist);
  }, [suggestTag, settingsQ.data?.ml.suggestionBlacklist, tagRulesQ.data]);
  const visualTreeQ = api.clusters.tree.useQuery(undefined, {
    enabled: hasClusterChip,
    staleTime: 60_000,
  });
  const visualById = useMemo(
    () => new Map((visualTreeQ.data?.nodes ?? []).map((n) => [n.id, n])),
    [visualTreeQ.data?.nodes],
  );

  const applyChipToken = useCallback(
    (token: Token) => {
      const idx = editingIndexRef.current;
      setEditingIndex(null);
      setColorPickerOpen(false);
      applyTokens((ts) => {
        if (idx !== null && idx >= 0 && idx < ts.length) {
          if (isVectorToken(token) && ts.some((x, j) => j !== idx && isVectorToken(x))) return ts;
          return ts.map((x, j) => (j === idx ? token : x));
        }
        if (isVectorToken(token) && ts.some(isVectorToken)) return ts;
        return [...ts, token];
      });
    },
    [applyTokens],
  );

  const addChip = useCallback(
    (raw: string, suggestion?: string) => {
      if (/^[-~=]*color:$/i.test(raw.trim())) {
        const mods = /^[-~=]*/.exec(raw.trim())?.[0] ?? "";
        setExactColor(mods.includes("="));
        setColorMods(`${mods.includes("-") ? "-" : ""}${mods.includes("~") ? "~" : ""}`);
        setColorPickerOpen(true);
        return;
      }
      const token = commitToken(raw, suggestion);
      if (!token) return;
      applyChipToken(token);
    },
    [applyChipToken],
  );

  const addSemanticChip = useCallback(
    (text: string) => {
      const value = text.trim();
      if (!value) return;
      applyChipToken({ kind: "text", tag: value, negate: false, exact: false, or: false, wildcard: false });
    },
    [applyChipToken],
  );

  const editingSemantic = editingIndex !== null && tokens[editingIndex]?.kind === "text";
  const canSemantic =
    mlStatus.data?.state === "ready" &&
    (!hasVectorChip || (editingIndex !== null && tokens[editingIndex] !== undefined && isVectorToken(tokens[editingIndex])));

  const replaceVectorChip = useCallback(
    (token: Token) => {
      setEditingIndex(null);
      setColorPickerOpen(false);
      applyTokens((ts) => {
        const idx = ts.findIndex(isVectorToken);
        if (idx >= 0) return ts.map((x, j) => (j === idx ? token : x));
        return [...ts, token];
      });
    },
    [applyTokens],
  );

  const clearUploadingPreview = useCallback(() => {
    if (uploadPreviewRef.current) {
      URL.revokeObjectURL(uploadPreviewRef.current);
      uploadPreviewRef.current = null;
    }
    setUploadingImage(null);
  }, []);

  const cancelImageUpload = useCallback(() => {
    uploadSeqRef.current++;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    clearUploadingPreview();
  }, [clearUploadingPreview]);

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort();
      if (uploadPreviewRef.current) {
        URL.revokeObjectURL(uploadPreviewRef.current);
        uploadPreviewRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const resetDrag = () => {
      dragDepthRef.current = 0;
      setDragOverSearch(false);
    };
    window.addEventListener("dragend", resetDrag);
    return () => window.removeEventListener("dragend", resetDrag);
  }, []);

  const ensureMlForImageSearch = useCallback((): boolean => {
    if (mlStatus.data && !mlStatus.data.enabled) {
      notify({ message: "Enable semantic search in Settings to search by image.", error: true });
      return false;
    }
    if (mlStatus.data && mlStatus.data.state !== "ready") {
      notify({ message: "Semantic search isn't ready yet. Try again in a moment.", error: true });
      return false;
    }
    return true;
  }, [mlStatus.data, notify]);

  const submitImageBlob = useCallback(
    async (blob: Blob) => {
      if (!ensureMlForImageSearch()) return;
      uploadAbortRef.current?.abort();
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      const seq = ++uploadSeqRef.current;

      if (uploadPreviewRef.current) URL.revokeObjectURL(uploadPreviewRef.current);
      const previewUrl = URL.createObjectURL(blob);
      uploadPreviewRef.current = previewUrl;
      setUploadingImage({ previewUrl });

      try {
        const res = await fetch("/api/search/image", {
          method: "POST",
          headers: { "content-type": blob.type || "application/octet-stream" },
          body: blob,
          signal: controller.signal,
        });
        const payload = (await res.json().catch(() => null)) as { id?: string; error?: string } | null;
        if (seq !== uploadSeqRef.current) return;
        if (!res.ok || !payload?.id) {
          notify({
            message: payload?.error ?? "Could not search with this image. Please try again.",
            error: true,
          });
          return;
        }
        replaceVectorChip({
          kind: "image",
          tag: payload.id,
          negate: false,
          exact: false,
          or: false,
          wildcard: false,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (seq !== uploadSeqRef.current) return;
        notify({ message: "Could not upload image for search. Please try again.", error: true });
      } finally {
        if (seq === uploadSeqRef.current) {
          uploadAbortRef.current = null;
          clearUploadingPreview();
        }
      }
    },
    [clearUploadingPreview, ensureMlForImageSearch, notify, replaceVectorChip],
  );

  const handleDroppedImage = useCallback(
    (source: DroppedImageSource) => {
      if (source.kind === "file") {
        void submitImageBlob(source.file);
        return;
      }
      if (source.kind === "dataUrl") {
        const blob = dataUrlToBlob(source.url);
        if (!blob) {
          notify({ message: "Could not read dropped image.", error: true });
          return;
        }
        void submitImageBlob(blob);
        return;
      }
      if (!ensureMlForImageSearch()) return;
      if (source.kind === "library") {
        replaceVectorChip({
          kind: "similar",
          tag: source.fileId,
          negate: false,
          exact: false,
          or: false,
          wildcard: false,
        });
        return;
      }
      replaceVectorChip({
        kind: "image",
        tag: source.id,
        negate: false,
        exact: false,
        or: false,
        wildcard: false,
      });
    },
    [ensureMlForImageSearch, notify, replaceVectorChip, submitImageBlob],
  );

  const handleSearchPaste = useCallback(
    (e: React.ClipboardEvent) => {
      const file = extractImageFromClipboard(e.clipboardData);
      if (!file) return;
      e.preventDefault();
      void submitImageBlob(file);
    },
    [submitImageBlob],
  );

  // Also let Ctrl/Cmd+V paste an image anywhere on the Search page when not typing in another field/dialog.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || isTypingTarget(e.target) || overlayOpen()) return;
      const file = extractImageFromClipboard(e.clipboardData);
      if (!file) return;
      e.preventDefault();
      void submitImageBlob(file);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [submitImageBlob]);

  const commitColorChip = useCallback(
    (colors: string[]) => {
      if (colors.length === 0) return;
      const prefix = `${colorMods}${exactColor ? "=" : ""}`;
      addChip(`${prefix}color:${colors.join(",")}`);
      setPickerColors([]);
      setColorMods("");
      setColorPickerOpen(false);
      setSeed({ text: "", key: Date.now(), open: false, focus: false });
    },
    [addChip, colorMods, exactColor],
  );

  const handleSearchRawChange = useCallback((raw: string) => {
    const trimmed = raw.trim();
    const colorPrefix = /^([-~=]*)color:$/i.exec(trimmed);
    if (colorPrefix) {
      const mods = colorPrefix[1] ?? "";
      setExactColor(mods.includes("="));
      setColorMods(`${mods.includes("-") ? "-" : ""}${mods.includes("~") ? "~" : ""}`);
      setPickerColors([]);
      setColorPickerOpen(true);
      return;
    }
    if (colorPickerOpen && trimmed.length > 0) {
      setColorPickerOpen(false);
    }
  }, [colorPickerOpen]);

  const cancelChipEdit = useCallback(() => {
    setEditingIndex(null);
    setColorPickerOpen(false);
    setPickerColors([]);
    setColorMods("");
    setSeed({ text: "", key: Date.now(), open: false, focus: false });
  }, []);

  const removeChip = (i: number) => {
    if (editingIndex === i) {
      setEditingIndex(null);
      setColorPickerOpen(false);
      setPickerColors([]);
      setSeed({ text: "", key: Date.now(), open: false, focus: false });
    } else if (editingIndex !== null && editingIndex > i) {
      setEditingIndex(editingIndex - 1);
    }
    applyTokens((ts) => ts.filter((_, j) => j !== i));
  };
  const editChip = (i: number) => {
    const t = tokens[i];
    if (!t || t.kind === "similar" || t.kind === "image" || t.kind === "cluster") return;
    // Clicking the chip already being edited cancels editing without re-querying.
    if (editingIndex === i) {
      cancelChipEdit();
      return;
    }
    const swatches = t.kind === "tag" ? parseColorKeyword(t.tag) : null;
    if (swatches) {
      setEditingIndex(i);
      setPickerColors(swatches);
      setCustomHex(swatches[0] ?? "#e05a47");
      setExactColor(t.exact);
      setColorMods(`${t.negate ? "-" : ""}${t.or ? "~" : ""}`);
      setColorPickerOpen(true);
      setSeed({ text: "", key: Date.now(), open: false, focus: false });
      return;
    }
    setColorPickerOpen(false);
    setPickerColors([]);
    setEditingIndex(i);
    const text = t.kind === "text" ? t.tag : serializeQuery([t]);
    setSeed({ text, key: Date.now() });
  };

  const saveLabel = () => {
    const text = serializeQuery(tokens);
    if (text) return text;
    if (tokens.some((t) => t.kind === "image")) return "Image search";
    if (tokens.some((t) => t.kind === "similar")) return "Similar";
    const clusterTok = tokens.find((t) => t.kind === "cluster");
    if (clusterTok) {
      if (clusterTok.tag === "unclustered" || clusterTok.tag === "-1") return "Unclustered";
      const node = visualById.get(Number(clusterTok.tag));
      return node ? visualGroupTitle(node.label, "Visual group", node.labelSource) : "Visual group";
    }
    return "Search";
  };

  return (
    <div className="flex min-h-0 flex-1">
      <SidePanel
        title="Saved searches"
        actions={
          <>
            <button type="button" className="btn sm" onClick={() => setSavePrompt(true)} disabled={tokens.length === 0} title={editingSaved ? "Save as a new search" : undefined}>
              Save
            </button>
            <NewFolderButton onClick={() => setNewFolderOpen(true)} />
          </>
        }
      >
        <SavedSearches
          nodes={saved.data ?? []}
          onOpen={(s) => {
            setEditingIndex(null);
            setColorPickerOpen(false);
            setEditingSaved(null);
            if (s.timelineFilter !== undefined) setApplyTimelineFilter(s.timelineFilter);
            applyTokens(s.tokens, s.sort);
          }}
          onEdit={(s) => {
            setEditingIndex(null);
            setColorPickerOpen(false);
            setEditingSaved(s.name);
            if (s.timelineFilter !== undefined) setApplyTimelineFilter(s.timelineFilter);
            applyTokens(s.tokens, s.sort);
          }}
          editing={editingSaved}
          onRenamed={(oldName, newName) => setEditingSaved((cur) => (cur === oldName ? newName : cur))}
          newFolderOpen={newFolderOpen}
          onNewFolderClose={() => setNewFolderOpen(false)}
        />
      </SidePanel>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="page-header">
          <div><h1>Search</h1></div>
          {editingSaved && (
            <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
              <span>Editing saved search <b className="text-fg">{editingSaved}</b></span>
              <button className="btn primary sm" title={`Overwrite “${editingSaved}” with the current search`} onClick={updateSaved} disabled={tokens.length === 0 || saveM.isPending}>Update</button>
              <button className="btn sm" onClick={() => setEditingSaved(null)}>Cancel</button>
            </div>
          )}
        </header>
        <MediaGrid
          tagBadges={{}}
          toolbarSearch={
        <div
          className="search-bar-dropzone flex min-w-0 flex-wrap items-center gap-2"
          data-drag-over={dragOverSearch ? "true" : undefined}
          onPaste={handleSearchPaste}
          onDragEnter={(e) => {
            if (!dataTransferMayContainImage(e.dataTransfer)) return;
            e.preventDefault();
            dragDepthRef.current++;
            setDragOverSearch(true);
          }}
          onDragOver={(e) => {
            if (!dataTransferMayContainImage(e.dataTransfer)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            if (!dragOverSearch) setDragOverSearch(true);
          }}
          onDragLeave={() => {
            if (dragDepthRef.current <= 0) return;
            dragDepthRef.current--;
            if (dragDepthRef.current === 0) setDragOverSearch(false);
          }}
          onDrop={(e) => {
            dragDepthRef.current = 0;
            setDragOverSearch(false);
            if (!dataTransferMayContainImage(e.dataTransfer)) return;
            e.preventDefault();
            const extracted = extractImageFromDataTransfer(e.dataTransfer, window.location.origin);
            if (!extracted) {
              if (e.dataTransfer.files.length > 0) {
                notify({ message: "Drop an image file to search by image.", error: true });
              }
              return;
            }
            handleDroppedImage(extracted);
          }}
        >
          {dragOverSearch && (
            <div className="search-bar-drop-badge" aria-hidden="true">
              <Icon name="image" size={15} />
              Drop image to search
            </div>
          )}
          {tokens.map((t, i) => {
            const clusterNode = t.kind === "cluster" ? visualById.get(Number(t.tag)) : undefined;
            const clusterLabel =
              t.kind === "cluster"
                ? t.tag === "unclustered" || t.tag === "-1"
                  ? "Unclustered"
                  : `${isAutoVisualGroupLabel(clusterNode?.labelSource) ? "*" : ""}${visualGroupTitle(clusterNode?.label ?? "", "Visual group", clusterNode?.labelSource)}`
                : "";
            const colorSwatches = t.kind === "tag" ? parseColorKeyword(t.tag) : null;
            return (
              <span key={i} className={`chip ${editingIndex === i ? "editing" : ""}`}>
                {t.kind !== "similar" && t.kind !== "image" && t.kind !== "cluster" && (
                  <button type="button" className="chip-edit" aria-label={`Edit ${t.tag} filter`} title={editingIndex === i ? "Editing (click or press Esc to cancel)" : "Click to edit"} onClick={() => editChip(i)} />
                )}
                {t.kind === "similar" ? (
                  <>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={thumbUrl(t.tag)} className="h-5 w-5 rounded object-cover" alt="" />
                    <span className="mod">↭</span>
                    Similar
                  </>
                ) : t.kind === "image" ? (
                  <>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={searchImageThumbUrl(t.tag)} className="h-5 w-5 rounded object-cover" alt="" />
                    <span className="mod"><Icon name="image" size={12} /></span>
                    Image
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
                ) : colorSwatches ? (
                  <>
                    {(t.negate || t.or || t.exact) && (
                      <span className="mod">{t.negate ? "-" : ""}{t.or ? "~" : ""}{t.exact ? "=" : ""}</span>
                    )}
                    {colorSwatches.length === 1 ? (
                      <>
                        <span className="color-chip-swatch" style={{ background: colorSwatches[0] }} aria-hidden="true" />
                        <span className="font-mono text-[11px]">{colorSwatches[0]}</span>
                      </>
                    ) : (
                      <>
                        <span className="color-chip-stripes" aria-hidden="true">
                          {colorSwatches.map((hex, ci) => <span key={ci} style={{ background: hex }} />)}
                        </span>
                        <span>Palette ({colorSwatches.length})</span>
                      </>
                    )}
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
                <button className="x" aria-label={`Remove ${t.kind === "cluster" ? clusterLabel : t.kind === "image" ? "image" : t.tag} filter`} onClick={() => removeChip(i)}><Icon name="close" /></button>
              </span>
            );
          })}
          {uploadingImage && (
            <span className="chip search-image-pending" role="status" aria-live="polite">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={uploadingImage.previewUrl} className="h-5 w-5 rounded object-cover" alt="" />
              <span className="mod"><Icon name="image" size={12} /></span>
              Embedding…
              <button
                type="button"
                className="x"
                aria-label="Cancel image search"
                onClick={cancelImageUpload}
              >
                <Icon name="close" />
              </button>
            </span>
          )}
          <div className="relative min-w-0 basis-48 flex-1" ref={colorPickerRef}>
            <TagInput
              placeholder={
                tokens.length === 0
                  ? isNarrow
                    ? "Search tags, color:, path:…"
                    : mlStatus.data?.state === "ready"
                      ? "Search tags…  (/ to focus, - not, ~ or, = exact, * wildcard, color:, path:, drop/paste image)"
                      : "Search tags…  (/ to focus, - not, ~ or, = exact, * wildcard, color:, path:, w>2000, added:7d)"
                  : editingIndex !== null
                    ? editingSemantic
                      ? "Edit semantic search… (Enter to apply, Esc to cancel)"
                      : "Edit filter… (Enter to apply, Esc to cancel)"
                    : ""
              }
              onCommit={addChip}
              onCommitSemantic={canSemantic ? addSemanticChip : undefined}
              preferSemantic={editingSemantic}
              onRawChange={handleSearchRawChange}
              onEscape={editingIndex !== null ? cancelChipEdit : undefined}
              keywords={KEYWORD_NAMES}
              keywordHints={KEYWORD_HINTS}
              pathAutocomplete
              suggestAutocomplete
              colorAutocomplete
              suppressDropdown={colorPickerOpen}
              hotkey
              seed={seed}
            />
            {colorPickerOpen && (
              <div className="color-picker-popover" role="dialog" aria-label="Configure color filter">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-fg">
                    {editingIndex !== null ? "Edit color filter" : "Color filter"}
                  </span>
                  <div className="flex items-center gap-2">
                    <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-fg-muted" title="Tighter perceptual match (=color:)">
                      <input type="checkbox" checked={exactColor} onChange={(e) => setExactColor(e.target.checked)} />
                      Exact
                    </label>
                    <button
                      type="button"
                      className="text-fg-subtle transition hover:text-fg"
                      aria-label="Close color filter"
                      onClick={() => closeColorPicker(true)}
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </div>
                </div>
                {pickerColors.length > 0 && (
                  <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
                    {pickerColors.map((hex) => (
                      <span key={hex} className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface-1 py-0.5 pl-1.5 pr-1 text-[11px] font-mono">
                        <span className="color-chip-swatch" style={{ background: hex }} aria-hidden="true" />
                        {hex}
                        <button
                          type="button"
                          className="ml-0.5 text-fg-subtle hover:text-fg"
                          aria-label={`Remove ${hex}`}
                          onClick={() => setPickerColors((prev) => prev.filter((c) => c !== hex))}
                        >
                          <Icon name="close" size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="mb-2.5 grid grid-cols-8 gap-1.5">
                  {QUICK_SEARCH_COLORS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      className="color-picker-swatch h-5 w-5 rounded border border-line-strong transition hover:scale-110"
                      style={{ background: hex }}
                      title={editingIndex !== null || pickerColors.length > 0 ? `Add ${hex}` : `Filter by ${hex}`}
                      aria-label={editingIndex !== null || pickerColors.length > 0 ? `Add ${hex}` : `Filter by ${hex}`}
                      onClick={() => {
                        if (editingIndex !== null || pickerColors.length > 0) {
                          setPickerColors((prev) => (prev.includes(hex) || prev.length >= 10 ? prev : [...prev, hex]));
                        } else {
                          commitColorChip([hex]);
                        }
                      }}
                    />
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="color"
                    aria-label="Custom color"
                    className="h-8 w-10 cursor-pointer rounded border border-line-subtle bg-transparent p-0.5"
                    value={customHex}
                    onChange={(e) => setCustomHex(e.target.value.toLowerCase())}
                  />
                  <span className="font-mono text-xs text-fg-muted">{customHex}</span>
                  {editingIndex !== null || pickerColors.length > 0 ? (
                    <button
                      type="button"
                      className="btn ml-auto"
                      style={{ padding: "4px 8px", fontSize: 12 }}
                      disabled={pickerColors.includes(customHex) || pickerColors.length >= 10}
                      onClick={() => setPickerColors((prev) => (prev.includes(customHex) || prev.length >= 10 ? prev : [...prev, customHex]))}
                    >
                      + Color
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn primary ml-auto"
                      style={{ padding: "4px 10px", fontSize: 12 }}
                      onClick={() => commitColorChip([customHex])}
                    >
                      Add
                    </button>
                  )}
                </div>
                {(editingIndex !== null || pickerColors.length > 0) && (
                  <div className="mt-2.5 flex items-center justify-end gap-1.5 border-t border-line-subtle pt-2.5">
                    <button
                      type="button"
                      className="btn"
                      style={{ padding: "4px 10px", fontSize: 12 }}
                      onClick={() => closeColorPicker(true)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      style={{ padding: "4px 10px", fontSize: 12 }}
                      disabled={pickerColors.length === 0}
                      onClick={() => commitColorChip(pickerColors)}
                    >
                      Apply
                    </button>
                  </div>
                )}
                {(savedPalettes.data?.items.length ?? 0) > 0 && (
                  <div className="mt-3 border-t border-line-subtle pt-2.5">
                    <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">Saved palettes</div>
                    <div className="scroll-thin flex max-h-36 flex-col gap-1 overflow-y-auto">
                      {savedPalettes.data!.items.slice(0, 12).map((p) => (
                        <button
                          key={`${p.folder}/${p.name}`}
                          type="button"
                          className="flex items-center gap-2 rounded px-1.5 py-1 text-left text-xs transition hover:bg-surface-3"
                          onClick={() => commitColorChip(p.colors)}
                        >
                          <span className="color-chip-stripes" style={{ width: 44, height: 14 }}>
                            {p.colors.map((c, ci) => <span key={ci} style={{ background: c }} />)}
                          </span>
                          <span className="truncate">{p.name}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
          {tokens.length > 0 && (
            <label
              className="flex shrink-0 cursor-pointer items-center gap-1.5 px-1 text-xs text-fg-muted select-none"
              title="Apply Settings → Timeline folder and tag exclusions to this search"
            >
              <input
                type="checkbox"
                checked={applyTimelineFilter}
                onChange={(e) => setApplyTimelineFilter(e.target.checked)}
              />
              Apply default timeline filter
            </label>
          )}
        </div>
          }
          header={
            hasVectorChip && !suggestTagBlacklisted && mlStatus.data?.state !== "ready" ? (
              <p role="status" className="state-message">Semantic search is unavailable. Tag filters still work.</p>
            ) : undefined
          }
          source={{ kind: "search", tokens, timelineFilter: tokens.length > 0 ? applyTimelineFilter : undefined }}
          sort={sort}
          onSortChange={setSort}
          selection={selection}
          onSelectionChange={setSelection}
          onContextMenu={fileMenu.open}
          onFileKey={(e, fileIds) => {
            if (suggestTag && fileIds.length > 0) {
              const action = matchSuggestionShortcut(e);
              if (action) {
                if (e.repeat) return true;
                const eligible = fileIds.filter((id) => !decisions.hiddenIds.has(id) && !decisions.isPending(id));
                if (eligible.length === 0) return false;
                if (action === "accept") decisions.acceptMany(eligible);
                else decisions.denyMany(eligible);
                if (selection.size > 0) {
                  const acted = new Set(eligible);
                  setSelection((prev) => {
                    const next = new Set([...prev].filter((id) => !acted.has(id)));
                    return next.size === prev.size ? prev : next;
                  });
                }
                return true;
              }
            }
            return fileMenu.handleKey(e, fileIds);
          }}
          emptyState={tokens.length === 0 ? "Type a tag to search." : "No matches."}
          hiddenIds={suggestTag && hideReviewed ? decisions.hiddenIds : undefined}
          toolbarActions={
            suggestTag ? (
              <label className="flex items-center gap-2 text-xs text-fg-muted" title="Later thumbnails shift forward without resizing">
                <input type="checkbox" checked={hideReviewed} onChange={(e) => setHideReviewed(e.target.checked)} />
                Hide reviewed thumbnails
              </label>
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
                      title={`Accept tag (${FILE_SHORTCUTS.acceptSuggestion.hint()})`}
                      disabled={decisions.isPending(f.id)}
                      onClick={(e) => {
                        e.stopPropagation();
                        decisions.accept(f.id);
                        if (selection.has(f.id)) {
                          setSelection((prev) => { const next = new Set(prev); next.delete(f.id); return next; });
                        }
                      }}
                    >
                      <Icon name="check" />
                    </button>
                    <button
                      className="deny review"
                      title={`Exclude from suggestions (${FILE_SHORTCUTS.denySuggestion.hint()})`}
                      disabled={decisions.isPending(f.id)}
                      onClick={(e) => {
                        e.stopPropagation();
                        decisions.deny(f.id);
                        if (selection.has(f.id)) {
                          setSelection((prev) => { const next = new Set(prev); next.delete(f.id); return next; });
                        }
                      }}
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
          onSubmit={(name) => saveM.mutate({ name, tokens, sort, timelineFilter: applyTimelineFilter })}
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
