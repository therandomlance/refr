import { z } from "zod";
import { DUPLICATE_KEYWORD, expandFiletypeExt, parseColorKeyword, parseValueKeyword, type KEYWORD_NAMES } from "refr/lib/keywords";
import { hexToOklab } from "refr/lib/color";
import { normalize } from "refr/lib/tag-names";
import { resolveAlias, type TagRules } from "refr/lib/tag-rules";
import { resolveAliasedPath } from "refr/lib/timeline";

/**
 * §9.1 token model + §9.2 grammar + §9.3 SQL translation.
 * Pure functions where possible (DB access injected) for testability.
 */

export const tokenSchema = z.object({
  kind: z.enum(["tag", "text", "similar", "cluster"]).default("tag"),
  tag: z.string(),
  negate: z.boolean().default(false),
  exact: z.boolean().default(false),
  or: z.boolean().default(false),
  wildcard: z.boolean().default(false),
});

export type Token = z.infer<typeof tokenSchema>;

export function isVectorToken(token: Token): boolean {
  return token.kind === "text" || token.kind === "similar" || (token.kind === "tag" && token.tag.startsWith("suggest:"));
}

export function makeToken(partial: Partial<Token> & { tag: string }): Token {
  return tokenSchema.parse({ wildcard: partial.tag.includes("*"), ...partial });
}

// ---------------------------------------------------------------- grammar

/** Display/pretty string form. Chips are the source of truth; ?q= carries JSON.
 *  Similar and visual-group chips (ID-based) are omitted — they aren't text-expressible. */
export function serializeQuery(tokens: Token[]): string {
  return tokens
    .filter((t) => t.kind !== "similar" && t.kind !== "cluster")
    .map((t) => {
      if (t.kind === "text") return `"${t.tag}"`;
      let s = "";
      if (t.negate) s += "-";
      if (t.or) s += "~";
      if (t.exact) s += "=";
      return s + t.tag;
    })
    .join(" ");
}

/** Parse the pretty form. Chips are canonical (§9.2) — URLs carry JSON; this
 *  parser exists for hand-typed/shareable strings. Space splits terms except
 *  inside quotes; unquoted multi-word tags can't be expressed (use chips). */
export function parseQuery(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const s = input.trim();
  while (i < s.length) {
    let negate = false, or = false, exact = false;
    let sawMod = true;
    while (sawMod) {
      sawMod = false;
      if (s[i] === "-") { negate = true; i++; sawMod = true; }
      if (s[i] === "~") { or = true; i++; sawMod = true; }
    }
    if (s[i] === "=") { exact = true; i++; }
    if (s[i] === '"') {
      const end = s.indexOf('"', i + 1);
      const value = s.slice(i + 1, end < 0 ? undefined : end);
      tokens.push(makeToken({ kind: "text", tag: value }));
      i = end < 0 ? s.length : end + 1;
      if (s[i] === " ") i++;
      continue;
    }
    let body = "";
    while (i < s.length && s[i] !== " ") body += s[i++]!;
    if (s[i] === " ") i++;
    if (body) tokens.push(makeToken({ tag: body, negate, or, exact }));
  }
  return tokens;
}

/** Build one token from a chip-input commit. When the commit came from an
 *  autocomplete row, `suggestion` is the atomic tag name — tag names may
 *  contain spaces, which the pretty parser would split, so build directly. */
export function commitToken(raw: string, suggestion?: string): Token | null {
  if (suggestion) {
    const mods = /^[-~=]*/.exec(raw)?.[0] ?? "";
    return makeToken({
      tag: suggestion,
      negate: mods.includes("-"),
      or: mods.includes("~"),
      exact: mods.includes("="),
    });
  }
  // typed text is one chip, spaces and all (multi-word tags, `path:My Folder`);
  // only a quoted semantic chip goes through the string grammar
  const s = raw.trim();
  const mods = /^[-~=]*/.exec(s)?.[0] ?? "";
  const body = s.slice(mods.length).trim();
  if (!body) return null;
  if (body.startsWith('"')) return parseQuery(s)[0] ?? null;
  return makeToken({
    tag: body,
    negate: mods.includes("-"),
    or: mods.includes("~"),
    exact: mods.includes("="),
  });
}

