import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SuggestedTagGroup } from "refr/lib/tag-prompt";

const vState = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as { current: unknown }[],
  sIdx: 0,
  rIdx: 0,
  items: [
    { id: "v1", mediaType: "image", width: 800, height: 600, duration: null, mtime: 100 },
    { id: "v2", mediaType: "image", width: 800, height: 600, duration: null, mtime: 200 },
  ],
  existingTags: ["existing"] as string[],
  suggested: [
    { root: "art", tags: [{ tag: "art/portrait", score: 0.9 }, { tag: "art", score: 0.8 }] },
    { root: "lighting", tags: [{ tag: "lighting/warm", score: 0.7 }] },
  ] as SuggestedTagGroup[],
  setTagsMutate: vi.fn(),
  tagInputProps: null as null | {
    autoFocus?: boolean;
    onCommit: (v: string) => void;
    onEmptyEnter?: () => void;
    onEmptyArrow?: (dir: -1 | 1) => void;
    onEscape?: () => void;
  },
  buttons: new Map<string, () => void>(),
  cleanups: [] as (() => void)[],
  isPhone: false,
  isCoarse: false,
  suggestionBlacklist: [] as { tag: string; includeChildren: boolean }[],
}));

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = vState.sIdx++;
      if (!(slot in vState.states)) {
        vState.states[slot] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const set = (next: unknown) => {
        vState.states[slot] =
          typeof next === "function"
            ? (next as (prev: unknown) => unknown)(vState.states[slot])
            : next;
      };
      return [vState.states[slot], set];
    },
    useRef: (initial: unknown) => {
      const slot = vState.rIdx++;
      if (!(slot in vState.refs)) {
        vState.refs[slot] = { current: initial };
      }
      return vState.refs[slot];
    },
    useEffect: (fn: () => void | (() => void)) => {
      // Capture cleanup callbacks for unmount simulation without running DOM effects in node
      if (fn.toString().includes("flushQueued") && fn.toString().includes("() => () =>")) {
        const cleanup = fn();
        if (typeof cleanup === "function") vState.cleanups.push(cleanup);
      }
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
      const p = props as { "aria-label"?: string; onClick?: () => void };
      if (type === "button" && p["aria-label"] && p.onClick) {
        vState.buttons.set(p["aria-label"], p.onClick);
      }
      return runtime.jsxDEV(...args);
    },
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("refr/lib/media-query", async (original) => {
  const mod = await original<typeof import("refr/lib/media-query")>();
  return {
    ...mod,
    useMediaQuery: (q: string) =>
      (q === mod.PHONE_MEDIA_QUERY && vState.isPhone) ||
      (q === "(pointer: coarse)" && vState.isCoarse),
  };
});

vi.mock("refr/lib/persistent-state", () => ({
  usePersistentBoolean: (key: string) => [key === "refr:viewer-right", vi.fn()],
  usePersistentNumber: (_key: string, initial: number) => [initial, vi.fn()],
  usePersistentStringSet: () => [new Set<string>(), vi.fn()],
}));

vi.mock("refr/app/_components/viewer-store", () => ({
  useViewerList: () => ({ items: vState.items, loadMore: null, hasMore: false }),
}));

vi.mock("refr/app/_components/tag-actions", () => ({
  useTagEdit: () => ({ isPending: false, mutate: vState.setTagsMutate, mutateAsync: vi.fn(), invalidate: vi.fn() }),
}));

vi.mock("refr/app/_components/action-feedback", () => ({
  useActionFeedback: () => vi.fn(),
}));

vi.mock("refr/app/_components/tag-input", () => ({
  TagInput: (props: {
    autoFocus?: boolean;
    onCommit: (v: string) => void;
    onEmptyEnter?: () => void;
    onEmptyArrow?: (dir: -1 | 1) => void;
    onEscape?: () => void;
  }) => {
    vState.tagInputProps = props;
    return <input data-testid="viewer-tag-input" />;
  },
}));

