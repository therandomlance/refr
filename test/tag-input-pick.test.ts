import { describe, expect, it } from "vitest";
import { applyModifiers, canShowSemantic, defaultHighlight, keywordRowsFor, resolveEnter } from "refr/lib/tag-input-pick";
import { matchRank } from "refr/lib/match";

const base = {
  open: true,
  highlight: 0,
  showSemantic: false,
  navigated: false,
};

describe("resolveEnter", () => {
  it("commits the literal input while the debounced rows are stale", () => {
    // typed "x" fast: rows still built for "" (path: fill row first)
    expect(resolveEnter({ ...base, raw: "x", debounced: "", rows: [{ name: "path:" }, { name: "untagged" }] }))
      .toEqual({ kind: "literal", value: "x" });
    expect(resolveEnter({ ...base, raw: "cats", debounced: "cat", rows: [{ name: "category" }] }))
      .toEqual({ kind: "literal", value: "cats" });
  });

  it("does nothing on a bare Enter in an empty box, unless a row was chosen", () => {
    const rows = [{ name: "path:" }, { name: "suggest:" }];
    expect(resolveEnter({ ...base, raw: "", debounced: "", rows })).toEqual({ kind: "none" });
    expect(resolveEnter({ ...base, raw: "", debounced: "", rows, navigated: true }))
      .toEqual({ kind: "fill", prefix: "path:" });
  });

  it("keeps a typed wildcard unless a row was explicitly chosen", () => {
    const rows = [{ name: "cat" }, { name: "car" }];
    expect(resolveEnter({ ...base, raw: "ca*", debounced: "ca*", rows })).toEqual({ kind: "literal", value: "ca*" });
    expect(resolveEnter({ ...base, raw: "ca*", debounced: "ca*", rows, highlight: 1, navigated: true }))
      .toEqual({ kind: "pick", name: "car" });
  });

  it("picks the highlighted row when fresh; modifiers re-attach", () => {
    const action = resolveEnter({ ...base, raw: "-cat", debounced: "cat", rows: [{ name: "category" }] });
    expect(action).toEqual({ kind: "pick", name: "category" });
    expect(applyModifiers("-cat", "category")).toBe("-category");
  });

  it("commits the literal input when the dropdown is closed", () => {
    expect(resolveEnter({ ...base, open: false, raw: " cat ", debounced: "cat", rows: [{ name: "category" }] }))
      .toEqual({ kind: "literal", value: "cat" });
    expect(resolveEnter({ ...base, open: false, raw: "", debounced: "", rows: [] })).toEqual({ kind: "none" });
  });

  it("selects the semantic row when highlighted or via Shift+Enter", () => {
    expect(resolveEnter({ ...base, raw: "red car", debounced: "red car", rows: [], showSemantic: true }))
      .toEqual({ kind: "semantic" });
    // Shift+Enter forces semantic even when an exact tag is highlighted, stale, pending, or closed
    expect(resolveEnter({ ...base, raw: "sunset", debounced: "sunset", rows: [{ name: "sunset" }], highlight: 0, showSemantic: true, shiftKey: true }))
      .toEqual({ kind: "semantic" });
    expect(resolveEnter({ ...base, raw: "sunset", debounced: "sun", rows: [{ name: "sunset" }], highlight: 0, showSemantic: true, shiftKey: true }))
      .toEqual({ kind: "semantic" });
    expect(resolveEnter({ ...base, raw: "sunset", debounced: "sunset", open: false, rows: [{ name: "sunset" }], highlight: 0, showSemantic: true, shiftKey: true }))
      .toEqual({ kind: "semantic" });
    // Shift+Enter falls back to normal Enter when semantic isn't eligible
    expect(resolveEnter({ ...base, raw: "-sunset", debounced: "sunset", rows: [{ name: "sunset" }], highlight: 0, showSemantic: false, shiftKey: true }))
      .toEqual({ kind: "pick", name: "sunset" });
  });

  it("keeps editing a semantic chip semantic unless a tag row is navigated to", () => {
    const rows = [{ name: "sunset" }, { name: "sunset/beach" }];
    expect(resolveEnter({ ...base, raw: "sunset", debounced: "sunset", rows, highlight: 2, showSemantic: true, preferSemantic: true }))
      .toEqual({ kind: "semantic" });
    expect(resolveEnter({ ...base, raw: "sunset glow", debounced: "sunset", rows, highlight: 2, showSemantic: true, preferSemantic: true }))
      .toEqual({ kind: "semantic" });
    expect(resolveEnter({ ...base, raw: "sunset", debounced: "sunset", rows, highlight: 0, showSemantic: true, preferSemantic: true, navigated: true }))
      .toEqual({ kind: "pick", name: "sunset" });
  });

  it("allows an explicit semantic pick even while tag rows are stale", () => {
    expect(resolveEnter({ ...base, raw: "sunsets", debounced: "sunset", rows: [{ name: "sunset" }], highlight: 1, showSemantic: true, navigated: true }))
      .toEqual({ kind: "semantic" });
  });

  it("falls back to the literal input when there are no rows", () => {
    expect(resolveEnter({ ...base, raw: "newtag", debounced: "newtag", rows: [] }))
      .toEqual({ kind: "literal", value: "newtag" });
  });
});

