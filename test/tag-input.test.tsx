import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const tiState = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as { current: unknown }[],
  sIdx: 0,
  rIdx: 0,
  inputProps: null as null | {
    autoComplete?: string;
    onFocus?: () => void;
    onChange?: (e: { target: { value: string } }) => void;
    onKeyDown?: (e: { key: string; shiftKey?: boolean; preventDefault: () => void; stopPropagation: () => void }) => void;
  },
  // Simulate cached React Query data for term: "" (populated after using `suggest:` in Search)
  cachedByTerm: new Map<string, { name: string; count: number }[]>(),
  pathRows: [] as { name: string; count: number }[],
  filetypeRows: [] as { ext: string; count: number }[],
  pendingEffects: [] as (() => void | (() => void))[],
}));

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = tiState.sIdx++;
      if (!(slot in tiState.states)) {
        tiState.states[slot] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const set = (next: unknown) => {
        tiState.states[slot] =
          typeof next === "function"
            ? (next as (prev: unknown) => unknown)(tiState.states[slot])
            : next;
      };
      return [tiState.states[slot], set];
    },
    useRef: (initial: unknown) => {
      const slot = tiState.rIdx++;
      if (!(slot in tiState.refs)) {
        tiState.refs[slot] = { current: initial };
      }
      return tiState.refs[slot];
    },
    useEffect: (fn: () => void | (() => void)) => {
      tiState.pendingEffects.push(fn);
    },
    useLayoutEffect: () => undefined,
  };
});

vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  return {
    ...runtime,
    jsxDEV: (...args: Parameters<typeof runtime.jsxDEV>) => {
      const [type, props] = args;
      if (type === "input") {
        tiState.inputProps = props as typeof tiState.inputProps;
      }
      return runtime.jsxDEV(...args);
    },
  };
});

vi.mock("refr/trpc/react", () => ({
  api: {
    tags: {
      search: {
        useQuery: (input: { term: string; limit: number }, _opts?: { enabled?: boolean }) => ({
          // React Query still returns cached data even when `enabled` is false
          data: tiState.cachedByTerm.get(input.term),
          isFetched: tiState.cachedByTerm.has(input.term),
        }),
      },
    },
    files: {
      pathComplete: {
        useQuery: () => ({
          data: tiState.pathRows,
          isFetched: true,
        }),
      },
      filetypes: {
        useQuery: () => ({
          data: tiState.filetypeRows,
          isFetched: true,
        }),
      },
    },
  },
}));

import { TagInput } from "refr/app/_components/tag-input";

function flushDebounce() {
  vi.useFakeTimers();
  try {
    const effects = tiState.pendingEffects.splice(0);
    for (const fn of effects) {
      if (fn.toString().includes("stripModifiers")) fn();
    }
    vi.advanceTimersByTime(200);
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  tiState.states = [];
  tiState.refs = [];
  tiState.inputProps = null;
  tiState.cachedByTerm = new Map([
    ["", [{ name: "portrait", count: 42 }, { name: "landscape", count: 18 }]],
    ["por", [{ name: "portrait", count: 42 }]],
  ]);
  tiState.pathRows = [{ name: "refs", count: 10 }];
  tiState.filetypeRows = [
    { ext: "jpg", count: 120 },
    { ext: "png", count: 40 },
    { ext: "gif", count: 8 },
    { ext: "mp4", count: 3 },
  ];
  tiState.pendingEffects = [];
});