vi.mock("refr/trpc/react", () => ({
  api: {
    useUtils: () => ({
      files: { invalidate: vi.fn() },
      search: { invalidate: vi.fn() },
      duplicates: { invalidate: vi.fn() },
    }),
    files: {
      byId: { useQuery: () => ({ data: undefined, isPlaceholderData: false, isError: false, refetch: vi.fn() }) },
      setFavorite: { useMutation: () => ({ mutate: vi.fn() }) },
    },
    settings: {
      get: {
        useQuery: () => ({
          data: vState.suggestionBlacklist.length > 0 ? { ml: { suggestionBlacklist: vState.suggestionBlacklist } } : undefined,
        }),
      },
    },
    ml: {
      ready: { useQuery: () => ({ data: { state: "ready" } }) },
      suggestTagGroupsForFile: { useQuery: () => ({ data: vState.suggested }) },
    },
    tags: {
      forFiles: { useQuery: () => ({ data: vState.existingTags }) },
    },
    clusters: {
      hasGroups: { useQuery: () => ({ data: false }) },
      forFile: { useQuery: () => ({ data: [] }) },
    },
    duplicates: { unhide: { useMutation: () => ({ mutate: vi.fn() }) } },
  },
}));

import { Viewer } from "refr/app/_components/viewer";

beforeEach(() => {
  vState.states = [];
  vState.refs = [];
  vState.setTagsMutate.mockReset();
  vState.buttons.clear();
  vState.cleanups = [];
  vState.isPhone = false;
  vState.isCoarse = false;
  vi.stubGlobal("window", {
    location: { search: "?v=v1", pathname: "/search" },
    history: { replaceState: vi.fn() },
  });
});

