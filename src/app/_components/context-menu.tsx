"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { NARROW_MEDIA_QUERY, useMediaQuery } from "refr/lib/media-query";

export type MenuItem =
  | { label: string; onClick: () => void; danger?: boolean; hint?: string }
  | { label: string; submenu: { label: string; onClick: () => void }[]; hint?: string }
  | "sep";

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
  const ref = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const isPhone = useMediaQuery(NARROW_MEDIA_QUERY);
  const [sub, setSub] = useState<number | null>(null);
  const [subPos, setSubPos] = useState<{ x: number; y: number } | null>(null);
  const [pos, setPos] = useState({ x, y });

  useLayoutEffect(() => {
    if (isPhone) return;
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      x: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)),
    });
  }, [x, y, isPhone]);

  useLayoutEffect(() => {
    if (isPhone || sub === null || !subRef.current || !subPos) return;
    const r = subRef.current.getBoundingClientRect();
    const nx = Math.max(8, Math.min(subPos.x, window.innerWidth - r.width - 8));
    const ny = Math.max(8, Math.min(subPos.y, window.innerHeight - r.height - 8));
    if (nx !== subPos.x || ny !== subPos.y) setSubPos({ x: nx, y: ny });
  }, [isPhone, sub, subPos]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector("button")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);

  useEffect(() => {
    const close = () => onCloseRef.current();
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !subRef.current?.contains(t)) close();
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
          ref={ref}
          className="ctxsheet"
          role="dialog"
          aria-modal="true"
          aria-label="Actions"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleKeyDown}
        >
          <div className="ctxsheet-list">
            {items.map((item, i) => {
              if (item === "sep") return <hr key={i} />;
              if ("submenu" in item) {
                const open = sub === i;
                return (
                  <div key={i} className="ctxsheet-group">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setSub(open ? null : i)}
                    >
                      <span>{item.label}</span>
                      <span className="ml-auto text-fg-subtle">{open ? "▾" : "▸"}</span>
                    </button>
                    {open && (
                      <div className="ctxsheet-sub">
                        {item.submenu.map((s, j) => (
                          <button key={j} type="button" onClick={() => { s.onClick(); onClose(); }}>
                            {s.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              }
              return (
                <button
                  key={i}
                  type="button"
                  style={item.danger ? { color: "var(--danger)" } : undefined}
                  onClick={() => { item.onClick(); onClose(); }}
                >
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  const openSubItem = sub !== null ? items[sub] : undefined;
  const openDesktopSub = (index: number, trigger: HTMLElement) => {
    const r = trigger.getBoundingClientRect();
    const menuRect = ref.current?.getBoundingClientRect();
    const flipLeft = (menuRect ? menuRect.left : pos.x) > window.innerWidth / 2;
    const approxWidth = 200;
    const sx = flipLeft ? (menuRect ? menuRect.left : r.left) - approxWidth : (menuRect ? menuRect.right : r.right);
    setSub(index);
    setSubPos({ x: sx, y: r.top - 4 });
  };

  return (
    <>
      <div
        ref={ref}
        className="ctxmenu"
        aria-label="Actions"
        style={{ left: pos.x, top: pos.y }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {items.map((item, i) => {
          if (item === "sep") return <hr key={i} />;
          if ("submenu" in item) {
            return (
              <div
                key={i}
                className="relative"
                onMouseEnter={(e) => openDesktopSub(i, e.currentTarget)}
              >
                <button
                  aria-expanded={sub === i}
                  onClick={(e) => {
                    e.stopPropagation();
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
              style={item.danger ? { color: "var(--danger)" } : undefined}
              onMouseEnter={() => setSub(null)}
              onClick={() => { item.onClick(); onClose(); }}
            >
              <span>{item.label}</span>
              {item.hint && <kbd className="ctx-hint">{item.hint}</kbd>}
            </button>
          );
        })}
      </div>
      {openSubItem && openSubItem !== "sep" && "submenu" in openSubItem && subPos && (
        <div
          ref={subRef}
          className="ctxmenu"
          style={{ left: subPos.x, top: subPos.y, zIndex: 101 }}
          onClick={(e) => e.stopPropagation()}
        >
          {openSubItem.submenu.map((s, j) => (
            <button key={j} onClick={() => { s.onClick(); onClose(); }}>{s.label}</button>
          ))}
        </div>
      )}
    </>
  );
}
