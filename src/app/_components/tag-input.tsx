"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api } from "refr/trpc/react";
import { isTypingTarget, overlayOpen } from "refr/lib/keyboard";
import { applyModifiers, canShowSemantic, defaultHighlight, isFillRow, keywordRowsFor, resolveEnter, stripModifiers } from "refr/lib/tag-input-pick";
import { expandFiletypeExt } from "refr/lib/keywords";

/**
 * Autocomplete tag input (§10.3). Debounced 150ms, keyboard navigable,
 * Enter commits highlight. `parseInput` lets callers extract -/~/= modifiers.
 */
export function TagInput({
  placeholder = "Add tag…",
  onCommit,
  onEmptyEnter,
  onEmptyArrow,
  onRawChange,
  onEscape,
  onCommitSemantic,
  preferSemantic = false,
  keywords = [],
  keywordHints = [],
  autoFocus = false,
  pathAutocomplete = false,
  pathsOnly = false,
  suggestAutocomplete = false,
  colorAutocomplete = false,
  suppressDropdown = false,
  hotkey = false,
  seed,
  keepOnCommit = false,
}: {
  placeholder?: string;
  onCommit: (raw: string, suggestion?: string) => void;
  /** called when Enter is pressed with nothing in the input and no autocomplete row chosen */
  onEmptyEnter?: () => void;
  /** called when ArrowLeft / ArrowRight is pressed with nothing in the input */
  onEmptyArrow?: (dir: -1 | 1) => void;
  onRawChange?: (raw: string) => void;
  /** called on Escape when the autocomplete dropdown is already closed (or suppressed) */
  onEscape?: () => void;
  /** when provided, shows a pinned "Semantic: '<input>'" option and enables Shift+Enter */
  onCommitSemantic?: (text: string) => void;
  /** when true (e.g. editing an existing semantic chip), defaults highlight/Enter to the semantic row */
  preferSemantic?: boolean;
  /** metadata keywords (e.g. search's `tagged:no`) offered as suggestions */
  keywords?: readonly string[];
  /** value-keyword prefixes (`w>`, `added:`…) offered as fill rows once typing starts toward them */
  keywordHints?: readonly string[];
  autoFocus?: boolean;
  /** when true, input starting with `path:` offers library path completions */
  pathAutocomplete?: boolean;
  /** a folder picker: every input is a path (no `path:` prefix), completed like `path:` */
  pathsOnly?: boolean;
  /** when true, input starting with `suggest:` offers tag completions (search) */
  suggestAutocomplete?: boolean;
  /** when true, surfaces `color:` in initial autocomplete alongside `path:` / `suggest:` */
  colorAutocomplete?: boolean;
  /** hides the autocomplete dropdown while an external keyword popover (e.g. color) is open */
  suppressDropdown?: boolean;
  /** when true, pressing `/` anywhere (outside inputs/overlays) focuses this input */
  hotkey?: boolean;
  /** pre-fill the input and focus it; `key` changes re-apply the same text */
  seed?: { text: string; key: number; open?: boolean; focus?: boolean } | null;
  /** single-value picker: a commit leaves the chosen value in the input instead of clearing it */
  keepOnCommit?: boolean;
}) {
  const [raw, setRaw] = useState("");
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  // user moved the highlight since rows last changed (arrows / hover)
  const [navigated, setNavigated] = useState(false);
  const [debounced, setDebounced] = useState("");
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [dropStyle, setDropStyle] = useState<React.CSSProperties | null>(null);

  useEffect(() => {
    const next = stripModifiers(raw);
    if (!next) {
      setDebounced("");
      return;
    }
    const t = setTimeout(() => setDebounced(next), 150);
    return () => clearTimeout(t);
  }, [raw]);

  const pathMode = pathsOnly || (pathAutocomplete && debounced.startsWith("path:"));
  const suggestMode = suggestAutocomplete && !pathMode && debounced.startsWith("suggest:");
  const hasFiletypeKeywords = keywords.includes("filetype:image") || keywords.includes("filetype:video");
  const filetypeMode = hasFiletypeKeywords && !pathMode && !suggestMode && debounced.toLowerCase().startsWith("filetype:");
  const pathTyped = pathsOnly ? debounced : pathMode ? debounced.slice(5) : "";
  const suggestTyped = suggestMode ? debounced.slice(8) : "";
  const filetypeTyped = filetypeMode ? debounced.slice(9).toLowerCase() : "";
  const tagTerm = suggestMode ? suggestTyped : debounced;

  // in suggest: mode even an empty term lists tags (all get the suggest: prefix)
  const tagsEnabled = (tagTerm.length > 0 && !pathMode && !filetypeMode) || suggestMode;
  const suggestions = api.tags.search.useQuery({ term: tagTerm, limit: 20 }, { enabled: tagsEnabled });
  const pathSuggestions = api.files.pathComplete.useQuery(
    { typed: pathTyped },
    { enabled: pathMode },
  );
  const filetypeSuggestions = api.files.filetypes.useQuery(undefined, {
    enabled: filetypeMode,
    staleTime: 60_000,
  });

  const tagRows = tagsEnabled ? (suggestions.data ?? []) : [];
  const pathRows = pathMode ? (pathSuggestions.data ?? []).map((p) => ({ name: (pathsOnly ? "" : "path:") + p.name, count: p.count })) : [];
  const suggestRows = suggestMode
    ? tagRows.map((r) => ({ name: "suggest:" + r.name, count: r.count }))
    : [];
  const keywordMatch = !pathMode && !suggestMode && keywords.length > 0
    ? keywordRowsFor(keywords, debounced)
    : { groups: [], keywords: [] };
  const keywordRows = keywordMatch.keywords
    .filter((k) => !tagRows.some((r) => r.name === k))
    .map((k) => ({ name: k }));
  // Specific filetypes present in the libraries, shown right after filetype:image / filetype:video.
  const filetypeRows = filetypeMode
    ? (filetypeSuggestions.data ?? [])
        .filter((f) => !filetypeTyped || expandFiletypeExt(f.ext).some((a) => a.startsWith(filetypeTyped)))
        .map((f) => ({ name: `filetype:${f.ext}`, count: f.count }))
    : [];
  // collapsed keyword namespaces (`wallpaper:`) — fill rows, after tag rows so
  // Enter on a typed `wallpaper` picks the tag
  const groupRows = keywordMatch.groups.map((g) => ({ name: g }));
  // fill-rows for value-carrying keywords: offered while typing toward them
  // (and when the input is empty, so they show among the plain keywords). Once
  // active, their own completion mode takes over.
  const suggestRow = suggestAutocomplete && !pathMode && !suggestMode && !filetypeMode && "suggest:".includes(debounced)
    ? [{ name: "suggest:" }]
    : [];
  const pathRow = pathAutocomplete && !pathMode && !suggestMode && !filetypeMode && "path:".includes(debounced)
    ? [{ name: "path:" }]
    : [];
  const typedLower = debounced.toLowerCase();
  const colorRow = colorAutocomplete && !pathMode && !suggestMode && !filetypeMode && "color:".includes(typedLower) && typedLower !== "color:"
    ? [{ name: "color:" }]
    : [];
  const hintRows = !pathMode && !suggestMode && !filetypeMode && typedLower
    ? keywordHints
        .filter((h) => !(colorAutocomplete && h === "color:") && h.startsWith(typedLower) && h !== typedLower)
        .map((h) => ({ name: h }))
    : [];
  const rows: { name: string; count?: number; alias?: string }[] = [
    ...pathRow,
    ...suggestRow,
    ...colorRow,
    ...pathRows,
    ...(suggestMode ? suggestRows : tagRows),
    // after tag rows so a short prefix ("a") never Enter-fills "added:" over a tag
    ...hintRows,
    ...groupRows,
    ...keywordRows,
    ...filetypeRows,
  ];
  const rawTrimmed = raw.trim();
  const rawLower = rawTrimmed.toLowerCase();
  const modeActive =
    pathMode ||
    suggestMode ||
    filetypeMode ||
    (pathAutocomplete && rawLower.startsWith("path:")) ||
    (suggestAutocomplete && rawLower.startsWith("suggest:")) ||
    (hasFiletypeKeywords && rawLower.startsWith("filetype:"));
  const showSemantic = canShowSemantic({
    enabled: Boolean(onCommitSemantic),
    raw,
    modeActive,
    keywords,
  });
  const rowCount = rows.length + (showSemantic ? 1 : 0);
  // server rows for the current term not back yet (keyword rows show instantly)
  const pending = (tagsEnabled && !suggestions.isFetched) || (pathMode && !pathSuggestions.isFetched) || (filetypeMode && !filetypeSuggestions.isFetched);
  // stale = rows were built for an older prefix than what's in the box
  const stale = stripModifiers(raw) !== debounced;

  // exact row (so Enter on a full tag name — e.g. a chip put back for editing —
  // doesn't pick a longer descendant), else the first prefix/segment match, else
  // semantic row (when eligible), else nothing
  const initial = defaultHighlight({ rows, typed: debounced, pending, showSemantic, preferSemantic });
  useEffect(() => {
    setHighlight(initial);
    setNavigated(false);
  }, [debounced, initial]);

  // keep the highlighted row visible while arrowing through a long list
  useEffect(() => {
    if (!open || highlight < 0) return;
    listRef.current?.querySelector(`[data-row="${highlight}"]`)?.scrollIntoView({ block: "nearest" });
  }, [highlight, open]);

  useEffect(() => {
    if (!hotkey) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isTypingTarget(e.target) || overlayOpen()) return;
      e.preventDefault();
      inputRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hotkey]);

  useEffect(() => {
    if (!seed) return;
    setRaw(seed.text);
    setDebounced(stripModifiers(seed.text));
    onRawChange?.(seed.text);
    setOpen(seed.open ?? true);
    if (seed.focus ?? true) {
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (el) { el.focus(); el.setSelectionRange(seed.text.length, seed.text.length); }
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!boxRef.current?.contains(target) && !listRef.current?.contains(target)) setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, []);

  const commit = (value: string, suggestion?: string) => {
    const left = keepOnCommit ? (suggestion ?? value) : "";
    setRaw(left);
    setDebounced(stripModifiers(left));
    setOpen(false);
    // before onCommit, so a caller that resets its own state there has the last word
    onRawChange?.(left);
    onCommit(value, suggestion);
  };

  const commitSemantic = () => {
    const value = raw.trim();
    if (!value || !onCommitSemantic) return;
    const left = keepOnCommit ? value : "";
    setRaw(left);
    setDebounced(stripModifiers(left));
    setOpen(false);
    onRawChange?.(left);
    onCommitSemantic(value);
  };

  // selecting a fill-row keyword ("suggest:" / "path:" / "filetype:"…) fills the
  // input (more typing expected) instead of committing a chip, preserving -/~/= modifiers
  const fillKeyword = (prefix: string) => {
    const filled = applyModifiers(raw, prefix);
    setRaw(filled);
    setDebounced(stripModifiers(filled));
    onRawChange?.(filled);
    setOpen(true);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) { el.focus(); el.setSelectionRange(filled.length, filled.length); }
    });
  };

  // one path for Enter-pick and click, so typed -/~/= modifiers always apply
  const choose = (name: string) => {
    if (isFillRow(name)) fillKeyword(name);
    else commit(applyModifiers(raw, name), name);
  };

  const hasEmptyOptions =
    pathsOnly ||
    keywords.length > 0 ||
    pathAutocomplete ||
    suggestAutocomplete ||
    colorAutocomplete;

  const dropdownVisible = open && rowCount > 0 && !suppressDropdown;

  // Position the listbox with fixed coordinates clamped to the viewport so it
  // never clips inside scrollable dialogs (TagPromptDialog) or overflows right.
  useLayoutEffect(() => {
    if (!dropdownVisible || !boxRef.current) {
      setDropStyle(null);
      return;
    }
    const update = () => {
      const el = boxRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.visualViewport?.height ?? window.innerHeight;
      const width = Math.min(vw - 16, Math.max(r.width, 220));
      const left = Math.max(8, Math.min(r.left, vw - width - 8));
      const spaceBelow = vh - r.bottom - 12;
      const spaceAbove = r.top - 12;
      const openUp = spaceBelow < 160 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(120, Math.min(280, openUp ? spaceAbove : spaceBelow));
      setDropStyle(
        openUp
          ? { position: "fixed", left, width, bottom: window.innerHeight - r.top + 4, maxHeight, zIndex: 110 }
          : { position: "fixed", left, width, top: r.bottom + 4, maxHeight, zIndex: 110 },
      );
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [dropdownVisible, rowCount]);

  return (
    <div ref={boxRef} className="relative">
      <input
        className="taginput"
        role="combobox"
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded={dropdownVisible}
        aria-controls={listId}
        aria-activedescendant={dropdownVisible && highlight >= 0 && highlight < rowCount ? `${listId}-${highlight}` : undefined}
        placeholder={placeholder}
        autoFocus={autoFocus}
        value={raw}
        ref={inputRef}
        onChange={(e) => {
          const next = e.target.value;
          setRaw(next);
          setOpen(next.length > 0 || hasEmptyOptions);
          onRawChange?.(next);
        }}
        onFocus={() => {
          if (raw.length > 0 || hasEmptyOptions) setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            // after Esc, the first arrow just brings the list back
            if (!open) { setOpen(true); return; }
            if (rowCount === 0) return;
            setHighlight((h) =>
              e.key === "ArrowDown"
                ? (h < 0 || h >= rowCount - 1 ? 0 : h + 1)
                : (h <= 0 ? rowCount - 1 : h - 1),
            );
            setNavigated(true);
          }
          else if (e.key === "Tab" && open && rows.length > 0 && (stale || pending)) {
            // rows describe an older prefix — don't overwrite newer typing
            e.preventDefault();
          }
          else if (e.key === "Tab" && open && highlight !== rows.length && (rows[highlight] ?? rows[0])) {
            e.preventDefault();
            const picked = (rows[highlight] ?? rows[0])!.name;
            const filled = applyModifiers(raw, picked);
            setRaw(filled);
            if (isFillRow(picked)) setDebounced(stripModifiers(filled));
            onRawChange?.(filled);
            setOpen(true);
            requestAnimationFrame(() => {
              const el = inputRef.current;
              if (el) { el.focus(); el.setSelectionRange(filled.length, filled.length); }
            });
          }
          else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && raw.length === 0 && onEmptyArrow) {
            e.preventDefault();
            onEmptyArrow(e.key === "ArrowLeft" ? -1 : 1);
          }
          else if (e.key === "Enter") {
            e.preventDefault();
            if (suppressDropdown && isFillRow(stripModifiers(raw).toLowerCase())) return;
            const action = resolveEnter({
              raw,
              debounced,
              open: dropdownVisible,
              rows,
              highlight,
              showSemantic,
              navigated,
              pending,
              shiftKey: e.shiftKey,
              preferSemantic,
            });
            if (action.kind === "none") onEmptyEnter?.();
            else if (action.kind === "literal") commit(action.value);
            else if (action.kind === "semantic") commitSemantic();
            else if (action.kind === "fill") fillKeyword(action.prefix);
            else if (action.kind === "pick") choose(action.name);
          } else if (e.key === "Escape") {
            if (dropdownVisible) { e.stopPropagation(); setOpen(false); }
            else onEscape?.();
          }
        }}
      />
      {dropdownVisible && (
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          className="ctxmenu taginput-menu"
          style={dropStyle ?? { position: "absolute", left: 0, right: 0, top: "100%", marginTop: 4, maxHeight: 280 }}
        >
          {rows.length > 0 && (
            <div className="taginput-menu-list">
              {rows.map((r, i) => (
                <button
                  key={r.name}
                  id={`${listId}-${i}`}
                  data-row={i}
                  role="option"
                  aria-selected={i === highlight}
                  tabIndex={-1}
                  style={i === highlight ? { background: "var(--accent-soft)" } : undefined}
                  // keep focus in the input so typing continues after a click
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => { setHighlight(i); setNavigated(true); }}
                  onClick={() => choose(r.name)}
                >
                  {r.alias && <span className="text-fg-subtle">{r.alias} →</span>}
                  {r.name} {r.count != null && <span className="text-fg-subtle ml-auto">{r.count}</span>}
                </button>
              ))}
            </div>
          )}
          {showSemantic && (
            <div className={`taginput-semantic-footer${rows.length > 0 ? " divided" : ""}`}>
              <button
                id={`${listId}-${rows.length}`}
                data-row={rows.length}
                role="option"
                aria-selected={highlight === rows.length}
                tabIndex={-1}
                style={highlight === rows.length ? { background: "var(--accent-soft)" } : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => { setHighlight(rows.length); setNavigated(true); }}
                onClick={commitSemantic}
              >
                <span className="shrink-0 text-fg-muted" aria-hidden="true">⌕</span>
                <span className="min-w-0 truncate">Semantic: &lsquo;{rawTrimmed}&rsquo;</span>
                <kbd className="ctx-hint">⇧↵</kbd>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