describe("Viewer sidebar tag queuing", () => {
  it("queues added tags without mutating until closing or moving to the next image", () => {
    const onClose = vi.fn();
    const render = () => {
      vState.sIdx = 0;
      vState.rIdx = 0;
      vState.buttons.clear();
      return renderToStaticMarkup(<Viewer fileId="v1" onClose={onClose} />);
    };

    const initialHtml = render();
    expect(initialHtml).toContain("existing");
    expect(initialHtml).toContain("+ portrait");
    expect(initialHtml).toContain("+ warm");

    // Queue two tags — no server mutation fires yet
    vState.tagInputProps!.onCommit("art/portrait");
    vState.tagInputProps!.onCommit("lighting/warm");
    expect(vState.setTagsMutate).not.toHaveBeenCalled();

    const queuedHtml = render();
    expect(queuedHtml).toContain("art/portrait");
    expect(queuedHtml).toContain("lighting/warm");
    expect(queuedHtml).toContain('aria-label="Remove queued tag art/portrait"');
    // Queued tags and their ancestors disappear from suggestions immediately
    expect(queuedHtml).not.toContain("+ portrait");
    expect(queuedHtml).not.toContain("+ warm");

    // Unstage one tag before moving on
    vState.buttons.get("Remove queued tag lighting/warm")!();
    render();

    // Move to next image → flushes remaining queued tags for v1 automatically without confirmation
    vState.buttons.get("Next image")!();
    expect(vState.setTagsMutate).toHaveBeenCalledExactlyOnceWith({
      fileIds: ["v1"],
      add: ["art/portrait"],
      remove: [],
    });

    // Queue a tag on v2, then close viewer → flushes queued tags for v2 automatically
    vState.setTagsMutate.mockClear();
    render();
    vState.tagInputProps!.onCommit("lighting/warm");
    expect(vState.setTagsMutate).not.toHaveBeenCalled();
    render();
    vState.buttons.get("Close viewer")!();
    expect(vState.setTagsMutate).toHaveBeenCalledExactlyOnceWith({
      fileIds: ["v2"],
      add: ["lighting/warm"],
      remove: [],
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("auto-focuses the tag input on open, closes & applies on empty Enter, and navigates on empty arrow keys", () => {
    const onClose = vi.fn();
    const render = () => {
      vState.sIdx = 0;
      vState.rIdx = 0;
      vState.buttons.clear();
      return renderToStaticMarkup(<Viewer fileId="v1" onClose={onClose} />);
    };

    render();
    expect(vState.tagInputProps!.autoFocus).toBe(true);

    // Queue a tag, then press Right arrow on empty box → flushes and moves to v2
    vState.tagInputProps!.onCommit("art/portrait");
    render();
    vState.tagInputProps!.onEmptyArrow!(1);
    expect(vState.setTagsMutate).toHaveBeenCalledExactlyOnceWith({
      fileIds: ["v1"],
      add: ["art/portrait"],
      remove: [],
    });

    // On v2, queue a tag and hit Enter on empty box → flushes and closes viewer
    vState.setTagsMutate.mockClear();
    render();
    vState.tagInputProps!.onCommit("lighting/warm");
    render();
    vState.tagInputProps!.onEmptyEnter!();
    expect(vState.setTagsMutate).toHaveBeenCalledExactlyOnceWith({
      fileIds: ["v2"],
      add: ["lighting/warm"],
      remove: [],
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Touch / coarse pointer avoids auto-popping the virtual keyboard
    vState.isCoarse = true;
    render();
    expect(vState.tagInputProps!.autoFocus).toBe(false);
  });

  it("overrides an already-pending parent tag when a child tag is staged in the sidebar", () => {
    const render = () => {
      vState.sIdx = 0;
      vState.rIdx = 0;
      vState.buttons.clear();
      return renderToStaticMarkup(<Viewer fileId="v1" onClose={vi.fn()} />);
    };

    render();
    vState.tagInputProps!.onCommit("art");
    const withParent = render();
    expect(withParent).toContain('aria-label="Remove queued tag art"');

    vState.tagInputProps!.onCommit("art/portrait");
    const withChild = render();
    expect(withChild).toContain('aria-label="Remove queued tag art/portrait"');
    expect(withChild).not.toContain('aria-label="Remove queued tag art"');

    // Moving on flushes only the child tag
    vState.buttons.get("Next image")!();
    expect(vState.setTagsMutate).toHaveBeenCalledExactlyOnceWith({
      fileIds: ["v1"],
      add: ["art/portrait"],
      remove: [],
    });
  });

  it("ignores staging a parent tag when the image already carries a descendant tag", () => {
    const prev = vState.existingTags;
    vState.existingTags = ["fanart/bna/michiru"];
    try {
      const render = () => {
        vState.sIdx = 0;
        vState.rIdx = 0;
        vState.buttons.clear();
        return renderToStaticMarkup(<Viewer fileId="v1" onClose={vi.fn()} />);
      };

      render();
      vState.tagInputProps!.onCommit("fanart/bna");
      const after = render();
      expect(after).not.toContain('aria-label="Remove queued tag fanart/bna"');
    } finally {
      vState.existingTags = prev;
    }
  });

  it("does not flush prematurely when pressing Previous on the first image", () => {
    const render = () => {
      vState.sIdx = 0;
      vState.rIdx = 0;
      vState.buttons.clear();
      return renderToStaticMarkup(<Viewer fileId="v1" onClose={vi.fn()} />);
    };

    render();
    vState.tagInputProps!.onCommit("art/portrait");
    render();
    vState.buttons.get("Previous image")!();
    expect(vState.setTagsMutate).not.toHaveBeenCalled();
  });

  it("renders sidebar in-flow without overlay backdrop on tablet/desktop, and as overlay on phones", () => {
    const render = () => {
      vState.sIdx = 0;
      vState.rIdx = 0;
      vState.buttons.clear();
      return renderToStaticMarkup(<Viewer fileId="v1" onClose={vi.fn()} />);
    };

    vState.isPhone = false;
    const tabletHtml = render();
    expect(tabletHtml).toContain('class="vside"');
    expect(tabletHtml).not.toContain('class="vside-backdrop"');

    vState.isPhone = true;
    const phoneHtml = render();
    expect(phoneHtml).toContain('class="vside-backdrop"');
  });

  it("hides suggestion-blacklisted tags (tag+children and tag-only) in the viewer suggestion panel", () => {
    const prevSuggested = vState.suggested;
    const prevBlacklist = vState.suggestionBlacklist;
    vState.suggested = [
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
    vState.suggestionBlacklist = [
      { tag: "meta", includeChildren: true },
      { tag: "style", includeChildren: false },
    ];
    try {
      vState.sIdx = 0;
      vState.rIdx = 0;
      vState.buttons.clear();
      const html = renderToStaticMarkup(<Viewer fileId="v1" onClose={vi.fn()} />);
      expect(html).not.toContain('title="meta"');
      expect(html).not.toContain('title="meta/wip"');
      expect(html).not.toContain('title="style"');
      expect(html).toContain('title="style/painterly"');
    } finally {
      vState.suggested = prevSuggested;
      vState.suggestionBlacklist = prevBlacklist;
    }
  });
});
