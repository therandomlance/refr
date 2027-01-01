import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  appendStagedTag,
  cleanPromptTag,
  collectPendingTags,
  excludedSuggestionPrefixSet,
  excludedSuggestionSet,
  filterSuggestedTagGroups,
  sampleSuggestFileIds,
  type SuggestedTagGroup,
} from "refr/lib/tag-prompt";
import type { TagRules } from "refr/lib/tag-rules";

const groups: SuggestedTagGroup[] = [
  {
    root: "art",
    tags: [
      { tag: "art/portrait", score: 0.9 },
      { tag: "art", score: 0.8 },
    ],
  },
  {
    root: "lighting",
    tags: [{ tag: "lighting/warm", score: 0.7 }],
  },
  {
    root: null,
    tags: [{ tag: "sketch", score: 0.6 }],
  },
];

describe("tag-prompt helpers", () => {
  it("normalizes and deduplicates staged tags while preserving order", () => {
    expect(cleanPromptTag("  -Art//Portrait/ ")).toBe("art/portrait");
    expect(cleanPromptTag("  ~~~  ")).toBe("");
    let list: string[] = [];
    list = appendStagedTag(list, "Art/Portrait");
    list = appendStagedTag(list, "art/portrait");
    list = appendStagedTag(list, "lighting/warm");
    list = appendStagedTag(list, "   ");
    expect(list).toEqual(["art/portrait", "lighting/warm"]);
  });

  it("overrides an already-staged ancestor when a child tag is added, and ignores redundant ancestors", () => {
    // Child replaces ancestor in place
    expect(appendStagedTag(["art", "lighting/warm"], "art/portrait")).toEqual(["art/portrait", "lighting/warm"]);
    expect(appendStagedTag(["art/portrait", "lighting/warm"], "art/portrait/bust")).toEqual([
      "art/portrait/bust",
      "lighting/warm",
    ]);
    // Adding an ancestor when a descendant is already staged is a no-op
    expect(appendStagedTag(["art/portrait", "lighting/warm"], "art")).toEqual(["art/portrait", "lighting/warm"]);
    // Siblings and shared-prefix non-ancestors stay intact
    expect(appendStagedTag(["art/portrait"], "art/landscape")).toEqual(["art/portrait", "art/landscape"]);
    expect(appendStagedTag(["art"], "artist")).toEqual(["art", "artist"]);
    // Draft child tag also overrides staged ancestor in pending count/list
    expect(collectPendingTags(["art"], "art/portrait")).toEqual(["art/portrait"]);
    // Remove mode disables ancestor override so parent and child can both be removed explicitly
    expect(appendStagedTag(["art"], "art/portrait", { overrideAncestors: false })).toEqual(["art", "art/portrait"]);
    expect(appendStagedTag(["art/portrait"], "art", { overrideAncestors: false })).toEqual(["art/portrait", "art"]);
  });

  it("collects both staged tags and an uncommitted input draft", () => {
    expect(collectPendingTags(["art/portrait"], "sketch")).toEqual(["art/portrait", "sketch"]);
    expect(collectPendingTags(["art/portrait"], "ART/PORTRAIT")).toEqual(["art/portrait"]);
    expect(collectPendingTags([], "   ")).toEqual([]);
  });

  it("excludes staged tags and their ancestors from suggestion groups and prunes empty sections", () => {
    const excluded = excludedSuggestionSet(["art/portrait"]);
    expect(excluded.has("art/portrait")).toBe(true);
    expect(excluded.has("art")).toBe(true);

    // Both art/portrait and its ancestor art are filtered out → art section pruned
    const filtered = filterSuggestedTagGroups(groups, excluded);
    expect(filtered.map((g) => g.root)).toEqual(["lighting", null]);
    expect(filtered[0]!.tags.map((t) => t.tag)).toEqual(["lighting/warm"]);
  });

  it("handles mutual exclusivity when staging tags and filtering suggested tag groups", () => {
    const exclRules: TagRules = {
      aliases: {},
      implications: {},
      folderImplications: {},
      exclusivities: [
        { id: "e1", mode: "hard", tags: ["lighting/warm", "lighting/cool"] },
        { id: "e2", mode: "soft", tags: ["art/portrait", "sketch"] },
      ],
    };

    // Staging a hard-exclusive tag replaces the conflicting staged tag in place
    expect(appendStagedTag(["lighting/warm/sunset", "sketch"], "lighting/cool", { rules: exclRules })).toEqual([
      "lighting/cool",
      "sketch",
    ]);
    // Soft-exclusive tags can be staged together
    expect(appendStagedTag(["art/portrait"], "sketch", { rules: exclRules })).toEqual(["art/portrait", "sketch"]);

    // Both hard and soft exclusivity filter suggestions (including descendants)
    const exclGroups: SuggestedTagGroup[] = [
      { root: "lighting", tags: [{ tag: "lighting/warm", score: 0.9 }, { tag: "lighting/warm/golden", score: 0.8 }] },
      { root: null, tags: [{ tag: "sketch", score: 0.7 }] },
    ];
    const prefixes = excludedSuggestionPrefixSet(["lighting/cool", "art/portrait"], exclRules);
    expect(filterSuggestedTagGroups(exclGroups, excludedSuggestionSet(["lighting/cool", "art/portrait"]), prefixes)).toEqual([]);
  });

  it("dedupes, sorts, and deterministically samples large file selections for tag suggestions", () => {
    expect(sampleSuggestFileIds(["b", "a", "b"])).toEqual(["a", "b"]);
    const large = Array.from({ length: 600 }, (_, i) => `f-${String(i).padStart(4, "0")}`);
    const sampled = sampleSuggestFileIds([...large].reverse(), 64);
    expect(sampled).toHaveLength(64);
    expect(new Set(sampled).size).toBe(64);
    expect(sampled[0]).toBe("f-0000");
    // Stable regardless of input order
    expect(sampleSuggestFileIds(large, 64)).toEqual(sampled);
  });
});

