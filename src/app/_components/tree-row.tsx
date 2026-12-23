"use client";

import { useEffect, useRef } from "react";
import { Icon } from "./icon";

export type DropState = "before" | "after" | "inside" | null;

/**
 * Shared row primitive for every sidebar tree and pinned navigation row
 * (Browse, Search, Boards, Queue, Palettes). Keeps chevron icons, spacing,
 * click targets, tooltips, count pills, action buttons, and drag/drop visuals
 * identical across the entire app.
 */
export function TreeRow({
  name,
  label,
  tooltip,
  selected = false,
  expandable = false,
  expanded = false,
  onToggle,
  onSelect,
  leading,
  muted = false,
  count,
  onContext,
  draggable,
  dragging = false,
  dropState = null,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
  scrollSelectedIntoView = true,
  closeMobileDrawer = false,
}: {
  /** Plain-text label used for tooltips and ARIA labels. */
  name: string;
  /** Optional rich label content (defaults to `name`). */
  label?: React.ReactNode;
  tooltip?: string;
  selected?: boolean;
  expandable?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
  onSelect: () => void;
  leading?: React.ReactNode;
  muted?: boolean;
  count?: number;
  onContext?: (x: number, y: number) => void;
  draggable?: boolean;
  dragging?: boolean;
  dropState?: DropState;
  onDragStart?: (e: React.DragEvent) => void;
  onDragEnd?: (e: React.DragEvent) => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDragLeave?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
  scrollSelectedIntoView?: boolean;
  /** When true, tapping this row inside a mobile SidePanel drawer auto-closes the drawer. */
  closeMobileDrawer?: boolean;
}) {
  const rowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollSelectedIntoView && selected && rowRef.current) {
      rowRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [scrollSelectedIntoView, selected]);

  const dropClass = dropState ? ` drop-${dropState}` : "";

  return (
    <div
      ref={rowRef}
      className={`trow${selected ? " sel" : ""}${dragging ? " is-dragging" : ""}${dropClass}`}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        onSelect();
      }}
      onContextMenu={(e) => {
        if (!onContext) return;
        e.preventDefault();
        e.stopPropagation();
        onContext(e.clientX, e.clientY);
      }}
    >
      <button
        type="button"
        className="caret"
        aria-label={expandable ? `${expanded ? "Collapse" : "Expand"} ${name}` : undefined}
        aria-expanded={expandable ? expanded : undefined}
        disabled={!expandable}
        onClick={(e) => {
          e.stopPropagation();
          if (expandable) onToggle?.();
        }}
      >
        {expandable ? <Icon name={expanded ? "down" : "right"} size={14} /> : null}
      </button>
      <button
        type="button"
        className="tree-select"
        data-close-drawer={closeMobileDrawer ? "true" : undefined}
        title={tooltip ?? name}
        aria-current={selected ? "true" : undefined}
        onClick={onSelect}
      >
        {leading}
        <span className={`min-w-0 truncate${muted ? " text-fg-muted" : ""}`}>
          {label ?? name}
        </span>
      </button>
      {count !== undefined && <span className="count">{count}</span>}
      {onContext && (
        <button
          type="button"
          className="tree-actions"
          aria-label={`Actions for ${name}`}
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onContext(r.left, r.bottom);
          }}
        >
          <Icon name="more" size={16} />
        </button>
      )}
    </div>
  );
}
