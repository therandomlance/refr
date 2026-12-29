import { describe, expect, it } from "vitest";
import {
  matchFileShortcut,
  matchSuggestionShortcut,
  matchViewerShortcut,
  resolveTileKeyTarget,
  VIEWER_SHORTCUTS,
} from "refr/lib/keyboard";

const key = (k: string, mods: Partial<Record<"ctrlKey" | "metaKey" | "altKey" | "shiftKey", boolean>> = {}) =>
  ({ key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods }) as KeyboardEvent;

describe("matchFileShortcut", () => {
  it("maps plain letters to tile actions", () => {
    expect(matchFileShortcut(key("q"))).toBe("queue");
    expect(matchFileShortcut(key("t"))).toBe("addTag");
    expect(matchFileShortcut(key("p"))).toBe("palette");
    expect(matchFileShortcut(key("s"))).toBe("sendTo");
    expect(matchFileShortcut(key("b"))).toBe("addToBoard");
    expect(matchFileShortcut(key("l"))).toBe("favorite");
    expect(matchFileShortcut(key("a"))).toBe("acceptSuggestion");
    expect(matchFileShortcut(key("d"))).toBe("denySuggestion");
  });

  it("distinguishes Shift+T from T", () => {
    expect(matchFileShortcut(key("T", { shiftKey: true }))).toBe("removeTag");
  });

  it("leaves browser shortcuts alone", () => {
    expect(matchFileShortcut(key("t", { ctrlKey: true }))).toBeNull();
    expect(matchFileShortcut(key("p", { metaKey: true }))).toBeNull();
    expect(matchFileShortcut(key("s", { ctrlKey: true }))).toBeNull();
    expect(matchFileShortcut(key("q", { altKey: true }))).toBeNull();
    expect(matchFileShortcut(key("a", { ctrlKey: true }))).toBeNull();
    expect(matchFileShortcut(key("a", { metaKey: true }))).toBeNull();
    expect(matchFileShortcut(key("d", { ctrlKey: true }))).toBeNull();
    expect(matchFileShortcut(key("d", { metaKey: true }))).toBeNull();
    expect(matchFileShortcut(key("A", { shiftKey: true }))).toBeNull();
    expect(matchFileShortcut(key("D", { shiftKey: true }))).toBeNull();
  });

  it("matches invert and queue moves only with their modifiers", () => {
    expect(matchFileShortcut(key("i", { ctrlKey: true }))).toBe("invert");
    expect(matchFileShortcut(key("i", { metaKey: true }))).toBe("invert");
    expect(matchFileShortcut(key("i"))).toBeNull();
    expect(matchFileShortcut(key("ArrowLeft", { altKey: true }))).toBe("moveUp");
    expect(matchFileShortcut(key("ArrowRight", { altKey: true }))).toBe("moveDown");
    expect(matchFileShortcut(key("Home", { altKey: true }))).toBe("moveStart");
    expect(matchFileShortcut(key("End", { altKey: true }))).toBe("moveEnd");
    expect(matchFileShortcut(key("ArrowLeft"))).toBeNull();
  });
});

describe("matchSuggestionShortcut", () => {
  it("matches plain a/d regardless of caps lock and ignores modified or unrelated keys", () => {
    expect(matchSuggestionShortcut(key("a"))).toBe("accept");
    expect(matchSuggestionShortcut(key("A"))).toBe("accept");
    expect(matchSuggestionShortcut(key("d"))).toBe("deny");
    expect(matchSuggestionShortcut(key("D"))).toBe("deny");
    expect(matchSuggestionShortcut(key("a", { ctrlKey: true }))).toBeNull();
    expect(matchSuggestionShortcut(key("d", { metaKey: true }))).toBeNull();
    expect(matchSuggestionShortcut(key("a", { altKey: true }))).toBeNull();
    expect(matchSuggestionShortcut(key("A", { shiftKey: true }))).toBeNull();
    expect(matchSuggestionShortcut(key("D", { shiftKey: true }))).toBeNull();
    expect(matchSuggestionShortcut(key("q"))).toBeNull();
  });
});

