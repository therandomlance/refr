"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { api } from "refr/trpc/react";
import { BrandMark, Icon, type IconName } from "./icon";

type RailItem = { href: string; label: string; icon: IconName; primary?: boolean };

const items: RailItem[] = [
  { href: "/search", label: "Search", icon: "search", primary: true },
  { href: "/browse", label: "Browse", icon: "folder", primary: true },
  { href: "/queue", label: "Queue", icon: "queue", primary: true },
  { href: "/boards", label: "Boards", icon: "board", primary: true },
  { href: "/sessions", label: "Sessions", icon: "clock" },
  { href: "/palettes", label: "Palettes", icon: "palette" },
  { href: "/duplicates", label: "Duplicates", icon: "duplicate" },
  { href: "/settings", label: "Settings", icon: "settings" },
];

const secondaryItems = items.filter((it) => !it.primary);

export function Rail() {
  const pathname = usePathname();
  const router = useRouter();
  const authed = api.auth.status.useQuery();
  const [moreOpen, setMoreOpen] = useState(false);

  const secondaryActive = secondaryItems.some((it) => pathname.startsWith(it.href));

  useEffect(() => {
    setMoreOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  const logout = async () => {
    setMoreOpen(false);
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  };

  return (
    <>
      <nav className="rail" aria-label="Main">
        <div className="logo"><BrandMark /></div>
        {items.map((it) => {
          const active = pathname.startsWith(it.href);
          return (
            <Link
              key={it.href}
              href={it.href}
              className={`rail-btn ${active ? "active" : ""} ${it.primary ? "" : "rail-secondary"}`}
              data-label={it.label}
              aria-label={it.label}
              aria-current={active ? "page" : undefined}
            >
              <Icon name={it.icon} size={21} />
              <span className="rail-mobile-label" aria-hidden="true">{it.label}</span>
            </Link>
          );
        })}
        <button
          type="button"
          className={`rail-btn rail-more-btn ${secondaryActive || moreOpen ? "active" : ""}`}
          aria-label="More navigation"
          aria-expanded={moreOpen}
          aria-haspopup="dialog"
          onClick={() => setMoreOpen((v) => !v)}
        >
          <Icon name="more" size={21} />
          <span className="rail-mobile-label" aria-hidden="true">More</span>
        </button>
        <div className="rail-spacer flex-1" />
        {authed.data && !authed.data.open && (
          <button
            type="button"
            className="rail-btn rail-secondary"
            data-label="Log out"
            aria-label="Log out"
            onClick={() => void logout()}
          >
            <Icon name="logout" size={20} />
          </button>
        )}
      </nav>

      {moreOpen && (
        <div className="rail-more-backdrop" onClick={() => setMoreOpen(false)}>
          <div
            className="rail-more-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="More navigation"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rail-more-grid">
              {secondaryItems.map((it) => {
                const active = pathname.startsWith(it.href);
                return (
                  <Link
                    key={it.href}
                    href={it.href}
                    className={`rail-more-item ${active ? "active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => setMoreOpen(false)}
                  >
                    <Icon name={it.icon} size={20} />
                    <span>{it.label}</span>
                  </Link>
                );
              })}
              {authed.data && !authed.data.open && (
                <button type="button" className="rail-more-item text-danger" onClick={() => void logout()}>
                  <Icon name="logout" size={20} />
                  <span>Log out</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
