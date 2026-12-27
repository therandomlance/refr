"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { usePathname } from "next/navigation";
import { usePersistentBoolean } from "refr/lib/persistent-state";
import { PHONE_MAX_WIDTH } from "refr/lib/media-query";
import { Icon } from "./icon";

/** Compact 28×28 header button for creating a root folder in a sidebar tree. */
export function NewFolderButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      className="rail-btn sidepanel-icon-btn"
      title="New folder"
      aria-label="New folder"
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name="folder-plus" size={16} />
    </button>
  );
}

/** Collapsible left sidebar. Collapsed = slim expand strip.
 *  ponytail: on phone screens (<=640px) the open state is a fixed drawer with a backdrop;
 *  on tablet and desktop it stays open in-flow. State persists independently for each app section. */
export function SidePanel({
  head,
  title,
  actions,
  children,
}: {
  head?: React.ReactNode;
  title?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  const page = usePathname().split("/")[1] ?? "browse";
  const resolvedHead = head ?? (
    <>
      {title && <h2 className="truncate text-[13px] font-semibold">{title}</h2>}
      {actions && <div className="sidepanel-head-actions">{actions}</div>}
    </>
  );
  return <PageSidePanel key={page} page={page} head={resolvedHead}>{children}</PageSidePanel>;
}

function PageSidePanel({ page, head, children }: { page: string; head: React.ReactNode; children: React.ReactNode }) {
  const [open, setOpen] = usePersistentBoolean(`refr:sidepanel:${page}:open`, () =>
    typeof window === "undefined" || window.innerWidth > PHONE_MAX_WIDTH,
  );
  const widthKey = `refr:sidepanel:${page}:width`;
  const [width, setWidth] = useState(240);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const resize = (value: number) => {
    const next = Math.max(180, Math.min(600, value));
    setWidth(next);
    try { localStorage.setItem(widthKey, String(next)); } catch { /* storage unavailable */ }
  };
  useEffect(() => {
    try {
      const stored = Number(localStorage.getItem(widthKey));
      if (Number.isFinite(stored) && stored >= 180 && stored <= 600) setWidth(stored);
    } catch { /* storage unavailable */ }
  }, [widthKey]);
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && window.innerWidth <= PHONE_MAX_WIDTH) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);
  if (!open) {
    return (
      <div
        className="sidepanel-collapsed flex w-9 flex-none flex-col items-center pt-4"
      >
        <button
          type="button"
          className="rail-btn sidepanel-icon-btn"
          title="Show sidebar"
          aria-label="Show sidebar"
          onClick={() => setOpen(true)}
        >
          <Icon name="right" />
        </button>
      </div>
    );
  }
  return (
    <>
      <div className="sidepanel-backdrop" onClick={() => setOpen(false)} />
      <aside
        className="sidepanel sidepanel-surface flex min-h-0 flex-none"
        style={{ "--sidebar-width": `${width}px` } as CSSProperties}
        onClick={(e) => {
          if (typeof window !== "undefined" && window.innerWidth <= PHONE_MAX_WIDTH) {
            const target = e.target as HTMLElement;
            if (target.closest("[data-close-drawer='true']") && !target.closest(".caret, .tree-actions")) {
              setOpen(false);
            }
          }
        }}
      >
        <div className="scroll-thin flex min-w-0 flex-1 flex-col overflow-y-auto">
          <div className="flex items-center justify-between gap-2 px-4 pt-5 pb-3">
            <div className="flex min-w-0 flex-1 items-center justify-between gap-2">{head}</div>
            <button
              type="button"
              className="rail-btn sidepanel-icon-btn"
              title="Hide sidebar"
              aria-label="Hide sidebar"
              onClick={() => setOpen(false)}
            >
              <Icon name="left" />
            </button>
          </div>
          {children}
        </div>
        <div
          className="sidepanel-resize"
          role="separator"
          tabIndex={0}
          aria-label="Resize sidebar"
          aria-orientation="vertical"
          aria-valuemin={180}
          aria-valuemax={600}
          aria-valuenow={width}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX, width };
          }}
          onPointerMove={(e) => {
            if (drag.current) resize(drag.current.width + e.clientX - drag.current.x);
          }}
          onPointerUp={(e) => {
            drag.current = null;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
          }}
          onLostPointerCapture={() => { drag.current = null; }}
          onPointerCancel={() => { drag.current = null; }}
          onKeyDown={(e) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
            e.preventDefault();
            resize(e.key === "Home" ? 180 : e.key === "End" ? 600 : width + (e.key === "ArrowLeft" ? -10 : 10));
          }}
        />
      </aside>
    </>
  );
}