// ---------------------------------------------------------------- SQL

export const PAGE_SIZE = 200;

export type Sort = "date" | "name" | "size" | "random" | "similarity";

type Sql = { text: string; params: unknown[] };

export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => "\\" + c);
}

/** <tagCond> for one term against alias `t`. Returns SQL fragment + params. */
function tagCond(token: Token): Sql {
  if (token.wildcard) {
    const pattern = token.tag.split("*").map(escapeLike).join("%");
    return { text: `t.name LIKE ? ESCAPE '\\'`, params: [pattern] };
  }
  if (token.exact) {
    return { text: `t.name = ?`, params: [token.tag] };
  }
  return {
    text: `(t.name = ? OR t.name LIKE ? ESCAPE '\\')`,
    params: [token.tag, escapeLike(token.tag) + "/%"],
  };
}

function existsClause(cond: Sql, negate: boolean): Sql {
  if (negate) {
    return {
      text: `NOT EXISTS (SELECT 1 FROM FileTag ft JOIN Tag t ON t.id = ft.tagId WHERE ft.fileId = f.id AND ${cond.text})`,
      params: cond.params,
    };
  }
  return {
    text: `f.id IN (SELECT ft.fileId FROM FileTag ft JOIN Tag t ON t.id = ft.tagId WHERE ${cond.text})`,
    params: cond.params,
  };
}

/** Files with a FilePath at `dir` itself (unless `self` is false) or beneath it.
 *  `directOnly` keeps only `dir`'s direct children. Byte-wise comparisons, so
 *  matching is case-sensitive like the filesystem (LIKE is not, for ASCII) and
 *  the range can use the FilePath.path index. "0" is the character after "/".
 *  Client-safe (pure SQL text), shared with fileQuery's folder/library filters. */
export function pathUnderSql(dir: string, opts: { directOnly?: boolean; self?: boolean; negate?: boolean } = {}): Sql {
  const cond = fpUnderSql(dir, opts);
  if (opts.negate) {
    return { text: `NOT EXISTS (SELECT 1 FROM FilePath fp WHERE fp.fileId = f.id AND ${cond.text})`, params: cond.params };
  }
  return { text: `f.id IN (SELECT fp.fileId FROM FilePath fp WHERE ${cond.text})`, params: cond.params };
}

/** The per-row condition behind `pathUnderSql`: FilePath `fp` is at/under `dir`. */
export function fpUnderSql(dir: string, opts: { directOnly?: boolean; self?: boolean } = {}): Sql {
  const base = dir.length > 1 ? dir.replace(/\/+$/, "") : dir;
  const lo = base + "/", hi = base + "0";
  const range = opts.directOnly
    ? `(fp.path >= ? AND fp.path < ? AND instr(substr(fp.path, length(?) + 1), '/') = 0)`
    : `(fp.path >= ? AND fp.path < ?)`;
  const params: unknown[] = opts.directOnly ? [lo, hi, lo] : [lo, hi];
  const self = opts.self ?? true;
  return {
    text: `(${self ? "fp.path = ? OR " : ""}${range})`,
    params: self ? [base, ...params] : params,
  };
}

/** `path:<dir>` keyword — files whose FilePath is <dir> or beneath it. Value-
 *  carrying, so handled before the zero-arg KEYWORDS registry. Negatable.
 *  `=path:` matches only the exact path or its direct children. Library aliases
 *  are resolved to real roots by `resolvePathAliases` before this runs. */
function pathClause(t: Token): Sql | null {
  if (t.wildcard || !t.tag.startsWith("path:")) return null;
  const p = t.tag.slice(5);
  if (!p) return null;
  return pathUnderSql(p, { directOnly: t.exact, negate: t.negate });
}

/** Rewrite `path:<alias>` and `path:<alias>/<sub>` tokens to their resolved
 *  library roots. Run once at the API boundary so tag-SQL, semantic filtering,
 *  and timelines all agree. Absolute paths (leading `/`) never match an alias. */
