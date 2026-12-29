import { normalizeHex } from "./palette-colors";

/** Metadata keyword names (§9.3) — surfaced in the search autocomplete.
 *  Their SQL lives in KEYWORDS (src/server/services/search.ts); keep this
 *  list and that registry's keys in sync. Unknown → literal tag.
 *  Keywords win over a same-named tag, so anything a user might plausibly use
 *  as a tag (`portrait`, `video`…) is namespaced. */
export const KEYWORD_NAMES = [
  "tagged:yes",
  "tagged:no",
  "filetype:image",
  "filetype:video",
  "wallpaper:any",
  "wallpaper:16:9",
  "wallpaper:16:10",
  "wallpaper:21:9",
  "orient:landscape",
  "orient:portrait",
  "orient:square",
  "fav",
  "is:duplicate",
  "has:note",
  "has:source",
] as const;

/** Namespaces whose keywords collapse into one fill row in the autocomplete
 *  (like `path:`): the members are listed only once the prefix is typed/tabbed in. */
export const KEYWORD_GROUPS = [
  "tagged:",
  "filetype:",
  "wallpaper:",
  "orient:",
  "is:",
  "has:",
] as const;

/** Hidden near-duplicates (FileMeta.duplicateOf) are left out of every query
 *  unless it carries this keyword. */
export const DUPLICATE_KEYWORD = "is:duplicate";

/** Prefixes of the value-carrying keywords, offered as fill rows in the search
 *  autocomplete (picking one fills the input; the user types the value). */
export const KEYWORD_HINTS = ["w>", "h>", "tags=", "added:", "date:", "taken:", "source:", "color:"] as const;

export type CompareOp = ">" | "<" | ">=" | "<=" | "=";

/** Supported specific extensions for `filetype:<ext>` searches (in addition to
 *  `filetype:image` and `filetype:video` in KEYWORD_NAMES). */
export const FILETYPE_EXTENSIONS = [
  "jpg", "jpeg", "png", "gif", "webp", "avif", "bmp", "tiff", "tif", "svg",
  "mp4", "webm", "mkv", "mov", "avi",
] as const;

const FILETYPE_EXTENSION_SET = new Set<string>(FILETYPE_EXTENSIONS);

const FILETYPE_GROUPS: Record<string, readonly string[]> = {
  jpg: ["jpg", "jpeg"],
  jpeg: ["jpg", "jpeg"],
  tiff: ["tiff", "tif"],
  tif: ["tiff", "tif"],
};

/** Canonical extension label for autocomplete/grouping (`jpeg` → `jpg`, `tif` → `tiff`). */
export function canonicalFiletypeExt(ext: string): string {
  const low = ext.toLowerCase();
  if (low === "jpeg") return "jpg";
  if (low === "tif") return "tiff";
  return low;
}

/** Extensions matched by `filetype:<ext>`. Non-exact `jpg`/`jpeg` and `tiff`/`tif`
 *  match both spellings; `=filetype:<ext>` matches only the literal extension. */
export function expandFiletypeExt(ext: string, exact = false): readonly string[] {
  const low = ext.toLowerCase();
  if (exact) return [low];
  return FILETYPE_GROUPS[low] ?? [low];
}

export type ValueKeyword =
  | { kind: "dim"; field: "width" | "height"; op: CompareOp; n: number }
  | { kind: "tags"; op: CompareOp; n: number }
  /** added within the last N days */
  | { kind: "added"; days: number }
  /** file date (mtime) within [from, to) — local calendar year / month / day */
  | { kind: "date"; from: Date; to: Date }
  /** EXIF date taken within [from, to) */
  | { kind: "taken"; from: Date; to: Date }
  /** source URL contains the text (case-insensitive) */
  | { kind: "source"; text: string }
  /** perceptual OKLab color or multi-color palette match (`color:#e05a47` or `color:#c1,#c2,...`) */
  | { kind: "color"; colors: string[] }
  /** specific file extension (`filetype:gif`, `filetype:png`, `filetype:mp4`, …) */
  | { kind: "filetype"; ext: string };

const UNIT_DAYS = { d: 1, w: 7, m: 30, y: 365 } as const;

/** Parse `color:#rrggbb` or `color:#c1,#c2,...` into normalized `#rrggbb` list (1..10). */
export function parseColorKeyword(tag: string): string[] | null {
  if (!tag.toLowerCase().startsWith("color:")) return null;
  const raw = tag.slice(6).trim();
  if (!raw) return null;
  const parts = raw.split(",").map((p) => normalizeHex(p)).filter((p): p is string => p !== null);
  if (parts.length === 0 || parts.length !== raw.split(",").length || parts.length > 10) return null;
  return [...new Set(parts)];
}

/**
 * Parse a value keyword: `w>2000`, `h<=1080`, `tags=0`, `added:7d` (d/w/m/y),
 * `date:2024`, `date:2024-03`, `date:2024-03-15`, `color:#e05a47`. Null when `tag` isn't one, in
 * which case it's an ordinary tag. Client-safe — TagInput uses it to keep a
 * typed keyword literal instead of offering a semantic fallback.
 */
export function parseValueKeyword(tag: string): ValueKeyword | null {
  let m = /^(w|h|tags)(>=|<=|>|<|=)(\d+)$/.exec(tag);
  if (m) {
    const op = m[2] as CompareOp;
    const n = Number(m[3]);
    return m[1] === "tags" ? { kind: "tags", op, n } : { kind: "dim", field: m[1] === "w" ? "width" : "height", op, n };
  }
  m = /^added:(\d+)([dwmy])$/.exec(tag);
  if (m) return { kind: "added", days: Number(m[1]) * UNIT_DAYS[m[2] as keyof typeof UNIT_DAYS] };
  m = /^filetype:([a-z0-9]+)$/i.exec(tag);
  if (m) {
    const ext = m[1]!.toLowerCase();
    if (FILETYPE_EXTENSION_SET.has(ext)) return { kind: "filetype", ext };
  }
  const colors = parseColorKeyword(tag);
  if (colors) return { kind: "color", colors };
  m = /^source:(.+)$/s.exec(tag);
  if (m) return { kind: "source", text: m[1]! };
  const dm = /^(?<kind>date|taken):(?<y>\d{4})(?:-(?<mo>\d{1,2})(?:-(?<d>\d{1,2}))?)?$/.exec(tag)?.groups;
  if (dm) {
    const kind = dm.kind as "date" | "taken";
    const y = Number(dm.y);
    const mo = dm.mo ? Number(dm.mo) - 1 : null;
    const d = dm.d ? Number(dm.d) : null;
    if (mo !== null && (mo < 0 || mo > 11)) return null;
    if (d !== null && (d < 1 || d > 31)) return null;
    const from = new Date(y, mo ?? 0, d ?? 1);
    const to = d !== null ? new Date(y, mo!, d + 1) : mo !== null ? new Date(y, mo + 1, 1) : new Date(y + 1, 0, 1);
    return { kind, from, to };
  }
  return null;
}
