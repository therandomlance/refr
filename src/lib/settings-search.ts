import type { IconName } from "refr/app/_components/icon";

export type SettingsSectionId =
  | "libraries"
  | "timeline"
  | "stats"
  | "tags"
  | "appearance"
  | "navigation"
  | "workflow"
  | "ml"
  | "security"
  | "backup";

export type SettingsGroupLabel = "Catalog" | "Organization" | "Interface" | "System";

export type SettingsSectionMeta = {
  id: SettingsSectionId;
  group: SettingsGroupLabel;
  label: string;
  title: string;
  icon: IconName;
  /** Static text fragments appearing on this page (headings, labels, hints, options, buttons) so search finds any setting. */
  searchableText: readonly string[];
};

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    id: "libraries",
    group: "Catalog",
    label: "Libraries & scan",
    title: "Libraries & scanning",
    icon: "folder",
    searchableText: [
      "Library paths",
      "Libraries are read-only. Removing a path keeps its files in the database until they vanish or you purge.",
      "Add library path",
      "alias",
      "Scanning",
      "Nightly scan",
      "Scan now",
      "Background activity",
      "Scan",
      "Thumbnails",
      "Color index",
      "ML sidecar",
      "Embeddings",
      "Visual groups",
      "Idle",
    ],
  },
  {
    id: "timeline",
    group: "Catalog",
    label: "Timeline",
    title: "Timeline",
    icon: "clock",
    searchableText: [
      "Excluded folders",
      "A whole library (its alias or root path) or any folder inside one. A file stays on the timeline if it also has a copy outside every excluded folder.",
      "Excluded tags",
      "Files carrying one of these tags, or a tag beneath it, stay off the timeline. Tag aliases are followed.",
      "No excluded tags.",
      "Exclude tag",
    ],
  },
  {
    id: "stats",
    group: "Catalog",
    label: "Stats",
    title: "Stats",
    icon: "chart",
    searchableText: [
      "Total media",
      "images",
      "videos",
      "paths",
      "duplicate copies",
      "Tagged coverage",
      "untagged",
      "tags / file",
      "Curated metadata",
      "favorites",
      "notes",
      "sources",
      "hidden dups",
      "Libraries & media",
      "Formats",
      "JPG",
      "PNG",
      "WebP",
      "Video",
      "GIF",
      "Top tags",
      "Tag rules",
      "Unique tags",
      "Tag links",
      "Implications",
      "Aliases",
      "Exclusivity",
      "Implied tag",
      "Rules",
      "Tagged files",
      "Folder matches",
      "Storage & workspace",
      "Database",
      "Thumbnail cache",
      "Database backups",
      "ML model & neighbor graph",
      "Workspace",
      "Boards",
      "Palettes",
      "Queues",
      "Searches",
      "Sessions",
      "Archive timeline",
    ],
  },
  {
    id: "tags",
    group: "Organization",
    label: "Tag rules",
    title: "Tag rules",
    icon: "tag",
    searchableText: [
      "Implications",
      "Aliases",
      "Exclusivity",
      "Mutually exclusive sets",
      "New set",
      "Soft",
      "Hard",
      "Implied tag",
      "Target tag",
      "Triggers",
      "Shorthands",
      "Folders",
      "Tags",
      "Apply to existing files",
      "When a file gets any trigger tag (or a tag beneath it), or is scanned inside a trigger folder (or a subfolder), it also gets the implied tag, transitively.",
      "Typing a shorthand while tagging or searching swaps it for the target tag. Also works as a prefix.",
      "Tags in a set (and their subtags) won't be suggested together. Hard rules also overwrite conflicting tags on manual add; soft rules allow both.",
    ],
  },
  {
    id: "appearance",
    group: "Interface",
    label: "Appearance",
    title: "Appearance",
    icon: "palette",
    searchableText: [
      "Theme, accent & density",
      "Theme",
      "obsidian",
      "midnight",
      "dusk",
      "fog",
      "paper",
      "Accent",
      "blue",
      "violet",
      "rose",
      "amber",
      "lime",
      "teal",
      "cyan",
      "mono",
      "Density",
      "compact",
      "comfortable",
      "spacious",
      "Gallery defaults",
      "Default thumbnail size",
      "Small",
      "Medium",
      "Large",
      "Default thumbnail layout",
      "Rows (full)",
      "Columns (full)",
      "Square (cropped)",
      "Animated video thumbnails",
      "Play a short looping preview when hovering over video and GIF tiles in the gallery. Generated on the fly without saving extra files to disk.",
      "Show tags on thumbnails",
      "Show expanded tag panel when hovering thumbnail tags",
      "Hidden thumbnail tags",
      "These tags and their children are hidden from thumbnail badges, but still appear in the hover panel.",
      "Hide tag from thumbnails",
      "Skip confirmation when removing tags",
    ],
  },
  {
    id: "navigation",
    group: "Interface",
    label: "Navigation",
    title: "Navigation",
    icon: "sliders",
    searchableText: [
      "Tab order",
      "Reorder pages in the sidebar and mobile bar, or hide pages you don’t use. On mobile, the first four visible pages appear in the bottom bar.",
      "Reset to default",
      "Browse",
      "Search",
      "Boards",
      "Queue",
      "Palettes",
      "Sessions",
      "Duplicates",
      "Settings",
      "Hide page",
      "Show page",
      "Move up",
      "Move down",
    ],
  },
  {
    id: "workflow",
    group: "Interface",
    label: "Send-to & sessions",
    title: "Send-to & sessions",
    icon: "send",
    searchableText: [
      "Send-to destinations",
      "Existing filenames are skipped, never overwritten or renamed.",
      "Add destination",
      "Save",
      "alias",
      "Sessions",
      "Session history per template",
    ],
  },
  {
    id: "ml",
    group: "System",
    label: "CLIP",
    title: "Semantic Search, Suggestions, and Grouping (CLIP)",
    icon: "sparkles",
    searchableText: [
      "CLIP model",
      "Enable semantic features (downloads several GB on first run)",
      "Status",
      "Device",
      "Model",
      "Embedding model",
      "Embedded",
      "Suggestions",
      "Suggestion model",
      "Neighbor graph",
      "Suggestion mode",
      "Balanced (local similarity)",
      "Deep discovery (neighbor graph)",
      "Train suggestions with hard exclusivity rules",
      "Uses hard tag exclusivity rules as negative training signals for the suggestion models. Disabling this still hides conflicting tags from suggestion results.",
      "Blacklisted tags",
      "Blacklisted tags won't be recommended on images, won't show the suggestion strip in the tag browser, and won't return results in suggest: searches.",
      "Blacklist tag",
      "Tag & children",
      "Tag only",
      "No blacklisted tags.",
      "Visual Grouping",
      "Visual groups",
      "Strictness",
      "Broad — include more images per group",
      "Balanced",
      "Tight — cleaner groups, more unclustered",
      "Refresh visual groups after nightly scan",
      "Maintenance",
      "Re-embed all",
      "Drops all embeddings and regenerates them in the background. Required after changing models.",
      "Rebuild visual groups",
      "Build visual groups",
      "Recomputes visual groups and refreshes the neighbor graph from current embeddings",
    ],
  },
  {
    id: "security",
    group: "System",
    label: "Security",
    title: "Security",
    icon: "shield",
    searchableText: [
      "Password",
      "Current password",
      "New password",
      "Change password",
      "Set password",
      "Clear password",
    ],
  },
  {
    id: "backup",
    group: "System",
    label: "Backup & maintenance",
    title: "Backup & maintenance",
    icon: "database",
    searchableText: [
      "Backup",
      "Tags and notes",
      "Tags, favorites, sources and notes live only in the database. Export them as a .jsonl file; importing merges a file back in (matched by content, then path) and only ever adds.",
      "Export tags (json)",
      "Import tags (json)",
      "Database snapshots",
      "Snapshot the database after each nightly scan",
      "Keep the newest",
      "snapshots",
      "Back up now",
      "Maintenance",
      "Purge vanished files",
      "files have no existing paths",
      "Remove images outside libraries",
      "images have no path in a current library",
      "Clear orphaned thumbnails",
      "Deletes cached thumbnails with no matching image",
      "Rebuild thumbnails",
      "Re-reads photo orientation/dimensions and regenerates all thumbnails",
      "Clear redundant parent tags",
      "Removes parent tags on images that already have a more specific child tag",
      "Clear hard exclusivity conflicts",
      "Removes conflicting tags on images that violate a hard mutual-exclusivity rule",
    ],
  },
];