export function resolvePathAliases(
  tokens: Token[],
  aliases: Record<string, string>,
): Token[] {
  return tokens.map((t) => {
    if (t.kind !== "tag" || !t.tag.startsWith("path:")) return t;
    const resolved = resolveAliasedPath(t.tag.slice(5), aliases);
    return resolved === null ? t : { ...t, tag: "path:" + resolved };
  });
}


/** Rewrite tag chips (and `suggest:<tag>`) through the tag-rule aliases so a
 *  shorthand searches its target. Keywords, paths and wildcards are left alone. */
export function resolveTagAliases(tokens: Token[], rules: TagRules): Token[] {
  if (Object.keys(rules.aliases).length === 0) return tokens;
  const rewrite = (tag: string) => {
    const resolved = resolveAlias(rules, tag);
    return resolved === normalize(tag) ? tag : resolved;
  };
  return tokens.map((t) => {
    if (t.kind !== "tag" || t.wildcard || t.tag.startsWith("path:") || KEYWORDS[t.tag] || parseValueKeyword(t.tag)) return t;
    if (t.tag.startsWith("suggest:")) return { ...t, tag: "suggest:" + rewrite(t.tag.slice(8)) };
    return { ...t, tag: rewrite(t.tag) };
  });
}

/** Wallpaper-shaped images: at least 720 tall, aspect within a band (w/h).
 *  16:10 is 1.6, 16:9 is 1.778; "21:9" monitors are really 64:27 (2560×1080, 2.370) or
 *  43:18 (3440×1440, 2.389), so that band is centred on those, not 2.333. */
const WALLPAPER_BANDS = { "16:10": [1.56, 1.65], "16:9": [1.72, 1.84], "21:9": [2.3, 2.45] } as const;
function wallpaperSql(...bands: (keyof typeof WALLPAPER_BANDS)[]): Sql {
  const ratio = bands
    .map(() => `(f.width >= f.height * ? AND f.width <= f.height * ?)`)
    .join(" OR ");
  return {
    text: `(f.mediaType = 'image' AND f.height >= 720 AND (${ratio}))`,
    params: bands.flatMap((b) => [...WALLPAPER_BANDS[b]]),
  };
}

/** Metadata keywords (§9.3). Extensible: add a name to KEYWORD_NAMES (lib)
 *  and an entry here; unknown → literal tag. */
const KEYWORD_SQL: Record<(typeof KEYWORD_NAMES)[number], () => Sql> = {
  "tagged:yes": () => ({ text: `EXISTS (SELECT 1 FROM FileTag ft WHERE ft.fileId = f.id)`, params: [] }),
  "tagged:no": () => ({ text: `NOT EXISTS (SELECT 1 FROM FileTag ft WHERE ft.fileId = f.id)`, params: [] }),
  "filetype:image": () => ({ text: `f.mediaType = 'image'`, params: [] }),
  "filetype:video": () => ({ text: `f.mediaType = 'video'`, params: [] }),
  // bare `wallpaper` stays an ordinary tag
  "wallpaper:any": () => wallpaperSql("16:10", "16:9", "21:9"),
  "wallpaper:16:9": () => wallpaperSql("16:9"),
  "wallpaper:16:10": () => wallpaperSql("16:10"),
  "wallpaper:21:9": () => wallpaperSql("21:9"),
  // ±2% counts as square so 1000×1010 crops don't land in portrait
  "orient:landscape": () => ({ text: `f.width > f.height * 1.02`, params: [] }),
  "orient:portrait": () => ({ text: `f.height > f.width * 1.02`, params: [] }),
  "orient:square": () => ({ text: `f.width <= f.height * 1.02 AND f.height <= f.width * 1.02`, params: [] }),
  fav: () => ({ text: `f.id IN (SELECT m.fileId FROM FileMeta m WHERE m.favorite = 1)`, params: [] }),
  "has:note": () => ({ text: `EXISTS (SELECT 1 FROM FileMeta m WHERE m.fileId = f.id AND trim(coalesce(m.note, '')) <> '')`, params: [] }),
  "has:source": () => ({ text: `EXISTS (SELECT 1 FROM FileMeta m WHERE m.fileId = f.id AND trim(coalesce(m.source, '')) <> '')`, params: [] }),
  "is:duplicate": () => ({ text: `f.id IN (SELECT m.fileId FROM FileMeta m WHERE m.duplicateOf IS NOT NULL)`, params: [] }),
};

