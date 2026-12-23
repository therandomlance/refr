"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { NARROW_MEDIA_QUERY, useMediaQuery } from "refr/lib/media-query";

type MobileChromeContextValue = {
  hidden: boolean;
  reportScroll: (scrollTop: number, clientHeight: number, scrollHeight: number) => void;
  setPinned: (id: string, pinned: boolean) => void;
  reset: () => void;
};

const MobileChromeContext = createContext<MobileChromeContextValue>({
  hidden: false,
  reportScroll: () => undefined,
  setPinned: () => undefined,
  reset: () => undefined,
});

export const useMobileChrome = () => useContext(MobileChromeContext);

/**
 * Coordinates mobile scroll-away top chrome (page header, gallery toolbar,
 * floating sidebar toggle) across all pages without causing layout reflows.
 *
 * On `<= 960px`, pages with a non-inset `<header class="page-header">` have
 * their header + optional `.gallery-toolbar` measured into `--mobile-header-h`
 * and `--mobile-chrome-h` CSS variables so the scroll area can pad cleanly
 * beneath them while the top bar translates smoothly off-screen on scroll-down
 * and slides back on scroll-up.
 */
export function MobileChromeProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isNarrow = useMediaQuery(NARROW_MEDIA_QUERY);
  const [hidden, setHidden] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const pinnedIds = useRef(new Set<string>());
  const lastTop = useRef(0);
  const accum = useRef(0);
  const lastDir = useRef<1 | -1 | 0>(0);

  const reset = useCallback(() => {
    lastTop.current = 0;
    accum.current = 0;
    lastDir.current = 0;
    setHidden(false);
  }, []);

  useEffect(() => {
    reset();
  }, [pathname, isNarrow, reset]);

  const setPinned = useCallback((id: string, pinned: boolean) => {
    if (pinned) {
      pinnedIds.current.add(id);
      setHidden(false);
    } else {
      pinnedIds.current.delete(id);
    }
  }, []);

  const reportScroll = useCallback(
    (scrollTop: number, clientHeight: number, scrollHeight: number) => {
      if (!isNarrow) return;
      const top = Math.max(0, scrollTop);
      const dy = top - lastTop.current;
      lastTop.current = top;

      // Keep top chrome visible near the top, when pinned (active selection /
      // focused input / open popover), or when an input inside the chrome has focus.
      const focusedInChrome = Boolean(
        document.activeElement?.closest(".page-header, .gallery-toolbar"),
      );
      if (top <= 16 || pinnedIds.current.size > 0 || focusedInChrome) {
        accum.current = 0;
        lastDir.current = 0;
        setHidden(false);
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
        setHidden(true);
        accum.current = 0;
      } else if (dir === -1 && accum.current >= 16) {
        setHidden(false);
        accum.current = 0;
      }
    },
    [isNarrow],
  );

  // Measure the active page's top header + gallery toolbar on mobile so the
  // overlaid top chrome never overlaps the top of scroll content.
  useEffect(() => {
    const root = contentRef.current;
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
        root.style.setProperty("--mobile-header-h", "0px");
        root.style.setProperty("--mobile-chrome-h", "0px");
        return;
      }
      const header = main.querySelector<HTMLElement>(":scope > .page-header:not(.page-header-inset)");
      const toolbar = main.querySelector<HTMLElement>(".gallery-toolbar");
      const hh = header ? Math.ceil(header.getBoundingClientRect().height) : 0;
      const th = toolbar ? Math.ceil(toolbar.getBoundingClientRect().height) : 0;
      root.style.setProperty("--mobile-header-h", `${hh}px`);
      root.style.setProperty("--mobile-chrome-h", `${hh + th}px`);
    };

    const reobserve = () => {
      ro?.disconnect();
      ro = new ResizeObserver(measure);
      const main = root.querySelector<HTMLElement>("main");
      if (main && main.dataset.chromeStatic === undefined) {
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
        setHidden(false);
      }
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [isNarrow]);

  const value = useMemo(
    () => ({ hidden: isNarrow && hidden, reportScroll, setPinned, reset }),
    [isNarrow, hidden, reportScroll, setPinned, reset],
  );

  return (
    <MobileChromeContext.Provider value={value}>
      <div
        ref={contentRef}
        className="app-content flex min-h-0 min-w-0 flex-1 flex-col"
        data-chrome-hidden={isNarrow && hidden ? "true" : undefined}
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