describe("TagInput autocomplete visibility", () => {
  it("does not pop up on auto-focus when nothing is typed, even if empty-term tags are cached", () => {
    const onCommit = vi.fn();
    const render = () => {
      tiState.sIdx = 0;
      tiState.rIdx = 0;
      tiState.pendingEffects = [];
      return renderToStaticMarkup(<TagInput autoFocus onCommit={onCommit} />);
    };

    const initial = render();
    expect(tiState.inputProps!.autoComplete).toBe("off");
    expect(initial).not.toContain('role="listbox"');

    // Simulate autoFocus firing onFocus on mount
    tiState.inputProps!.onFocus!();
    const afterFocus = render();
    expect(afterFocus).not.toContain('role="listbox"');
    expect(afterFocus).not.toContain("portrait");

    // Typing opens the dropdown once debounced matches arrive
    tiState.inputProps!.onChange!({ target: { value: "por" } });
    render();
    flushDebounce();
    const afterType = render();
    expect(afterType).toContain('role="listbox"');
    expect(afterType).toContain("portrait");

    // Committing clears raw + debounced immediately so re-focusing does not flash the dropdown back open
    tiState.inputProps!.onKeyDown!({
      key: "Enter",
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    expect(onCommit).toHaveBeenCalledWith("portrait", "portrait");
    render();
    tiState.inputProps!.onFocus!();
    const afterRefocus = render();
    expect(afterRefocus).not.toContain('role="listbox"');
  });

  it("still opens on focus when empty for inputs with keyword or path options", () => {
    const render = () => {
      tiState.sIdx = 0;
      tiState.rIdx = 0;
      tiState.pendingEffects = [];
      return renderToStaticMarkup(
        <TagInput
          onCommit={vi.fn()}
          keywords={["fav", "tagged:yes", "tagged:no"]}
          pathAutocomplete
          suggestAutocomplete
        />,
      );
    };

    render();
    tiState.inputProps!.onFocus!();
    const afterFocus = render();
    expect(afterFocus).toContain('role="listbox"');
    expect(afterFocus).toContain("path:");
    expect(afterFocus).toContain("suggest:");
    // Cached empty-term tag rows still must not leak alongside empty-state keywords
    expect(afterFocus).not.toContain("portrait");
  });

  it("lists filetype:image and filetype:video first, followed by library filetypes", () => {
    const onCommit = vi.fn();
    const render = () => {
      tiState.sIdx = 0;
      tiState.rIdx = 0;
      tiState.pendingEffects = [];
      return renderToStaticMarkup(
        <TagInput
          onCommit={onCommit}
          keywords={["fav", "filetype:image", "filetype:video"]}
          pathAutocomplete
        />,
      );
    };

    render();
    tiState.inputProps!.onChange!({ target: { value: "filetype:" } });
    render();
    flushDebounce();
    const listHtml = render();
    expect(listHtml).toContain("filetype:image");
    expect(listHtml).toContain("filetype:video");
    expect(listHtml).toContain("filetype:jpg");
    expect(listHtml).toContain("filetype:png");
    expect(listHtml).toContain("filetype:gif");
    expect(listHtml).toContain("filetype:mp4");
    expect(listHtml.indexOf("filetype:image")).toBeLessThan(listHtml.indexOf("filetype:video"));
    expect(listHtml.indexOf("filetype:video")).toBeLessThan(listHtml.indexOf("filetype:jpg"));
    expect(listHtml.indexOf("filetype:jpg")).toBeLessThan(listHtml.indexOf("filetype:gif"));

    // Prefix typing narrows cleanly and Enter picks filetype:gif rather than committing literal "filetype:g"
    tiState.inputProps!.onChange!({ target: { value: "filetype:g" } });
    render();
    flushDebounce();
    const filteredHtml = render();
    expect(filteredHtml).toContain("filetype:gif");
    expect(filteredHtml).not.toContain("filetype:jpg");
    expect(filteredHtml).not.toContain("filetype:png");
    tiState.inputProps!.onKeyDown!({
      key: "Enter",
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    expect(onCommit).toHaveBeenCalledWith("filetype:gif", "filetype:gif");
  });

  it("pins semantic search below matching tags, supports ArrowUp wrap and Shift+Enter, and hides for tag modifiers", () => {
    const onCommit = vi.fn();
    const onCommitSemantic = vi.fn();
    const render = () => {
      tiState.sIdx = 0;
      tiState.rIdx = 0;
      tiState.pendingEffects = [];
      return renderToStaticMarkup(
        <TagInput onCommit={onCommit} onCommitSemantic={onCommitSemantic} />,
      );
    };

    render();
    tiState.inputProps!.onChange!({ target: { value: "por" } });
    render();
    flushDebounce();
    const html = render();
    expect(html).toContain("portrait");
    expect(html).toContain("Semantic: ‘por’");
    expect(html).toContain("⇧↵");
    expect(html).toContain("taginput-semantic-footer divided");

    // Shift+Enter commits semantic even though tag "portrait" is highlighted
    tiState.inputProps!.onKeyDown!({
      key: "Enter",
      shiftKey: true,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    expect(onCommitSemantic).toHaveBeenCalledWith("por");
    expect(onCommit).not.toHaveBeenCalled();

    // Type again, ArrowUp wraps from row 0 directly to the pinned semantic row
    onCommitSemantic.mockClear();
    tiState.inputProps!.onChange!({ target: { value: "por" } });
    render();
    flushDebounce();
    render();
    tiState.inputProps!.onKeyDown!({
      key: "ArrowUp",
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    render();
    tiState.inputProps!.onKeyDown!({
      key: "Enter",
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    expect(onCommitSemantic).toHaveBeenCalledWith("por");
    expect(onCommit).not.toHaveBeenCalled();

    // Modifiers hide the semantic footer
    tiState.inputProps!.onChange!({ target: { value: "-por" } });
    render();
    flushDebounce();
    const negHtml = render();
    expect(negHtml).toContain("portrait");
    expect(negHtml).not.toContain("Semantic:");
  });
});