/** Excludes near-duplicates hidden by the duplicate finder (§ duplicates.ts).
 *  Uses NOT IN over the covering FileMeta(duplicateOf, fileId) index so SQLite
 *  materializes the (tiny) hidden set once instead of probing FileMeta per File row. */
export const VISIBLE_SQL: Sql = {
  text: `f.id NOT IN (SELECT m.fileId FROM FileMeta m WHERE m.duplicateOf IS NOT NULL)`,
  params: [],
};

/** AND `VISIBLE_SQL` onto a where clause (undefined = unrestricted). */
export function withVisible(where: Sql | undefined): Sql {
  if (!where) return VISIBLE_SQL;
  return { text: `(${where.text}) AND ${VISIBLE_SQL.text}`, params: [...where.params, ...VISIBLE_SQL.params] };
}

const COLOR_RADIUS_NORMAL = 0.16;
const COLOR_RADIUS_EXACT = 0.09;
const COLOR_RADIUS_PALETTE = 0.18;

function minPaletteMatches(n: number): number {
  return n <= 1 ? 1 : Math.min(n, Math.max(2, Math.ceil(n * 0.5)));
}

function oklabBoxCond(hex: string, radius: number): Sql {
  const lab = hexToOklab(hex);
  if (!lab) return { text: "1=0", params: [] };
  const r2 = radius * radius;
  return {
    text: `fc.l BETWEEN ? AND ? AND fc.a BETWEEN ? AND ? AND fc.b BETWEEN ? AND ? AND ((fc.l - ?) * (fc.l - ?) + (fc.a - ?) * (fc.a - ?) + (fc.b - ?) * (fc.b - ?)) <= ?`,
    params: [
      lab.l - radius, lab.l + radius,
      lab.a - radius, lab.a + radius,
      lab.b - radius, lab.b + radius,
      lab.l, lab.l, lab.a, lab.a, lab.b, lab.b,
      r2,
    ],
  };
}

function colorTokenClause(colors: string[], exact: boolean): Sql {
  if (colors.length === 1) {
    const r = exact ? COLOR_RADIUS_EXACT : COLOR_RADIUS_NORMAL;
    const cond = oklabBoxCond(colors[0]!, r);
    return {
      text: `EXISTS (SELECT 1 FROM FileColor fc WHERE fc.fileId = f.id AND ${cond.text})`,
      params: cond.params,
    };
  }
  // Single-pass scan over covering index FileColor(fileId, l, a, b, weight) in PK order:
  // avoids N-way UNION ALL + N temp B-tree GROUP BY sorts.
  const r = exact ? COLOR_RADIUS_EXACT : COLOR_RADIUS_PALETTE;
  const hitTerms: string[] = [];
  const params: unknown[] = [];
  for (const hex of colors) {
    const cond = oklabBoxCond(hex, r);
    hitTerms.push(`MAX(CASE WHEN ${cond.text} THEN 1 ELSE 0 END)`);
    params.push(...cond.params);
  }
  params.push(minPaletteMatches(colors.length));
  return {
    text: `f.id IN (SELECT fc.fileId FROM FileColor fc GROUP BY fc.fileId HAVING (${hitTerms.join(" + ")}) >= ?)`,
    params,
  };
}

export type ColorGroup = { colors: string[]; radius: number; minMatches: number };
export type ColorFilter = {
  /** Every group must match (AND). */
  andGroups: ColorGroup[];
  /** If non-empty, at least one group must match (OR). */
  orGroups: ColorGroup[];
  /** None of these groups may match (NOT). */
  notGroups: ColorGroup[];
};
export type ColorRank = { colors: string[]; radius: number; groups?: ColorGroup[]; filter?: ColorFilter };

function tokenToColorGroup(t: Token): ColorGroup | null {
  if (t.kind !== "tag" || t.wildcard) return null;
  const parsed = parseColorKeyword(t.tag);
  if (!parsed || parsed.length === 0) return null;
  const radius = t.exact ? COLOR_RADIUS_EXACT : parsed.length > 1 ? COLOR_RADIUS_PALETTE : COLOR_RADIUS_NORMAL;
  return { colors: parsed, radius, minMatches: minPaletteMatches(parsed.length) };
}