describe("value keywords", () => {
  it("Enter keeps a complete value keyword literal instead of going semantic", () => {
    const r = resolveEnter({ raw: "w>2000", debounced: "w>2000", open: true, rows: [], highlight: 0, showSemantic: true, navigated: false });
    expect(r).toEqual({ kind: "literal", value: "w>2000" });
  });

  it("hint rows fill the input", () => {
    const r = resolveEnter({ raw: "add", debounced: "add", open: true, rows: [{ name: "added:" }], highlight: 0, showSemantic: false, navigated: false });
    expect(r).toEqual({ kind: "fill", prefix: "added:" });
  });
});

describe("keyword groups", () => {
  const kw = ["fav", "tagged:yes", "tagged:no", "filetype:image", "filetype:video", "wallpaper:any", "wallpaper:16:9", "wallpaper:21:9"];

  it("collapses every namespaced keyword to its namespace initially", () => {
    expect(keywordRowsFor(kw, "")).toEqual({
      groups: ["tagged:", "filetype:", "wallpaper:"],
      keywords: ["fav"],
    });
  });

  it("keeps the collapsed row while typing toward it", () => {
    expect(keywordRowsFor(kw, "wall")).toEqual({ groups: ["wallpaper:"], keywords: [] });
    expect(keywordRowsFor(kw, "wallpaper")).toEqual({ groups: ["wallpaper:"], keywords: [] });
    expect(keywordRowsFor(kw, "file")).toEqual({ groups: ["filetype:"], keywords: [] });
    expect(keywordRowsFor(kw, "tag")).toEqual({ groups: ["tagged:"], keywords: [] });
  });

  it("does not expose namespaced options until the namespace is typed or tabbed in", () => {
    expect(keywordRowsFor(kw, "16:9")).toEqual({ groups: [], keywords: [] });
    expect(keywordRowsFor(kw, "image")).toEqual({ groups: [], keywords: [] });
  });

  it("lists members once the namespace prefix is filled", () => {
    expect(keywordRowsFor(kw, "wallpaper:")).toEqual({ groups: [], keywords: ["wallpaper:any", "wallpaper:16:9", "wallpaper:21:9"] });
    expect(keywordRowsFor(kw, "wallpaper:21")).toEqual({ groups: [], keywords: ["wallpaper:21:9"] });
    expect(keywordRowsFor(kw, "filetype:")).toEqual({ groups: [], keywords: ["filetype:image", "filetype:video"] });
    expect(keywordRowsFor(kw, "filetype:v")).toEqual({ groups: [], keywords: ["filetype:video"] });
    expect(keywordRowsFor(kw, "tagged:")).toEqual({ groups: [], keywords: ["tagged:yes", "tagged:no"] });
  });

  it("the collapsed row fills instead of committing", () => {
    const rows = [{ name: "wallpaper:" }];
    expect(resolveEnter({ raw: "wall", debounced: "wall", open: true, rows, highlight: 0, showSemantic: false, navigated: false }))
      .toEqual({ kind: "fill", prefix: "wallpaper:" });
    expect(resolveEnter({ raw: "file", debounced: "file", open: true, rows: [{ name: "filetype:" }], highlight: 0, showSemantic: false, navigated: false }))
      .toEqual({ kind: "fill", prefix: "filetype:" });
    expect(resolveEnter({ raw: "tag", debounced: "tag", open: true, rows: [{ name: "tagged:" }], highlight: 0, showSemantic: false, navigated: false }))
      .toEqual({ kind: "fill", prefix: "tagged:" });
  });
});

