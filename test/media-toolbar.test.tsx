import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MediaGrid } from "refr/app/_components/media-grid";
import { TRPCReactProvider } from "refr/trpc/react";

const state = vi.hoisted(() => ({ narrow: false }));

vi.mock("next/navigation", () => ({
  usePathname: () => "/search",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("refr/lib/media-query", async (original) => {
  const mod = await original<typeof import("refr/lib/media-query")>();
  return { ...mod, useMediaQuery: (q: string) => q === mod.NARROW_MEDIA_QUERY && state.narrow };
});

it("places the view options menu button in-line with search on desktop and mobile, with selection actions in a secondary row on mobile", () => {
  try {
    state.narrow = false;
    const desktop = renderToStaticMarkup(
      <TRPCReactProvider>
        <MediaGrid
          source={{ kind: "search", tokens: [] }}
          selection={new Set(["selected"])}
          onSelectionChange={() => undefined}
          toolbarSearch={<input aria-label="Search references" />}
        />
      </TRPCReactProvider>,
    );
    expect(desktop.indexOf('class="gallery-toolbar-primary"')).toBeLessThan(desktop.indexOf('aria-label="Search references"'));
    expect(desktop.indexOf('aria-label="Search references"')).toBeLessThan(desktop.indexOf('aria-label="View options"'));
    expect(desktop.indexOf('aria-label="View options"')).toBeLessThan(desktop.indexOf('class="gallery-toolbar-end"'));
    expect(desktop).not.toContain('class="gallery-toolbar-secondary"');
    for (const label of ["View options", "Select all", "Clear selection", "Selection actions"]) {
      expect(desktop).toContain(label);
    }

    state.narrow = true;
    const mobile = renderToStaticMarkup(
      <TRPCReactProvider>
        <MediaGrid
          source={{ kind: "search", tokens: [] }}
          selection={new Set(["selected"])}
          onSelectionChange={() => undefined}
          toolbarSearch={<input aria-label="Search references" />}
        />
      </TRPCReactProvider>,
    );
    expect(mobile.indexOf('class="gallery-toolbar-primary"')).toBeLessThan(mobile.indexOf('aria-label="Search references"'));
    expect(mobile.indexOf('aria-label="Search references"')).toBeLessThan(mobile.indexOf('aria-label="View options"'));
    expect(mobile.indexOf('aria-label="View options"')).toBeLessThan(mobile.indexOf('class="gallery-toolbar-secondary"'));
    expect(mobile.indexOf('class="gallery-toolbar-secondary"')).toBeLessThan(mobile.indexOf('class="gallery-toolbar-end"'));

    const mobileNoSelection = renderToStaticMarkup(
      <TRPCReactProvider>
        <MediaGrid
          source={{ kind: "search", tokens: [] }}
          selection={new Set()}
          onSelectionChange={() => undefined}
          toolbarSearch={<input aria-label="Search references" />}
        />
      </TRPCReactProvider>,
    );
    expect(mobileNoSelection).toContain('aria-label="View options"');
    expect(mobileNoSelection).not.toContain('class="gallery-toolbar-secondary"');
  } finally {
    state.narrow = false;
  }
});