/** True when a token is a positive (non-negated) `color:` filter. */
export function isPositiveColorToken(t: Token): boolean {
  return t.kind === "tag" && !t.negate && !t.wildcard && parseColorKeyword(t.tag) !== null;
}

/** True when a token is a positive, non-OR (AND-conjunctive) `color:` filter. */
export function isPositiveAndColorToken(t: Token): boolean {
  return isPositiveColorToken(t) && !t.or;
}

/** Split tokens into an in-memory `ColorFilter` (AND, pure-color OR, and NOT color groups)
 *  plus the remaining non-color tokens. Mixed color+non-color OR groups stay in `rest`
 *  so SQL preserves exact OR semantics. Returns null when no color tokens can be extracted. */
export function extractColorFilter(tokens: Token[]): { filter: ColorFilter; rest: Token[] } | null {
  const filterTokens = tokens.filter((t) => t.kind === "tag" || t.kind === "cluster");
  const ors = filterTokens.filter((t) => !t.negate && t.or);
  const allOrsAreColor = ors.length > 0 && ors.every((t) => tokenToColorGroup(t) !== null);

  const andGroups: ColorGroup[] = [];
  const orGroups: ColorGroup[] = [];
  const notGroups: ColorGroup[] = [];
  const rest: Token[] = [];

  for (const t of tokens) {
    const g = tokenToColorGroup(t);
    if (!g) {
      rest.push(t);
      continue;
    }
    if (t.negate) {
      notGroups.push(g);
    } else if (t.or) {
      if (allOrsAreColor) orGroups.push(g);
      else rest.push(t);
    } else {
      andGroups.push(g);
    }
  }

  if (andGroups.length === 0 && orGroups.length === 0 && notGroups.length === 0) {
    return null;
  }
  return { filter: { andGroups, orGroups, notGroups }, rest };
}

/** Collect all positive `color:` chips into one color-ranking spec for `sort === "similarity"`. */
export function colorRankFromTokens(tokens: Token[]): ColorRank | undefined {
  const colorTokens = tokens.filter(isPositiveColorToken);
  if (colorTokens.length === 0) return undefined;
  const colors: string[] = [];
  const seen = new Set<string>();
  const groups: ColorGroup[] = [];
  let allExact = true;
  for (const t of colorTokens) {
    if (!t.exact) allExact = false;
    const parsed = parseColorKeyword(t.tag) ?? [];
    if (!t.or && parsed.length > 0) {
      const r = t.exact ? COLOR_RADIUS_EXACT : parsed.length > 1 ? COLOR_RADIUS_PALETTE : COLOR_RADIUS_NORMAL;
      groups.push({ colors: parsed, radius: r, minMatches: minPaletteMatches(parsed.length) });
    }
    for (const c of parsed) {
      if (!seen.has(c) && colors.length < 10) {
        seen.add(c);
        colors.push(c);
      }
    }
  }
  if (colors.length === 0) return undefined;
  const radius = allExact ? COLOR_RADIUS_EXACT : colors.length > 1 ? COLOR_RADIUS_PALETTE : COLOR_RADIUS_NORMAL;
  const extracted = extractColorFilter(tokens);
  return {
    colors,
    radius,
    ...(groups.length > 0 ? { groups } : {}),
    ...(extracted ? { filter: extracted.filter } : {}),
  };
}

