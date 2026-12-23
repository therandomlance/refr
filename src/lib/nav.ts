import type { IconName } from "refr/app/_components/icon";

export const NAV_PAGE_IDS = [
  "search",
  "browse",
  "queue",
  "boards",
  "sessions",
  "palettes",
  "duplicates",
  "settings",
] as const;

export type NavPageId = (typeof NAV_PAGE_IDS)[number];

export type NavPageDef = {
  id: NavPageId;
  href: string;
  label: string;
  icon: IconName;
  /** Settings stays visible so the user can always restore hidden pages. */
  alwaysVisible?: boolean;
};

export const NAV_PAGES: readonly NavPageDef[] = [
  { id: "search", href: "/search", label: "Search", icon: "search" },
  { id: "browse", href: "/browse", label: "Browse", icon: "folder" },
  { id: "queue", href: "/queue", label: "Queue", icon: "queue" },
  { id: "boards", href: "/boards", label: "Boards", icon: "board" },
  { id: "sessions", href: "/sessions", label: "Sessions", icon: "clock" },
  { id: "palettes", href: "/palettes", label: "Palettes", icon: "palette" },
  { id: "duplicates", href: "/duplicates", label: "Duplicates", icon: "duplicate" },
  { id: "settings", href: "/settings", label: "Settings", icon: "settings", alwaysVisible: true },
];

const BY_ID = new Map<NavPageId, NavPageDef>(NAV_PAGES.map((p) => [p.id, p]));
const VALID_IDS = new Set<string>(NAV_PAGE_IDS);

export type NavConfig = {
  order: NavPageId[];
  hidden: NavPageId[];
};

export const DEFAULT_NAV_CONFIG: NavConfig = {
  order: [...NAV_PAGE_IDS],
  hidden: [],
};

/** Ensure `order` contains every page exactly once and `hidden` never hides alwaysVisible pages. */
export function normalizeNavConfig(raw?: { order?: readonly string[]; hidden?: readonly string[] } | null): NavConfig {
  const seen = new Set<NavPageId>();
  const order: NavPageId[] = [];
  for (const id of raw?.order ?? []) {
    if (VALID_IDS.has(id) && !seen.has(id as NavPageId)) {
      seen.add(id as NavPageId);
      order.push(id as NavPageId);
    }
  }
  for (const id of NAV_PAGE_IDS) {
    if (!seen.has(id)) order.push(id);
  }

  const hiddenSeen = new Set<NavPageId>();
  const hidden: NavPageId[] = [];
  for (const id of raw?.hidden ?? []) {
    if (!VALID_IDS.has(id)) continue;
    const pageId = id as NavPageId;
    if (BY_ID.get(pageId)?.alwaysVisible || hiddenSeen.has(pageId)) continue;
    hiddenSeen.add(pageId);
    hidden.push(pageId);
  }

  return { order, hidden };
}

/** Ordered list of all pages with their visibility flag (for the Settings editor). */
export function resolveAllNavPages(nav?: Partial<NavConfig> | null): (NavPageDef & { hidden: boolean })[] {
  const normalized = normalizeNavConfig(nav);
  const hiddenSet = new Set(normalized.hidden);
  return normalized.order.map((id) => ({
    ...BY_ID.get(id)!,
    hidden: hiddenSet.has(id),
  }));
}

/** Ordered list of visible pages for the navigation rail / mobile bottom bar. */
export function resolveVisibleNavPages(nav?: Partial<NavConfig> | null): NavPageDef[] {
  return resolveAllNavPages(nav).filter((p) => !p.hidden);
}

/** First visible page href (used for the `/` redirect). */
export function firstVisibleNavHref(nav?: Partial<NavConfig> | null): string {
  return resolveVisibleNavPages(nav)[0]?.href ?? "/search";
}

export function reorderNavPage(order: readonly NavPageId[], from: number, to: number): NavPageId[] {
  if (from === to || from < 0 || to < 0 || from >= order.length || to >= order.length) return [...order];
  const next = [...order];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}
