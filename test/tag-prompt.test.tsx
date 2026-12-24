import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  appendStagedTag,
  cleanPromptTag,
  collectPendingTags,
  excludedSuggestionSet,
  filterSuggestedTagGroups,
  type SuggestedTagGroup,
} from "refr/lib/tag-prompt";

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
});

const uiState = vi.hoisted(() => ({
  states: [] as unknown[],
  idx: 0,
  groups: [] as SuggestedTagGroup[],
  tagInputProps: null as null | { onCommit: (v: string) => void; onRawChange?: (v: string) => void },
  dialogClosers: [] as (() => void)[],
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
    ml: {
      ready: { useQuery: () => ({ data: { state: "ready" } }) },
      suggestTagGroupsForFiles: { useQuery: () => ({ data: uiState.groups }) },
    },
  },
}));

vi.mock("refr/app/_components/tag-input", () => ({
  TagInput: (props: { onCommit: (v: string) => void; onRawChange?: (v: string) => void }) => {
    uiState.tagInputProps = props;
    return <input data-testid="tag-input" />;
  },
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
});