describe("default highlight (match-aware)", () => {
  it("never auto-picks a mid-word substring: Enter keeps a new tag as typed", () => {
    const rows = [{ name: "tired" }];
    const h = defaultHighlight({ rows, typed: "red", pending: false, showSemantic: false });
    expect(h).toBe(-1);
    expect(resolveEnter({ ...base, raw: "red", debounced: "red", rows, highlight: h }))
      .toEqual({ kind: "literal", value: "red" });
    expect(defaultHighlight({ rows: [{ name: "untagged" }, { name: "tagged" }], typed: "tag", pending: false, showSemantic: false }))
      .toBe(1);
  });

  it("highlights exact, then prefix or segment-start matches", () => {
    const rows = [{ name: "scarf" }, { name: "cart" }, { name: "car" }];
    expect(defaultHighlight({ rows, typed: "car", pending: false, showSemantic: false })).toBe(2);
    expect(defaultHighlight({ rows: [{ name: "scarf" }, { name: "vehicle/car-red" }], typed: "car", pending: false, showSemantic: false })).toBe(1);
    expect(defaultHighlight({ rows: [{ name: "type:image" }], typed: "image", pending: false, showSemantic: false })).toBe(0);
  });

  it("matches alias rows by their alias, path/suggest rows without the prefix", () => {
    expect(defaultHighlight({ rows: [{ name: "reference/figure", alias: "fig" }], typed: "fig", pending: false, showSemantic: false })).toBe(0);
    expect(defaultHighlight({ rows: [{ name: "path:refs/characters" }], typed: "path:char", pending: false, showSemantic: false })).toBe(0);
    expect(defaultHighlight({ rows: [{ name: "path:refs/old" }], typed: "path:ol", pending: false, showSemantic: false })).toBe(0);
    expect(defaultHighlight({ rows: [{ name: "path:refs/bold" }], typed: "path:ol", pending: false, showSemantic: false })).toBe(-1);
  });

  it("highlights exact/strong tags over semantic, and falls through to semantic when only weak matches exist", () => {
    expect(defaultHighlight({ rows: [{ name: "sunset" }, { name: "sunset/beach" }], typed: "sunset", pending: false, showSemantic: true })).toBe(0);
    expect(defaultHighlight({ rows: [{ name: "tired" }], typed: "red", pending: false, showSemantic: true })).toBe(1);
    expect(defaultHighlight({ rows: [{ name: "sunset" }], typed: "sunset", pending: false, showSemantic: true, preferSemantic: true })).toBe(1);
    expect(defaultHighlight({ rows: [{ name: "sunset" }], typed: "sunset", pending: true, showSemantic: true, preferSemantic: true })).toBe(1);
  });

  it("highlights nothing while results load; the semantic row when it's alone", () => {
    expect(defaultHighlight({ rows: [{ name: "type:image" }], typed: "image", pending: true, showSemantic: false })).toBe(-1);
    expect(defaultHighlight({ rows: [], typed: "red car", pending: false, showSemantic: true })).toBe(0);
  });

  it("Enter commits the typed text while results are pending", () => {
    const rows = [{ name: "type:image" }];
    expect(resolveEnter({ ...base, raw: "image", debounced: "image", rows, pending: true }))
      .toEqual({ kind: "literal", value: "image" });
    expect(resolveEnter({ ...base, raw: "image", debounced: "image", rows, pending: true, navigated: true }))
      .toEqual({ kind: "pick", name: "type:image" });
  });
});

describe("canShowSemantic", () => {
  const keywords = ["fav", "tagged:no", "orient:portrait", "filetype:image"];

  it("allows regular terms even when tags may match, and hides for modifiers, wildcards, modes, and keywords", () => {
    expect(canShowSemantic({ enabled: true, raw: "sunset", modeActive: false, keywords })).toBe(true);
    expect(canShowSemantic({ enabled: true, raw: "red car", modeActive: false, keywords })).toBe(true);
    expect(canShowSemantic({ enabled: false, raw: "sunset", modeActive: false, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "   ", modeActive: false, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "-sunset", modeActive: false, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "~sunset", modeActive: false, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "=sunset", modeActive: false, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "sun*", modeActive: false, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "path:refs", modeActive: true, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "color:", modeActive: false, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "color:#ff0000", modeActive: false, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "w>2000", modeActive: false, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "tagged:no", modeActive: false, keywords })).toBe(false);
    expect(canShowSemantic({ enabled: true, raw: "orient:", modeActive: false, keywords })).toBe(false);
  });
});

describe("matchRank", () => {
  it("ranks exact, prefix, segment start, substring", () => {
    expect(matchRank("Car", "car")).toBe(0);
    expect(matchRank("cart", "car")).toBe(1);
    expect(matchRank("vehicle/car", "car")).toBe(2);
    expect(matchRank("mass effect", "eff")).toBe(2);
    expect(matchRank("scar/scarf", "car")).toBe(3);
    expect(matchRank("dog", "car")).toBe(-1);
  });
});