describe("resolveTileKeyTarget", () => {
  type FakeEl = {
    attr?: string;
    value?: string;
    inRoot?: boolean;
    closest: (sel: string) => FakeEl | null;
    getAttribute: (name: string) => string | null;
  };
  const makeTile = (attr: string, value: string, inRoot = true): FakeEl => {
    const el: FakeEl = {
      attr,
      value,
      inRoot,
      closest: (sel) => (sel === `[${attr}]` ? el : null),
      getAttribute: (name) => (name === attr ? value : null),
    };
    return el;
  };
  const makeRoot = (hovered: FakeEl | null) =>
    ({
      querySelector: (sel: string) => (sel.endsWith(":hover") ? hovered : null),
      contains: (node: FakeEl | null) => Boolean(node?.inRoot),
    }) as unknown as ParentNode;
  const makeDoc = (active: FakeEl | null, atPoint: FakeEl | null) =>
    ({
      activeElement: active,
      elementFromPoint: () => atPoint,
    }) as unknown as Document;

  it("prefers the more recent between hover and Tab focus", () => {
    const hovered = makeTile("data-suggestion-id", "f1");
    const focused = makeTile("data-suggestion-id", "f2");
    const root = makeRoot(hovered);
    const doc = makeDoc(focused, null);
    expect(
      resolveTileKeyTarget(root, "data-suggestion-id", {
        tabFocusedId: "f2",
        hoverAt: 200,
        focusAt: 100,
        doc,
      }),
    ).toEqual({ id: "f1", source: "hover" });
    expect(
      resolveTileKeyTarget(root, "data-suggestion-id", {
        tabFocusedId: "f2",
        hoverAt: 100,
        focusAt: 200,
        doc,
      }),
    ).toEqual({ id: "f2", source: "focus" });
  });

  it("ignores focus that did not arrive via Tab", () => {
    const focused = makeTile("data-suggestion-id", "f2");
    expect(
      resolveTileKeyTarget(makeRoot(null), "data-suggestion-id", {
        tabFocusedId: null,
        hoverAt: 0,
        focusAt: 200,
        doc: makeDoc(focused, null),
      }),
    ).toBeNull();
  });

  it("falls back to elementFromPoint only while the container is hovered and inside root", () => {
    const shifted = makeTile("data-suggestion-id", "f2", true);
    const outside = makeTile("data-suggestion-id", "f9", false);
    const hoveredContainer = { matches: () => true } as unknown as Element;
    const unhoveredContainer = { matches: () => false } as unknown as Element;

    expect(
      resolveTileKeyTarget(makeRoot(null), "data-suggestion-id", {
        hoverContainer: hoveredContainer,
        lastPointer: { x: 50, y: 60 },
        tabFocusedId: null,
        hoverAt: 100,
        focusAt: 0,
        doc: makeDoc(null, shifted),
      }),
    ).toEqual({ id: "f2", source: "hover" });

    expect(
      resolveTileKeyTarget(makeRoot(null), "data-suggestion-id", {
        hoverContainer: unhoveredContainer,
        lastPointer: { x: 50, y: 60 },
        tabFocusedId: null,
        hoverAt: 100,
        focusAt: 0,
        doc: makeDoc(null, shifted),
      }),
    ).toBeNull();

    expect(
      resolveTileKeyTarget(makeRoot(null), "data-suggestion-id", {
        hoverContainer: hoveredContainer,
        lastPointer: { x: 50, y: 60 },
        tabFocusedId: null,
        hoverAt: 100,
        focusAt: 0,
        doc: makeDoc(null, outside),
      }),
    ).toBeNull();
  });
});

describe("VIEWER_SHORTCUTS", () => {
  // every viewer key, as the event it is meant to match
  const viewerEvents = (Object.keys(VIEWER_SHORTCUTS) as (keyof typeof VIEWER_SHORTCUTS)[]).map((name) => {
    const hint = VIEWER_SHORTCUTS[name].hint();
    const k = ({ "←": "ArrowLeft", "→": "ArrowRight", Esc: "Escape" } as Record<string, string>)[hint] ?? hint.toLowerCase();
    return { name, e: key(k) };
  });

  it("each hint round-trips to its own action", () => {
    for (const { name, e } of viewerEvents) expect(matchViewerShortcut(e)).toBe(name);
  });

  it("never claims a thumbnail context-action key (those keep precedence)", () => {
    for (const { e } of viewerEvents) expect(matchFileShortcut(e)).toBeNull();
    for (const k of ["q", "t", "p", "s", "b", "l", "a", "d"]) expect(matchViewerShortcut(key(k))).toBeNull();
    expect(matchViewerShortcut(key("T", { shiftKey: true }))).toBeNull();
  });

  it("stays clear of the session runner's keys", () => {
    for (const k of [" ", "n", "+", "="]) expect(matchViewerShortcut(key(k))).toBeNull();
  });

  it("ignores modified letters", () => {
    expect(matchViewerShortcut(key("h", { ctrlKey: true }))).toBeNull();
    expect(matchViewerShortcut(key("G", { shiftKey: true }))).toBeNull();
  });
});
