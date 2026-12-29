import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { staticSuggestionOptions } from "refr/app/_components/tag-actions";
import { availableSuggestionScopes, resolveSuggestionScope } from "refr/lib/suggestion-scopes";

it("computes available suggestion scopes by tag depth and resolves fallbacks", () => {
  expect(availableSuggestionScopes(null).map((o) => o.value)).toEqual(["global"]);
  expect(availableSuggestionScopes("art").map((o) => o.value)).toEqual(["global"]);
  expect(availableSuggestionScopes("art/pose").map((o) => o.value)).toEqual([
    "global",
    "withinParent",
    "siblings",
    "excludeRoot",
  ]);
  expect(availableSuggestionScopes("art/pose/standing").map((o) => o.value)).toEqual([
    "global",
    "withinParent",
    "siblings",
    "excludeParent",
    "excludeRoot",
  ]);

  expect(resolveSuggestionScope("excludeParent", "art/pose/standing")).toBe("excludeParent");
  expect(resolveSuggestionScope("excludeParent", "art/pose")).toBe("excludeRoot");
  expect(resolveSuggestionScope("siblings", "art")).toBe("global");
  expect(resolveSuggestionScope("withinParent", "art/pose")).toBe("withinParent");
});

it("keeps suggestion candidates fixed during invalidation but allows manual refresh", async () => {
  const client = new QueryClient();
  const fetch = vi.fn(async () => ["refreshed"]);
  const observer = new QueryObserver(client, {
    queryKey: ["ml", "suggestImagesForTag", "figure"],
    queryFn: fetch, initialData: ["original"], ...staticSuggestionOptions,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await client.invalidateQueries({ queryKey: ["ml"] });
    await client.refetchQueries({ queryKey: ["ml"] });
    expect(fetch).not.toHaveBeenCalled();
    expect(observer.getCurrentResult().data).toEqual(["original"]);
    await observer.refetch();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(observer.getCurrentResult().data).toEqual(["refreshed"]);
  } finally { unsubscribe(); client.clear(); }
});

it("keeps suggest-search pages stable during tag edits and undo, without blocking pagination", async () => {
  const client = new QueryClient();
  const fetch = vi.fn(async ({ pageParam }: { pageParam: number }) => [pageParam]);
  const observer = new InfiniteQueryObserver(client, {
    queryKey: ["search", "query", "suggest:figure"], queryFn: fetch,
    initialPageParam: 0, getNextPageParam: (_last, pages) => pages.length,
    initialData: { pages: [[0]], pageParams: [0] }, ...staticSuggestionOptions,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await client.invalidateQueries({ queryKey: ["search"] });
    await client.refetchQueries({ queryKey: ["search"] });
    expect(fetch).not.toHaveBeenCalled();
    await observer.fetchNextPage();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(observer.getCurrentResult().data?.pages).toEqual([[0], [1]]);
    await client.invalidateQueries({ queryKey: ["search"] });
    expect(fetch).toHaveBeenCalledTimes(1);
    await observer.refetch();
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally { unsubscribe(); client.clear(); }
});

it("does not cancel in-flight static suggest-search pagination when cancelling non-static queries", async () => {
  const client = new QueryClient();
  let resolvePage2!: (v: number[]) => void;
  const fetch = vi.fn(
    ({ pageParam, signal }: { pageParam: number; signal?: AbortSignal }) =>
      new Promise<number[]>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
        resolvePage2 = resolve;
        void pageParam;
      }),
  );
  const observer = new InfiniteQueryObserver(client, {
    queryKey: [["search", "query"], { input: { tokens: [{ kind: "tag", tag: "suggest:figure" }] } }],
    queryFn: fetch,
    initialPageParam: 0,
    getNextPageParam: (_last, pages) => pages.length,
    initialData: { pages: [[0]], pageParams: [0] },
    ...staticSuggestionOptions,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    const nextPromise = observer.fetchNextPage();
    expect(fetch).toHaveBeenCalledTimes(1);
    await client.cancelQueries({
      queryKey: [["search", "query"]],
      predicate: (query) => !query.isStatic(),
    });
    resolvePage2([1]);
    await nextPromise;
    expect(observer.getCurrentResult().data?.pages).toEqual([[0], [1]]);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { unsubscribe(); client.clear(); }
});
