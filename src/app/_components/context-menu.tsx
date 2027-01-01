"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { NARROW_MEDIA_QUERY, useMediaQuery } from "refr/lib/media-query";

export type MenuItem =
  | { label: string; onClick: () => void; danger?: boolean; hint?: string; disabled?: boolean }
  | { label: string; submenu: MenuItem[]; hint?: string; disabled?: boolean }
  | { label: string; disabled: true; hint?: string }
  | "sep";

type SubAnchor = {
  menuLeft: number;
  menuRight: number;
  triggerTop: number;
};

export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const panelsRef = useRef<Set<HTMLElement>>(new Set());
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const isPhone = useMediaQuery(NARROW_MEDIA_QUERY);

  const registerPanel = useCallback((el: HTMLElement | null, prev?: HTMLElement | null) => {
    if (prev) panelsRef.current.delete(prev);
    if (el) panelsRef.current.add(el);
  }, []);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    rootRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);

  useEffect(() => {
    const close = () => onCloseRef.current();
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node;
      for (const panel of panelsRef.current) {
        if (panel.contains(t)) return;
      }
      close();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    // defer: React can flush this effect while the opening contextmenu/click event is
    // still bubbling — adding listeners synchronously would close the menu instantly.
    const t = setTimeout(() => {
      if (!isPhone) {
        window.addEventListener("pointerdown", onPointerDown, true);
        window.addEventListener("click", close);
      }
      window.addEventListener("contextmenu", close, true);
      window.addEventListener("keydown", onKey);
      window.addEventListener("blur", close);
    }, 0);
    return () => {
      clearTimeout(t);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("click", close);
      window.removeEventListener("contextmenu", close, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
    };
  }, [isPhone]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { e.stopPropagation(); onClose(); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : (index + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  if (isPhone) {
    return (
      <div className="ctxsheet-bg" onClick={onClose}>
        <div
          ref={rootRef}
          className="ctxsheet"
          role="dialog"
          aria-modal="true"
          aria-label="Actions"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleKeyDown}
        >
          <div className="ctxsheet-list">
            <SheetMenuList items={items} onClose={onClose} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <DesktopMenuPanel
      items={items}
      depth={0}
      initialPos={{ x, y }}
      rootRef={rootRef}
      registerPanel={registerPanel}
      onClose={onClose}
      onKeyDown={handleKeyDown}
    />
  );
}

function SheetMenuList({ items, onClose }: { items: MenuItem[]; onClose: () => void }) {
  const [sub, setSub] = useState<number | null>(null);
  return (
    <>
      {items.map((item, i) => {
        if (item === "sep") return <hr key={i} />;
        if ("submenu" in item) {
          const open = !item.disabled && sub === i;
          return (
            <div key={i} className="ctxsheet-group">
              <button
                type="button"
                disabled={item.disabled}
                aria-expanded={open}
                onClick={() => { if (!item.disabled) setSub(open ? null : i); }}
              >
                <span>{item.label}</span>
                <span className="ml-auto text-fg-subtle">{open ? "▾" : "▸"}</span>
              </button>
              {open && (
                <div className="ctxsheet-sub">
                  <SheetMenuList items={item.submenu} onClose={onClose} />
                </div>
              )}
            </div>
          );
        }
        return (
          <button
            key={i}
            type="button"
            disabled={item.disabled}
            style={"danger" in item && item.danger ? { color: "var(--danger)" } : undefined}
            onClick={() => { if (!item.disabled && "onClick" in item) { item.onClick(); onClose(); } }}
          >
            <span>{item.label}</span>
          </button>
        );
      })}
    </>
  );
}

function DesktopMenuPanel({
  items,
  depth,
  initialPos,
  anchor,
  rootRef,
  registerPanel,
  onClose,
  onKeyDown,
}: {
  items: MenuItem[];
  depth: number;
  initialPos: { x: number; y: number };
  anchor?: SubAnchor;
  rootRef?: React.RefObject<HTMLDivElement | null>;
  registerPanel: (el: HTMLElement | null, prev?: HTMLElement | null) => void;
  onClose: () => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState(initialPos);
  const [sub, setSub] = useState<number | null>(null);
  const [subAnchor, setSubAnchor] = useState<SubAnchor | null>(null);

  const setRef = useCallback((el: HTMLDivElement | null) => {
    const prev = panelRef.current;
    panelRef.current = el;
    if (rootRef) rootRef.current = el;
    registerPanel(el, prev);
  }, [registerPanel, rootRef]);

  useEffect(() => () => registerPanel(null, panelRef.current), [registerPanel]);

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let nx: number;
    let ny: number;
    if (anchor) {
      const fitsRight = anchor.menuRight + r.width <= window.innerWidth - 8;
      const preferredX = fitsRight ? anchor.menuRight : anchor.menuLeft - r.width;
      nx = Math.max(8, Math.min(preferredX, window.innerWidth - r.width - 8));
      ny = Math.max(8, Math.min(anchor.triggerTop - 4, window.innerHeight - r.height - 8));
    } else {
      nx = Math.max(8, Math.min(initialPos.x, window.innerWidth - r.width - 8));
      ny = Math.max(8, Math.min(initialPos.y, window.innerHeight - r.height - 8));
    }
    setPos((prev) => (prev.x === nx && prev.y === ny ? prev : { x: nx, y: ny }));
  }, [anchor, initialPos.x, initialPos.y, items.length]);

  const openSubItem = sub !== null ? items[sub] : undefined;
  const openDesktopSub = (index: number, trigger: HTMLElement) => {
    const r = trigger.getBoundingClientRect();
    const menuRect = panelRef.current?.getBoundingClientRect();
    const menuLeft = menuRect ? menuRect.left : pos.x;
    const menuRight = menuRect ? menuRect.right : r.right;
    setSub(index);
    setSubAnchor({ menuLeft, menuRight, triggerTop: r.top });
  };

  return (
    <>
      <div
        ref={setRef}
        className="ctxmenu"
        aria-label={depth === 0 ? "Actions" : undefined}
        style={{ left: pos.x, top: pos.y, zIndex: 100 + depth }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        {items.map((item, i) => {
          if (item === "sep") return <hr key={i} />;
          if ("submenu" in item) {
            return (
              <div
                key={i}
                className="relative"
                onMouseEnter={(e) => {
                  if (item.disabled) setSub(null);
                  else openDesktopSub(i, e.currentTarget);
                }}
              >
                <button
                  type="button"
                  disabled={item.disabled}
                  aria-expanded={!item.disabled && sub === i}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (item.disabled) return;
                    if (sub === i) setSub(null);
                    else openDesktopSub(i, e.currentTarget);
                  }}
                >
                  <span>{item.label}</span>
                  {item.hint && <kbd className="ctx-hint">{item.hint}</kbd>}
                  <span className={item.hint ? undefined : "ml-auto"}>▸</span>
                </button>
              </div>
            );
          }
          return (
            <button
              key={i}
              type="button"
              disabled={item.disabled}
              style={"danger" in item && item.danger ? { color: "var(--danger)" } : undefined}
              onMouseEnter={() => setSub(null)}
              onClick={() => { if (!item.disabled && "onClick" in item) { item.onClick(); onClose(); } }}
            >
              <span>{item.label}</span>
              {item.hint && <kbd className="ctx-hint">{item.hint}</kbd>}
            </button>
          );
        })}
      </div>
      {openSubItem && openSubItem !== "sep" && "submenu" in openSubItem && !openSubItem.disabled && subAnchor && (
        <DesktopMenuPanel
          key={sub}
          items={openSubItem.submenu}
          depth={depth + 1}
          initialPos={{
            x: subAnchor.menuRight + 200 <= window.innerWidth - 8 ? subAnchor.menuRight : subAnchor.menuLeft - 200,
            y: subAnchor.triggerTop - 4,
          }}
          anchor={subAnchor}
          registerPanel={registerPanel}
          onClose={onClose}
          onKeyDown={onKeyDown}
        />
      )}
    </>
  );
}