function buildColorRankJoin(rank: ColorRank): Sql {
  const aggs: string[] = [];
  const cntTerms: string[] = [];
  const distTerms: string[] = [];
  const wTerms: string[] = [];
  const params: unknown[] = [];
  for (let i = 0; i < rank.colors.length; i++) {
    const hex = rank.colors[i]!;
    const lab = hexToOklab(hex)!;
    const cond = oklabBoxCond(hex, rank.radius);
    const distExpr = `((fc.l - ?) * (fc.l - ?) + (fc.a - ?) * (fc.a - ?) + (fc.b - ?) * (fc.b - ?))`;
    aggs.push(`MIN(CASE WHEN ${cond.text} THEN ${distExpr} END) AS d${i}`);
    params.push(...cond.params, lab.l, lab.l, lab.a, lab.a, lab.b, lab.b);
    aggs.push(`MAX(CASE WHEN ${cond.text} THEN fc.weight END) AS w${i}`);
    params.push(...cond.params);
    cntTerms.push(`(d${i} IS NOT NULL)`);
    distTerms.push(`COALESCE(d${i}, 0.0)`);
    wTerms.push(`COALESCE(w${i}, 0.0)`);
  }
  const cnt = `(${cntTerms.join(" + ")})`;
  const score = `(${cnt} * -1.0 + (${distTerms.join(" + ")}) / ${cnt} - (${wTerms.join(" + ")}) / ${cnt} * 0.02)`;
  return {
    text: `JOIN (SELECT agg.fileId, ${score} AS score FROM (SELECT fc.fileId, ${aggs.join(", ")} FROM FileColor fc GROUP BY fc.fileId) agg WHERE ${cnt} > 0) cr ON cr.fileId = f.id`,
    params,
  };
}

/** Value-carrying keywords (`w>2000`, `tags=0`, `added:7d`, `date:2024-03`, `color:#e05a47`) —
 *  grammar in parseValueKeyword (lib, client-safe). `=` exact tightens `color:` radius;
 *  negation is applied by the caller. Dates are epoch ms. */
function valueKeywordClause(t: Token): Sql | null {
  if (t.wildcard) return null;
  const k = parseValueKeyword(t.tag);
  if (!k) return null;
  switch (k.kind) {
    case "dim":
      // unknown dimensions never match either way round
      return { text: `(f.${k.field} IS NOT NULL AND f.${k.field} ${k.op} ?)`, params: [k.n] };
    case "tags":
      return { text: `(SELECT COUNT(*) FROM FileTag ft WHERE ft.fileId = f.id) ${k.op} ?`, params: [k.n] };
    case "added":
      return { text: `f.addedAt >= ?`, params: [Date.now() - k.days * 86_400_000] };
    case "date":
      return { text: `(f.mtime >= ? AND f.mtime < ?)`, params: [k.from.getTime(), k.to.getTime()] };
    case "taken":
      return {
        text: `f.id IN (SELECT m.fileId FROM FileMeta m WHERE m.takenAt >= ? AND m.takenAt < ?)`,
        params: [k.from.getTime(), k.to.getTime()],
      };
    case "source":
      return {
        text: `EXISTS (SELECT 1 FROM FileMeta m WHERE m.fileId = f.id AND m.source LIKE ? ESCAPE '\\')`,
        params: ["%" + escapeLike(k.text) + "%"],
      };
    case "color":
      return colorTokenClause(k.colors, t.exact);
    case "filetype": {
      const exts = expandFiletypeExt(k.ext, t.exact);
      const conds = exts.map(() => `lower(fp.path) LIKE ? ESCAPE '\\'`).join(" OR ");
      return {
        text: `EXISTS (SELECT 1 FROM FilePath fp WHERE fp.fileId = f.id AND (${conds}))`,
        params: exts.map((ext) => `%.${ext}`),
      };
    }
  }
}

export const KEYWORDS: Record<string, () => Sql> = KEYWORD_SQL;

function tokenClause(t: Token, model?: string): Sql {
  if (t.kind === "cluster") {
    if (t.tag === "unclustered" || t.tag === "-1") {
      const embedFilter = model
        ? `EXISTS (SELECT 1 FROM FileEmbedding fe WHERE fe.fileId = f.id AND fe.model = ?)`
        : `EXISTS (SELECT 1 FROM FileEmbedding fe WHERE fe.fileId = f.id)`;
      const base = `${embedFilter} AND NOT EXISTS (SELECT 1 FROM VisualClusterMember vcm WHERE vcm.fileId = f.id)`;
      return {
        text: t.negate ? `NOT (${base})` : `(${base})`,
        params: model ? [model] : [],
      };
    }
    const cid = /^\d+$/.test(t.tag) ? Number(t.tag) : NaN;
    if (!Number.isInteger(cid) || cid <= 0) {
      return { text: t.negate ? "1=1" : "1=0", params: [] };
    }
    if (t.negate) {
      return {
        text: `NOT EXISTS (SELECT 1 FROM VisualClusterMember vcm WHERE vcm.fileId = f.id AND vcm.clusterId = ?)`,
        params: [cid],
      };
    }
    return {
      text: `f.id IN (SELECT vcm.fileId FROM VisualClusterMember vcm WHERE vcm.clusterId = ?)`,
      params: [cid],
    };
  }
  const pc = pathClause(t);
  if (pc) return pc;
  const vc = valueKeywordClause(t);
  if (vc) return t.negate ? { text: `NOT (${vc.text})`, params: vc.params } : vc;
  const kw = KEYWORDS[t.tag];
  if (kw && !t.exact && !t.wildcard) {
    const k = kw();
    return { text: t.negate ? `NOT (${k.text})` : k.text, params: k.params };
  }
  return existsClause(tagCond(t), t.negate);
}

