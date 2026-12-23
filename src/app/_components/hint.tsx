"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "refr/app/_components/icon";

/** Small ⓘ next to a heading; shows on hover (title) AND taps open a clamped popover for touch screens. */
export function Hint({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const popW = Math.min(280, window.innerWidth - 24);
    const left = Math.max(12, Math.min(r.left + r.width / 2 - popW / 2, window.innerWidth - popW - 12));
    const popH = popRef.current?.offsetHeight ?? 80;
    const below = r.bottom + 8 + popH <= window.innerHeight - 12;
    setPos({ left, top: below ? r.bottom + 8 : Math.max(12, r.top - popH - 8) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!btnRef.current?.contains(t) && !popRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="hint"
        title={text}
        aria-label={text}
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        <Icon name="info" size={14} />
      </button>
      {open && (
        <div
          ref={popRef}
          role="tooltip"
          className="hint-popover"
          style={pos ? { left: pos.left, top: pos.top } : { visibility: "hidden" }}
          onClick={(e) => e.stopPropagation()}
        >
          {text}
        </div>
      )}
    </>
  );
}