const HASH_ALIASES: Record<string, SettingsSectionId> = {
  libraries: "libraries",
  scanning: "libraries",
  timeline: "timeline",
  stats: "stats",
  tags: "tags",
  workspace: "appearance",
  appearance: "appearance",
  navigation: "navigation",
  workflow: "workflow",
  "send-to": "workflow",
  sessions: "workflow",
  ml: "ml",
  clip: "ml",
  services: "ml",
  security: "security",
  password: "security",
  backup: "backup",
  maintenance: "backup",
};

export function resolveSettingsHash(rawHash: string): { section: SettingsSectionId; anchorId?: string } {
  const key = rawHash.replace(/^#/, "").trim().toLowerCase();
  if (!key) return { section: "libraries" };
  const section = HASH_ALIASES[key] ?? "libraries";
  const anchorId = key === "maintenance" || key === "sessions" ? key : undefined;
  return { section, anchorId };
}

export function normalizeSearchTerms(query: string): string[] {
  return [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type HighlightPart = { text: string; match: boolean };

/** Split a string into alternating plain and matched segments for inline highlighting. */
export function splitHighlightSegments(text: string, query: string): HighlightPart[] {
  const terms = normalizeSearchTerms(query);
  if (terms.length === 0 || !text) return [{ text, match: false }];
  // Match longer terms first so overlapping terms highlight the fuller phrase.
  const ordered = [...terms].sort((a, b) => b.length - a.length);
  const re = new RegExp(`(${ordered.map(escapeRegExp).join("|")})`, "gi");
  const parts: HighlightPart[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push({ text: text.slice(last, m.index), match: false });
    parts.push({ text: m[0], match: true });
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (last < text.length) parts.push({ text: text.slice(last), match: false });
  return parts.length > 0 ? parts : [{ text, match: false }];
}

export type SectionSearchMatch = {
  section: SettingsSectionMeta;
  /** Number of searchable static entries matching the query (0 when query is empty). */
  matchCount: number;
};

/** Filter settings sections by matching all whitespace-separated query terms across
 *  the section's group, label, title, description, and static content entries. */
export function filterSettingsSections(query: string): SectionSearchMatch[] {
  const terms = normalizeSearchTerms(query);
  if (terms.length === 0) {
    return SETTINGS_SECTIONS.map((section) => ({ section, matchCount: 0 }));
  }
  const results: SectionSearchMatch[] = [];
  for (const section of SETTINGS_SECTIONS) {
    const corpus = [section.group, section.label, section.title, ...section.searchableText];
    const combined = corpus.join("\n").toLowerCase();
    if (!terms.every((t) => combined.includes(t))) continue;
    let matchCount = 0;
    for (const entry of corpus) {
      const low = entry.toLowerCase();
      if (terms.some((t) => low.includes(t))) matchCount++;
    }
    results.push({ section, matchCount });
  }
  return results;
}
