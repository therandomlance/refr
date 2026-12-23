"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { NARROW_MEDIA_QUERY, useMediaQuery } from "refr/lib/media-query";

type MobileChromeContextValue = {
  hidden: boolean;
  immersive: boolean;
  reportScroll: (scrollTop: number, clientHeight: number, scrollHeight: number) => void;
  setPinned: (id: string, pinned: boolean) => void;
  setImmersive: (active: boolean) => void;
  reset: () => void;
};

const MobileChromeContext = createContext<MobileChromeContextValue>({
  hidden: false,
  immersive: false,
  reportScroll: () => undefined,
  setPinned: () => undefined,
  setImmersive: () => undefined,
  reset: () => undefined,
});

export const useMobileChrome = () => useContext(MobileChromeContext);

/**
 * Coordinates mobile scroll-away chrome (page header, gallery toolbar, floating
 * sidebar toggle, and floating bottom nav bar) plus immersive tap-to-hide mode
 * (used by Boards) without causing layout reflows.
 */
export function MobileChromeProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isNarrow = useMediaQuery(NARROW_MEDIA_QUERY);
  const [scrollHidden, setScrollHidden] = useState(false);
  const [immersive, setImmersiveState] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const pinnedIds = useRef(new Set<string>());
  const lastTop = useRef(0);
  const accum = useRef(0);
  const lastDir = useRef<1 | -1 | 0>(0);

  const reset = useCallback(() => {
    lastTop.current = 0;
    accum.current = 0;
    lastDir.current = 0;
    setScrollHidden(false);
    setImmersiveState(false);
  }, []);

  useEffect(() => {
    reset();
  }, [pathname, isNarrow, reset]);

  const setPinned = useCallback((id: string, pinned: boolean) => {
    if (pinned) {
      pinnedIds.current.add(id);
      setScrollHidden(false);
    } else {
      pinnedIds.current.delete(id);
    }
  }, []);

  const setImmersive = useCallback((active: boolean) => {
    setImmersiveState(active);
  }, []);

  const reportScroll = useCallback(
    (scrollTop: number, clientHeight: number, scrollHeight: number) => {
      if (!isNarrow) return;
      const top = Math.max(0, scrollTop);
      const dy = top - lastTop.current;
      lastTop.current = top;

      // Keep chrome visible near the top, when pinned (active selection /
      // focused input / open popover), or when an input inside the chrome has focus.
      const focusedInChrome = Boolean(
        document.activeElement?.closest(".page-header, .gallery-toolbar"),
      );
      if (top <= 16 || pinnedIds.current.size > 0 || focusedInChrome) {
        accum.current = 0;
        lastDir.current = 0;
        setScrollHidden(false);
        return;
      }

      // Ignore elastic overscroll / bottom bounce so reaching the end doesn't flicker.
      const nearBottom = scrollHeight > clientHeight + 32 && top + clientHeight >= scrollHeight - 12;
      if (dy === 0 || (nearBottom && dy < 0)) return;

      const dir: 1 | -1 = dy > 0 ? 1 : -1;
      if (dir !== lastDir.current) {
        accum.current = 0;
        lastDir.current = dir;
      }
      accum.current += Math.abs(dy);

      if (dir === 1 && top > 48 && accum.current >= 24) {
        setScrollHidden(true);
        accum.current = 0;
      } else if (dir === -1 && accum.current >= 16) {
        setScrollHidden(false);
        accum.current = 0;
      }
    },
    [isNarrow],
  );

  // Measure the active page's top header + gallery toolbar on mobile so the
  // overlaid top chrome never overlaps the top of scroll content or leaves a seam.
  useEffect(() => {
    const root = shellRef.current;
    if (!root) return;
    if (!isNarrow) {
      root.style.removeProperty("--mobile-header-h");
      root.style.removeProperty("--mobile-chrome-h");
      return;
    }

    let ro: ResizeObserver | null = null;
    const measure = () => {
      const main = root.querySelector<HTMLElement>("main");
      if (!main || main.dataset.chromeStatic !== undefined) {
        const staticHeader = main?.querySelector<HTMLElement>(".page-header:not(.page-header-inset)");
        const sh = staticHeader ? Math.floor(staticHeader.getBoundingClientRect().height) : 0;
        root.style.setProperty("--mobile-header-h", `${sh}px`);
        root.style.setProperty("--mobile-chrome-h", "0px");
        return;
      }
      const header = main.querySelector<HTMLElement>(":scope > .page-header:not(.page-header-inset)");
      const toolbar = main.querySelector<HTMLElement>(".gallery-toolbar");
      const rawH = header ? header.getBoundingClientRect().height : 0;
      const rawT = toolbar ? toolbar.getBoundingClientRect().height : 0;
      // Floor header height so the toolbar overlaps by <=1px instead of leaving a transparent slit.
      const hh = Math.floor(rawH);
      const total = Math.ceil(rawH + rawT);
      root.style.setProperty("--mobile-header-h", `${hh}px`);
      root.style.setProperty("--mobile-chrome-h", `${total}px`);
    };

    const reobserve = () => {
      ro?.disconnect();
      ro = new ResizeObserver(measure);
      const main = root.querySelector<HTMLElement>("main");
      if (main) {
        const header = main.querySelector<HTMLElement>(":scope > .page-header:not(.page-header-inset)");
        const toolbar = main.querySelector<HTMLElement>(".gallery-toolbar");
        if (header) ro.observe(header);
        if (toolbar) ro.observe(toolbar);
      }
      measure();
    };

    reobserve();
    const mo = new MutationObserver(reobserve);
    mo.observe(root, { childList: true, subtree: true });
    return () => {
      mo.disconnect();
      ro?.disconnect();
    };
  }, [isNarrow, pathname]);

  // Also reveal top chrome when focus enters any input inside it on mobile.
  useEffect(() => {
    if (!isNarrow) return;
    const onFocusIn = (e: FocusEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".page-header, .gallery-toolbar")) {
        setScrollHidden(false);
      }
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [isNarrow]);

  const hidden = isNarrow && (scrollHidden || immersive);

  const value = useMemo(
    () => ({ hidden, immersive: isNarrow && immersive, reportScroll, setPinned, setImmersive, reset }),
    [hidden, isNarrow, immersive, reportScroll, setPinned, setImmersive, reset],
  );

  return (
    <MobileChromeContext.Provider value={value}>
      <div
        ref={shellRef}
        className="app-shell flex h-dvh overflow-hidden"
        data-chrome-hidden={hidden ? "true" : undefined}
        data-immersive={isNarrow && immersive ? "true" : undefined}
      >
        {children}
      </div>
    </MobileChromeContext.Provider>
  );
}

/** Attach scroll-away chrome reporting to any scrollable container ref. */
export function useScrollChrome(ref: React.RefObject<HTMLElement | null>) {
  const { reportScroll } = useMobileChrome();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => reportScroll(el.scrollTop, el.clientHeight, el.scrollHeight);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [ref, reportScroll]);
}
