import "server-only";
import fs from "node:fs";
import { z } from "zod";
import { EMPTY_RULES, sanitizeRules, validateRules, type TagRules } from "refr/lib/tag-rules";
import { paths } from "./dataDir";
import { readJson, writeJson } from "./jsonStore";
import * as config from "./config";

/** Storage for tag aliases + implications (`data/tag-rules.json`). Applying
 *  them lives in tags.ts; the pure logic in src/lib/tag-rules.ts. */

const exclusivityRuleSchema = z.object({
  id: z.string().default(""),
  mode: z.enum(["hard", "soft"]).default("soft"),
  tags: z.array(z.string()).default([]),
});

const rulesSchema = z.object({
  aliases: z.record(z.string(), z.string()).default({}),
  implications: z.record(z.string(), z.array(z.string())).default({}),
  folderImplications: z.record(z.string(), z.array(z.string())).default({}),
  exclusivities: z.array(exclusivityRuleSchema).default([]),
});

/** Tag rules once held `timelineHidden`; move those tags into config's
 *  `timelineExclude.tags` (Settings → Timeline) and drop the field. Run at boot. */
export function migrateTimelineHidden() {
  const legacy = readJson(paths.tagRules, z.object({ timelineHidden: z.array(z.string()).optional() }));
  if (!legacy?.timelineHidden) return;
  if (legacy.timelineHidden.length > 0) {
    const { tags } = config.get().timelineExclude;
    config.patch({ timelineExclude: { tags: [...tags, ...legacy.timelineHidden] } });
  }
  write(getRules());
}

export class TagRulesInvalid extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join(" "));
  }
}

// Re-read when the file changes on disk so hand edits and cross-instance writes
// apply without a restart (keyed by mtime+size+ino so same-ms atomic rewrites
// still invalidate the cache).
let cache: { key: string; rules: TagRules } | null = null;

export function getRules(): TagRules {
  let key = "";
  try {
    const st = fs.statSync(paths.tagRules);
    key = `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    cache = null;
    return EMPTY_RULES;
  }
  if (cache?.key === key) return cache.rules;
  const rules = sanitizeRules(readJson(paths.tagRules, rulesSchema) ?? EMPTY_RULES);
  cache = { key, rules };
  return rules;
}

/** Validate and write. Throws TagRulesInvalid listing every problem. */
export function saveRules(input: TagRules): TagRules {
  const rules = sanitizeRules(input);
  const problems = validateRules(rules);
  if (problems.length) throw new TagRulesInvalid(problems);
  write(rules);
  return rules;
}

/** Rewrite after a tag rename/merge. Never throws on validation; a rewrite
 *  that makes a rule degenerate (self-implication) just drops it. */
export function updateRules(fn: (rules: TagRules) => TagRules) {
  const before = getRules();
  const after = sanitizeRules(fn(before));
  if (JSON.stringify(after) !== JSON.stringify(before)) write(after);
}

function write(rules: TagRules) {
  writeJson(paths.tagRules, rules);
  cache = null;
}
