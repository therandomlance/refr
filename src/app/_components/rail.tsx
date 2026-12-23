"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { api } from "refr/trpc/react";
import { resolveVisibleNavPages, type NavConfig } from "refr/lib/nav";
import { useMobileChrome } from "./mobile-chrome";
import { BrandMark, Icon } from "./icon";

export function Rail({ initialNav }: { initialNav?: NavConfig }) {
  const pathname = usePathname();
  const router = useRouter();
  const authed = api.auth.status.useQuery();
  const settings = api.settings.get.useQuery();
  const mobileChrome = useMobileChrome();
  const [moreOpen, setMoreOpen] = useState(false);

  const navConfig = settings.data?.nav ?? initialNav;
  const visibleItems = useMemo(() => resolveVisibleNavPages(navConfig), [navConfig]);
  const showLogout = Boolean(authed.data && !authed.data.open);

  // On phones, show up to 5 items directly if there's no overflow/logout; otherwise
  // show the first 4 visible pages in the bottom bar + a More sheet for the rest.
  const hasMoreSheet = visibleItems.length > 5 || (visibleItems.length > 4 && showLogout) || (visibleItems.length <= 4 && showLogout);
  const primaryCount = hasMoreSheet ? 4 : visibleItems.length;
  const primarySet = useMemo(() => new Set(visibleItems.slice(0, primaryCount).map((it) => it.id)), [visibleItems, primaryCount]);
  const secondaryItems = useMemo(() => visibleItems.slice(primaryCount), [visibleItems, primaryCount]);

  const secondaryActive = secondaryItems.some((it) => pathname.startsWith(it.href));

  useEffect(() => {
    setMoreOpen(false);
  }, [pathname]);

  useEffect(() => {
    mobileChrome.setPinned("rail-more", moreOpen);
    return () => mobileChrome.setPinned("rail-more", false);
  }, [mobileChrome, moreOpen]);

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
        {visibleItems.map((it) => {
          const active = pathname.startsWith(it.href);
          const isPrimary = primarySet.has(it.id);
          return (
            <Link
              key={it.href}
              href={it.href}
              className={`rail-btn ${active ? "active" : ""} ${isPrimary ? "" : "rail-secondary"}`}
              data-label={it.label}
              aria-label={it.label}
              aria-current={active ? "page" : undefined}
            >
              <Icon name={it.icon} size={21} />
              <span className="rail-mobile-label" aria-hidden="true">{it.label}</span>
            </Link>
          );
        })}
        {hasMoreSheet && (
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
        )}
        <div className="rail-spacer flex-1" />
        {showLogout && (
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
              {showLogout && (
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
