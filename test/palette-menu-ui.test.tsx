import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { MenuItem } from "refr/app/_components/context-menu";

const state = vi.hoisted(() => ({
  hook: 0,
  menu: null as { p: { name: string; folder: string }; x: number; y: number } | null,
  newBoardFor: null as { name: string; colors: string[] } | null,
  items: [] as MenuItem[],
  promptOnSubmit: null as ((value: string) => void) | null,
  addPalette: vi.fn(),
  createBoard: vi.fn((_input: { name: string }, opts?: { onSuccess?: (stored: string) => void }) => {
    opts?.onSuccess?.(_input.name);
  }),
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = state.hook++;
    // index 3 = menu, index 10 = newBoardFor in PalettesPage
    if (index === 3) return [state.menu, (v: typeof state.menu) => { state.menu = v; }];
    if (index === 10) return [state.newBoardFor, (v: typeof state.newBoardFor) => { state.newBoardFor = v; }];
    return [initial, vi.fn()];
  },
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("refr/app/_components/side-panel", () => ({ SidePanel: () => null, NewFolderButton: () => null }));
vi.mock("refr/app/_components/context-menu", () => ({
  ContextMenu: ({ items }: { items: MenuItem[] }) => { state.items = items; return null; },
}));
vi.mock("refr/app/_components/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => children,
  ConfirmDialog: () => null,
  PromptDialog: ({ onSubmit }: { onSubmit: (value: string) => void }) => {
    state.promptOnSubmit = onSubmit;
    return null;
  },
}));
vi.mock("refr/trpc/react", () => {
  const mutation = () => ({ isPending: false, mutate: vi.fn() });
  return {
    api: {
      useUtils: () => ({ boards: { invalidate: vi.fn() } }),
      palettes: {
        list: {
          useQuery: () => ({
            data: {
              items: [{ name: "Warm sunset", folder: "", colors: ["#ff6633", "#221133"], mtime: 100 }],
              folders: [],
            },
          }),
        },
        tree: { useQuery: () => ({ data: [] }) },
        save: { useMutation: mutation },
        delete: { useMutation: mutation },
        extract: { useMutation: mutation },
        move: { useMutation: mutation },
        createFolder: { useMutation: mutation },
        renameFolder: { useMutation: mutation },
        deleteFolder: { useMutation: mutation },
        moveFolder: { useMutation: mutation },
      },
      boards: {
        list: { useQuery: () => ({ data: [{ name: "Mood A", count: 2, hidden: 0, mtime: 10 }] }) },
        addPalette: { useMutation: () => ({ isPending: false, mutate: state.addPalette }) },
        create: { useMutation: () => ({ isPending: false, mutate: state.createBoard }) },
      },
    },
  };
});

import PalettesPage from "refr/app/(app)/palettes/page";

it("adds a palette to an existing board or creates a new board from its context menu", () => {
  const render = () => { state.hook = 0; renderToStaticMarkup(<PalettesPage />); };
  state.menu = { p: { name: "Warm sunset", folder: "" }, x: 10, y: 20 };
  render();

  const addItem = state.items.find((i) => i !== "sep" && i.label === "Add to board");
  if (!addItem || addItem === "sep" || !("submenu" in addItem)) {
    throw new Error("Add to board submenu missing");
  }
  expect(addItem.submenu.map((s) => (s === "sep" ? "---" : s.label))).toEqual(["Mood A", "New board…"]);

  const existing = addItem.submenu[0]!;
  if (existing !== "sep" && "onClick" in existing) existing.onClick();
  expect(state.addPalette).toHaveBeenLastCalledWith({
    name: "Mood A",
    palette: { name: "Warm sunset", colors: ["#ff6633", "#221133"] },
  });

  const newBoard = addItem.submenu[1]!;
  if (newBoard !== "sep" && "onClick" in newBoard) newBoard.onClick();
  render();
  state.promptOnSubmit?.("Fresh board");
  expect(state.createBoard).toHaveBeenCalledTimes(1);
  expect(state.addPalette).toHaveBeenLastCalledWith({
    name: "Fresh board",
    palette: { name: "Warm sunset", colors: ["#ff6633", "#221133"] },
  });
});
