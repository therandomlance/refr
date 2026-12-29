"use client";

import { useEffect, useRef } from "react";
import {
  isTypingTarget,
  matchSuggestionShortcut,
  overlayOpen,
  resolveTileKeyTarget,
} from "refr/lib/keyboard";

const SUGGESTION_ATTR = "data-suggestion-id";

/**
 * Hover / Tab-focus `a` (accept) and `d` (deny) hotkeys for standalone suggestion
 * tile lists (Browse tag suggestion strip, Boards suggestions pane).
 *
 * Listens in the capture phase so hovering or focusing a suggestion tile takes
 * precedence over page-level shortcuts (e.g. Boards' `a` arrow-tool toggle)
 * without interfering when no suggestion tile is targeted.
 */
export function useSuggestionHotkeys({
  enabled,
  itemIds,
  onAccept,
  onDeny,
  isPending,
}: {
  enabled: boolean;
  itemIds: string[];
  onAccept: (fileId: string) => void;
  onDeny: (fileId: string) => void;
  isPending?: (fileId: string) => boolean;
}) {
  const containerRef = useRef<HTMLElement | null>(null);
  const hoverAt = useRef(0);
  const focusAt = useRef(0);
  const tabAt = useRef(0);
  const tabFocused = useRef<string | null>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const pendingFocusId = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const onTab = (e: KeyboardEvent) => { if (e.key === "Tab") tabAt.current = performance.now(); };
    const onPointerDown = () => { tabFocused.current = null; };
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType !== "touch") lastPointer.current = { x: e.clientX, y: e.clientY };
    };
    const clearPointer = () => { lastPointer.current = null; };
    window.addEventListener("keydown", onTab, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("blur", clearPointer);
    document.documentElement.addEventListener("pointerleave", clearPointer);
    return () => {
      window.removeEventListener("keydown", onTab, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("blur", clearPointer);
      document.documentElement.removeEventListener("pointerleave", clearPointer);
    };
  }, [enabled]);

  // Restore focus to the surviving neighbor after accepting/denying a Tab-focused tile.
  useEffect(() => {
    const nextId = pendingFocusId.current;
    if (!nextId) return;
    const container = containerRef.current;
    if (!container) return;
    const tile = [...container.querySelectorAll<HTMLElement>(`[${SUGGESTION_ATTR}]`)].find(
      (el) => el.getAttribute(SUGGESTION_ATTR) === nextId,
    );
    pendingFocusId.current = null;
    if (!tile) return;
    const btn = tile.querySelector<HTMLElement>(".tile-open") ?? tile;
    tabFocused.current = nextId;
    focusAt.current = performance.now();
    btn.focus({ preventScroll: true });
  }, [itemIds]);

  const handlerRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  handlerRef.current = (e) => {
    if (isTypingTarget(e.target) || overlayOpen()) return;
    const action = matchSuggestionShortcut(e);
    if (!action) return;
    const container = containerRef.current;
    if (!container) return;
    const target = resolveTileKeyTarget(container, SUGGESTION_ATTR, {
      hoverContainer: container,
      lastPointer: lastPointer.current,
      tabFocusedId: tabFocused.current,
      hoverAt: hoverAt.current,
      focusAt: focusAt.current,
    });
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat || isPending?.(target.id)) return;
    if (target.source === "focus") {
      const idx = itemIds.indexOf(target.id);
      pendingFocusId.current = idx >= 0 ? (itemIds[idx + 1] ?? itemIds[idx - 1] ?? null) : null;
    } else {
      pendingFocusId.current = null;
    }
    if (action === "accept") onAccept(target.id);
    else onDeny(target.id);
  };

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => handlerRef.current(e);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [enabled]);

  const tileProps = (fileId: string) => ({
    [SUGGESTION_ATTR]: fileId,
    onPointerEnter: (e: React.PointerEvent) => {
      if (e.pointerType !== "touch") {
        hoverAt.current = performance.now();
        lastPointer.current = { x: e.clientX, y: e.clientY };
      }
    },
    onFocus: () => {
      const now = performance.now();
      // Preserve programmatic neighbor focus restored after a Tab-triggered accept/deny.
      if (now - tabAt.current < 100) tabFocused.current = fileId;
      else if (tabFocused.current !== fileId) tabFocused.current = null;
      focusAt.current = now;
    },
  });

  return { containerRef, tileProps };
}