/**
 * Translate tag & visual-group tokens to a WHERE clause (without leading WHERE).
 * AND for plain terms, one OR group for all ~terms, NOT for -terms.
 */
export function tokensToWhere(tokens: Token[], opts?: { model?: string }): Sql {
  const filterTokens = tokens.filter((t) => t.kind === "tag" || t.kind === "cluster");
  const clauses: string[] = [];
  const params: unknown[] = [];

  const positive = filterTokens.filter((t) => !t.negate && !t.or);
  const negated = filterTokens.filter((t) => t.negate);
  const ors = filterTokens.filter((t) => !t.negate && t.or);

  for (const t of [...positive, ...negated]) {
    const c = tokenClause(t, opts?.model);
    clauses.push(c.text);
    params.push(...c.params);
  }
  if (ors.length > 0) {
    const parts = ors.map((t) => tokenClause(t, opts?.model));
    clauses.push("(" + parts.map((p) => p.text).join(" OR ") + ")");
    params.push(...parts.flatMap((p) => p.params));
  }
  // hidden duplicates only appear when asked for
  if (!filterTokens.some((t) => t.kind === "tag" && t.tag === DUPLICATE_KEYWORD && !t.negate)) {
    clauses.push(VISIBLE_SQL.text);
    params.push(...VISIBLE_SQL.params);
  }

  return { text: clauses.length ? clauses.join(" AND ") : "1=1", params };
}

// ---------------------------------------------------------------- list query

export type FileSummary = {
  id: string;
  mediaType: string;
  width: number | null;
  height: number | null;
  duration: number | null;
  mtime: number; // ms epoch — grids group by it
  favorite?: boolean;
  /** True for videos and GIFs that can render an animated hover preview. */
  animated?: boolean;
  tags?: string[];
};

export type ListInput = {
  where?: Sql; // extra WHERE clause (e.g. tokensToWhere, path prefix, explicit ids)
  sort: Sort;
  cursor?: string | null;
  limit?: number;
  /** When sort === "similarity" on a visual group, order by centroid proximity rank ASC. */
  clusterId?: number;
  /** When sort === "similarity" with `color:` chips, order by perceptual OKLab match ASC. */
  colorRank?: ColorRank;
};

export type ListResult = {
  items: FileSummary[];
  nextCursor: string | null;
  /** Set only on a seek/backward page: cursor for the page immediately newer. */
  prevCursor?: string | null;
};

export const SUMMARY_COLS = `f.id, f.mediaType, f.width, f.height, f.duration, f.mtime,
  EXISTS (SELECT 1 FROM FileMeta m WHERE m.fileId = f.id AND m.favorite = 1) AS favorite,
  (f.mediaType = 'video' OR EXISTS (SELECT 1 FROM FilePath p WHERE p.fileId = f.id AND lower(p.path) LIKE '%.gif')) AS animated`;

/**
 * Build the shared list query (§9.4). Keyset for date, offset for name/size,
 * seeded-random with offset for random.
 */
