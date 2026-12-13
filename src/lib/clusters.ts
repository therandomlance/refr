import { z } from "zod";
import { tagLabel } from "refr/lib/tagging";

/** Sentinel clusterId used to browse embedded images that don't belong to any visual group. */
export const UNCLUSTERED_ID = -1;

export const clusterStrictnessSchema = z.enum(["broad", "balanced", "tight"]);
export type ClusterStrictness = z.infer<typeof clusterStrictnessSchema>;

export const clusterTagStatSchema = z.object({
  tag: z.string(),
  count: z.number().int().nonnegative(),
  share: z.number().min(0).max(1),
});
export type ClusterTagStat = z.infer<typeof clusterTagStatSchema>;

export type VisualGroupLabelSource = "manual" | "propagated" | "auto" | "none";

export type VisualGroupNode = {
  id: number;
  level: number;
  parentId: number | null;
  size: number;
  /** Group display label (manual, propagated, or auto-detected from tags), or "" when untitled. */
  label: string;
  labelSource: VisualGroupLabelSource;
  /** Present when `labelSource === "propagated"`. */
  propagatedFrom?: { id: number; score: number };
  topTags: ClusterTagStat[];
  previewIds: string[];
  childIds: number[];
};

export type SimilarVisualGroup = {
  id: number;
  label: string;
  labelSource: VisualGroupLabelSource;
  size: number;
  previewIds: string[];
  score: number;
};

export const visualClusterMetaSchema = z.object({
  model: z.string(),
  strictness: clusterStrictnessSchema.default("balanced"),
  builtAt: z.number(),
  durationMs: z.number().nonnegative(),
  totalFiles: z.number().int().nonnegative(),
  clusteredFiles: z.number().int().nonnegative(),
  unclusteredCount: z.number().int().nonnegative(),
  unclusteredPreviewIds: z.array(z.string()).default([]),
  groupCount: z.number().int().nonnegative(),
  rootCount: z.number().int().nonnegative(),
  levelCount: z.number().int().nonnegative(),
});
export type VisualClusterMeta = z.infer<typeof visualClusterMetaSchema>;

export type VisualGroupSummary = {
  built: boolean;
  model: string | null;
  strictness: ClusterStrictness;
  builtAt: number | null;
  durationMs: number;
  totalFiles: number;
  clusteredFiles: number;
  unclusteredCount: number;
  unclusteredPreviewIds: string[];
  groupCount: number;
  rootCount: number;
  levelCount: number;
  currentModel: string;
  currentModelEmbedded: number;
  staleCount: number;
  staleModel: boolean;
  staleStrictness: boolean;
};

export type VisualGroupJobStatus = {
  running: boolean;
  stage: string | null;
  percent: number;
  message: string | null;
  startedAt: number | null;
  error: string | null;
  lastCompletedAt: number | null;
};

export type VisualGroupFacet = {
  id: number;
  label: string;
  matchCount: number;
  totalSize: number;
  previewIds: string[];
  topTags: ClusterTagStat[];
};

export type AdHocVisualGroup = {
  id: number;
  label: string;
  size: number;
  topTags: ClusterTagStat[];
  previewIds: string[];
  fileIds: string[];
};

export type AdHocRegroupResult = {
  groups: AdHocVisualGroup[];
  unclusteredIds: string[];
  totalFiles: number;
  truncated: boolean;
};

/** Shorten a group's auto-detected tag label (which may join 1–2 tags with " · ")
 *  the same way media-grid thumbnails shorten hierarchical tags. */
export function shortenClusterTagLabel(label: string): string {
  return label
    .split(" · ")
    .map((part) => tagLabel(part.trim()))
    .filter(Boolean)
    .join(" · ");
}

/** True when a group's visible label was assigned automatically (from tags or nearby-group propagation). */
export function isAutoVisualGroupLabel(source: VisualGroupLabelSource | undefined): boolean {
  return source === "auto" || source === "propagated";
}

/** Human-friendly display title for a visual group (never shows numeric jargon). */
export function visualGroupTitle(
  label: string,
  fallback = "Untitled group",
  source?: VisualGroupLabelSource,
): string {
  const trimmed = label.trim();
  if (!trimmed) return fallback;
  if (source === "manual" || source === "propagated") return trimmed;
  return shortenClusterTagLabel(trimmed) || fallback;
}

export function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const m = Math.floor(secs / 60);
  const s = Math.round(secs % 60);
  return `${m}m ${s}s`;
}

export function formatRelativeAge(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}