import type { SelectionTagCountsState } from "refr/app/_components/tag-actions";

const uiState = vi.hoisted(() => ({
  states: [] as unknown[],
  idx: 0,
  groups: [] as SuggestedTagGroup[],
  tagCountsState: {
    counts: null,
    loading: false,
    progress: null,
    error: null,
    totalFiles: 0,
  } as SelectionTagCountsState,
  tagInputProps: null as null | { onCommit: (v: string) => void; onEmptyEnter?: () => void; onRawChange?: (v: string) => void },
  dialogClosers: [] as (() => void)[],
  suggestionBlacklist: [] as { tag: string; includeChildren: boolean }[],
}));

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = uiState.idx++;
      if (!(slot in uiState.states)) {
        uiState.states[slot] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const set = (next: unknown) => {
        uiState.states[slot] = typeof next === "function" ? (next as (prev: unknown) => unknown)(uiState.states[slot]) : next;
      };
      return [uiState.states[slot], set];
    },
  };
});

vi.mock("refr/trpc/react", () => ({
  api: {
    settings: {
      get: {
        useQuery: () => ({
          data: uiState.suggestionBlacklist.length > 0 ? { ml: { suggestionBlacklist: uiState.suggestionBlacklist } } : undefined,
        }),
      },
    },
    ml: {
      ready: { useQuery: () => ({ data: { state: "ready" } }) },
      suggestTagGroupsForFiles: { useQuery: () => ({ data: uiState.groups }) },
    },
  },
}));

vi.mock("refr/app/_components/tag-input", () => ({
  TagInput: (props: { onCommit: (v: string) => void; onEmptyEnter?: () => void; onRawChange?: (v: string) => void }) => {
    uiState.tagInputProps = props;
    return <input data-testid="tag-input" />;
  },
}));

vi.mock("refr/app/_components/tag-actions", () => ({
  useSelectionTagCounts: () => uiState.tagCountsState,
}));

import { TagPromptDialog } from "refr/app/_components/dialog";