export function buildListQuery(input: ListInput): Sql {
  const limit = input.limit ?? PAGE_SIZE;
  const where = input.where?.text ?? "1=1";
  const params: unknown[] = [...(input.where?.params ?? [])];

  if (input.sort === "similarity" && input.clusterId !== undefined && input.clusterId > 0) {
    const rawOffset = input.cursor ? Number(input.cursor) : 0;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
    return {
      text: `SELECT ${SUMMARY_COLS} FROM File f
             JOIN VisualClusterMember vcm ON vcm.fileId = f.id AND vcm.clusterId = ?
             WHERE ${where}
             ORDER BY vcm.rank ASC, f.id ASC
             LIMIT ? OFFSET ?`,
      params: [input.clusterId, ...params, limit + 1, offset],
    };
  }

  if (input.sort === "similarity" && input.colorRank && input.colorRank.colors.length > 0) {
    const rawOffset = input.cursor ? Number(input.cursor) : 0;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
    const join = buildColorRankJoin(input.colorRank);
    return {
      text: `SELECT ${SUMMARY_COLS} FROM File f
             ${join.text}
             WHERE ${where}
             ORDER BY cr.score ASC, f.id ASC
             LIMIT ? OFFSET ?`,
      params: [...join.params, ...params, limit + 1, offset],
    };
  }

  if (input.sort === "date" || input.sort === "similarity") {
    // cursor prefixes: plain = older (forward page), "!" = seek anchor,
    // "^" = newer (backward page, used when scrolling up)
    const cursor = input.cursor ?? null;
    const backward = cursor?.startsWith("^") ?? false;
    const raw = cursor ? cursor.replace(/^[!^]/, "") : null;
    let text = `SELECT ${SUMMARY_COLS} FROM File f WHERE ${where}`;
    if (raw) {
      const [mtime, id] = raw.split("|");
      text += backward
        ? ` AND (f.mtime, f.id) > (?, ?)`
        : ` AND (f.mtime, f.id) < (?, ?)`;
      params.push(Number(mtime), id);
    }
    text += backward
      ? ` ORDER BY f.mtime ASC, f.id ASC LIMIT ?`
      : ` ORDER BY f.mtime DESC, f.id DESC LIMIT ?`;
    params.push(limit + 1);
    return { text, params };
  }

  if (input.sort === "name") {
    const offset = input.cursor ? Number(input.cursor) : 0;
    return {
      text: `SELECT ${SUMMARY_COLS} FROM File f WHERE ${where}
             ORDER BY (SELECT MIN(p.path) FROM FilePath p WHERE p.fileId = f.id) ASC, f.id ASC
             LIMIT ? OFFSET ?`,
      params: [...params, limit + 1, offset],
    };
  }

  if (input.sort === "size") {
    const offset = input.cursor ? Number(input.cursor) : 0;
    return {
      text: `SELECT ${SUMMARY_COLS} FROM File f WHERE ${where} ORDER BY f.size DESC, f.id ASC LIMIT ? OFFSET ?`,
      params: [...params, limit + 1, offset],
    };
  }

  // random — duplicates across pages accepted (ponytail §9.4)
  const offset = input.cursor ? Number(input.cursor) : 0;
  return {
    text: `SELECT ${SUMMARY_COLS} FROM File f WHERE ${where} ORDER BY RANDOM() LIMIT ? OFFSET ?`,
    params: [...params, limit + 1, offset],
  };
}

/** Cursor for the next page given a finished page. */
export function nextCursorFor(
  sort: Sort,
  items: FileSummary[],
  prevCursor: string | null | undefined,
  rawRows: { mtime?: Date }[],
  clusterId?: number,
  hasColorRank?: boolean,
): string | null {
  if (items.length === 0) return null;
  if (sort === "similarity" && ((clusterId !== undefined && clusterId > 0) || hasColorRank)) {
    const prevOffset = prevCursor ? Number(prevCursor) : 0;
    return String(prevOffset + items.length);
  }
  if (sort === "date" || sort === "similarity") {
    const last = rawRows[rawRows.length - 1];
    const lastId = items[items.length - 1]!.id;
    if (!last?.mtime) return null;
    return `${last.mtime.getTime()}|${lastId}`;
  }
  if (sort === "random") {
    const prevOffset = prevCursor ? Number(prevCursor) : 0;
    return String(prevOffset + items.length);
  }
  const prevOffset = prevCursor ? Number(prevCursor) : 0;
  return String(prevOffset + items.length);
}