describe("TagPromptDialog", () => {
  it("renders sectioned suggestions, stages multiple tags without closing, and confirms on click-away", () => {
    uiState.states = [];
    uiState.groups = groups;
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    const render = () => {
      uiState.idx = 0;
      return renderToStaticMarkup(
        <TagPromptDialog
          title="Add tags"
          label="Tags to add on 2 files"
          suggestFor={["f1", "f2"]}
          onSubmit={onSubmit}
          onClose={onClose}
        />,
      );
    };

    const initialHtml = render();
    // Section headings (art, lighting, Other) and short chip labels
    expect(initialHtml).toContain("Suggested");
    expect(initialHtml).toContain(">art<");
    expect(initialHtml).toContain(">lighting<");
    expect(initialHtml).toContain(">Other<");
    expect(initialHtml).toContain("+ portrait");
    expect(initialHtml).toContain("+ warm");
    expect(initialHtml).toContain("Add tags");
    expect(onClose).not.toHaveBeenCalled();

    // Committing two tags via TagInput stages both and keeps dialog open
    uiState.tagInputProps!.onCommit("art/portrait");
    uiState.tagInputProps!.onCommit("sketch");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const stagedHtml = render();
    expect(stagedHtml).toContain("art/portrait");
    expect(stagedHtml).toContain("sketch");
    expect(stagedHtml).toContain("Add 2 tags");
    // art/portrait (and its ancestor art) + sketch are hidden from Suggested; lighting remains
    expect(stagedHtml).not.toContain("+ portrait");
    expect(stagedHtml).not.toContain(">Other<");
    expect(stagedHtml).toContain(">lighting<");
    expect(stagedHtml).toContain("+ warm");

    // Draft text in input also counts toward the confirmation button label
    uiState.tagInputProps!.onRawChange?.("lighting/warm");
    const withDraftHtml = render();
    expect(withDraftHtml).toContain("Add 3 tags");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("confirms and closes when Enter is pressed with an empty text box", () => {
    uiState.states = [];
    uiState.groups = groups;
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    const render = () => {
      uiState.idx = 0;
      return renderToStaticMarkup(
        <TagPromptDialog
          title="Add tags"
          label="Tags to add"
          onSubmit={onSubmit}
          onClose={onClose}
        />,
      );
    };

    // Empty box with no staged tags → closes cleanly without submitting
    render();
    uiState.tagInputProps!.onEmptyEnter?.();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);

    // Stage tags, then hit Enter on empty box → submits staged tags and closes
    onClose.mockClear();
    uiState.states = [];
    render();
    uiState.tagInputProps!.onCommit("art/portrait");
    uiState.tagInputProps!.onCommit("sketch");
    render();
    uiState.tagInputProps!.onEmptyEnter?.();
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(["art/portrait", "sketch"]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("overrides a pending parent tag with its child in Add mode, but keeps both in Remove mode", () => {
    uiState.states = [];
    uiState.groups = groups;
    const onSubmit = vi.fn();
    const render = (confirmLabel: "Add" | "Remove") => {
      uiState.idx = 0;
      return renderToStaticMarkup(
        <TagPromptDialog
          title={confirmLabel === "Add" ? "Add tags" : "Remove tags"}
          label={confirmLabel === "Add" ? "Tags to add" : "Tags to remove"}
          confirmLabel={confirmLabel}
          onSubmit={onSubmit}
          onClose={vi.fn()}
        />,
      );
    };

    // Add mode: staging art then art/portrait replaces art with art/portrait
    render("Add");
    uiState.tagInputProps!.onCommit("art");
    uiState.tagInputProps!.onCommit("art/portrait");
    const addHtml = render("Add");
    expect(addHtml).toContain("Add 1 tag");
    expect(addHtml).toContain('aria-label="Remove queued tag art/portrait"');
    expect(addHtml).not.toContain('aria-label="Remove queued tag art"');

    // Remove mode: staging art then art/portrait keeps both
    uiState.states = [];
    render("Remove");
    uiState.tagInputProps!.onCommit("art");
    uiState.tagInputProps!.onCommit("art/portrait");
    const removeHtml = render("Remove");
    expect(removeHtml).toContain("Remove 2 tags");
    expect(removeHtml).toContain('aria-label="Remove queued tag art"');
    expect(removeHtml).toContain('aria-label="Remove queued tag art/portrait"');
  });

  it("renders tallied selection tags sorted by count descending in Remove mode, hides staged tags, and displays loading/empty/error states", () => {
    uiState.states = [];
    uiState.groups = [];
    uiState.tagCountsState = {
      counts: [
        { name: "art/portrait", count: 12 },
        { name: "lighting/warm", count: 5 },
        { name: "sketch", count: 1 },
      ],
      loading: false,
      progress: null,
      error: null,
      totalFiles: 15,
    };

    const renderRemove = () => {
      uiState.idx = 0;
      return renderToStaticMarkup(
        <TagPromptDialog
          title="Remove tags"
          label="Tags to remove on 15 files"
          confirmLabel="Remove"
          removeFor={Array.from({ length: 15 }, (_, i) => `f-${i}`)}
          onSubmit={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    };

    const html = renderRemove();
    expect(html).toContain("Tags in selection");
    expect(html).toContain("3 tags");
    // Descending order preserved in rendered output
    const idxPortrait = html.indexOf("art/portrait — on 12 of 15 files");
    const idxWarm = html.indexOf("lighting/warm — on 5 of 15 files");
    const idxSketch = html.indexOf("sketch — on 1 of 15 files");
    expect(idxPortrait).toBeGreaterThan(-1);
    expect(idxWarm).toBeGreaterThan(idxPortrait);
    expect(idxSketch).toBeGreaterThan(idxWarm);

    // Staging a tag moves it out of Tags in selection into Queued tags
    uiState.tagInputProps!.onCommit("art/portrait");
    const afterStage = renderRemove();
    expect(afterStage).toContain('aria-label="Remove queued tag art/portrait"');
    expect(afterStage).not.toContain("art/portrait — on 12 of 15 files");
    expect(afterStage).toContain("2 tags");
    expect(afterStage).toContain("Remove 1 tag");

    // Multi-chunk loading progress state
    uiState.states = [];
    uiState.tagCountsState = {
      counts: null,
      loading: true,
      progress: { processed: 2000, total: 5000, chunkIndex: 1, chunkCount: 3 },
      error: null,
      totalFiles: 5000,
    };
    expect(renderRemove()).toContain("Counting tags… (2,000 / 5,000)");

    // Empty state
    uiState.states = [];
    uiState.tagCountsState = {
      counts: [],
      loading: false,
      progress: null,
      error: null,
      totalFiles: 15,
    };
    expect(renderRemove()).toContain("None of the selected files have tags.");

    // Error state
    uiState.states = [];
    uiState.tagCountsState = {
      counts: null,
      loading: false,
      progress: null,
      error: "network error",
      totalFiles: 15,
    };
    expect(renderRemove()).toContain("Could not load tags for selection.");

    // Reset mocked state
    uiState.tagCountsState = { counts: null, loading: false, progress: null, error: null, totalFiles: 0 };
  });

  it("hides suggestion-blacklisted tags (tag+children and tag-only) in the bulk tag prompt panel", () => {
    uiState.states = [];
    uiState.groups = [
      {
        root: "meta",
        tags: [
          { tag: "meta", score: 0.9 },
          { tag: "meta/wip", score: 0.8 },
        ],
      },
      {
        root: "style",
        tags: [
          { tag: "style", score: 0.7 },
          { tag: "style/painterly", score: 0.6 },
        ],
      },
    ];
    uiState.suggestionBlacklist = [
      { tag: "meta", includeChildren: true },
      { tag: "style", includeChildren: false },
    ];
    try {
      uiState.idx = 0;
      const html = renderToStaticMarkup(
        <TagPromptDialog
          title="Add tags"
          label="Tags"
          suggestFor={["f1", "f2"]}
          onSubmit={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(html).not.toContain('title="meta"');
      expect(html).not.toContain('title="meta/wip"');
      expect(html).not.toContain('title="style"');
      expect(html).toContain('title="style/painterly"');
    } finally {
      uiState.suggestionBlacklist = [];
    }
  });
});
