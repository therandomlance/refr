import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/boards" }));

import { FolderTree } from "refr/app/_components/folder-tree";
import { NewFolderButton, SidePanel } from "refr/app/_components/side-panel";
import { Tree } from "refr/app/_components/tree";
import { TreeRow } from "refr/app/_components/tree-row";
import type { BoardTreeNode } from "refr/lib/boards";
import type { FolderOnlyNode } from "refr/lib/folder-tree";

const noopOps = {
  move: vi.fn(),
  createFolder: vi.fn(),
  renameFolder: vi.fn(),
  deleteFolder: vi.fn(),
};

describe("unified sidebar tree components", () => {
  it("renders FolderTree with SVG carets, folder icons, counts, and no bottom '+ New folder' button", () => {
    const nodes: BoardTreeNode[] = [
      { t: "folder", name: "Studies", children: [{ t: "board", name: "Hands" }] },
      { t: "board", name: "Color" },
    ];
    const html = renderToStaticMarkup(
      <FolderTree
        nodes={nodes}
        storageKey="boards"
        ops={noopOps}
        onOpen={vi.fn()}
        leafMenu={() => []}
        isSelected={(b) => b.name === "Hands"}
        leafCount={(b) => (b.name === "Hands" ? 7 : 3)}
      />,
    );
    expect(html).not.toContain("▾");
    expect(html).not.toContain("▸");
    expect(html).not.toContain("+ New folder");
    expect(html).toContain('aria-label="Collapse Studies"');
    expect(html).toContain('aria-label="Actions for Studies"');
    expect(html).toContain('aria-label="Actions for Hands"');
    expect(html).toContain('class="tree-icon"');
    expect(html).toContain('aria-current="true"');
    expect(html).toContain(">7<");
  });

  it("renders folderOnly mode with pinned header rows and hides carets on leaf folders", () => {
    const nodes: FolderOnlyNode[] = [
      { t: "folder", name: "Warm", children: [{ t: "folder", name: "Skin", children: [] }] },
      { t: "folder", name: "Cool", children: [] },
    ];
    const html = renderToStaticMarkup(
      <FolderTree
        nodes={nodes}
        storageKey="palettes"
        folderOnly
        selectedFolder="Warm/Skin"
        onSelectFolder={vi.fn()}
        folderCount={(_f, path) => (path === "Warm/Skin" ? 4 : 0)}
        ops={noopOps}
        header={
          <>
            <TreeRow name="All palettes" selected={false} onSelect={vi.fn()} count={4} />
            <TreeRow name="Unfiled" selected={false} onSelect={vi.fn()} count={0} />
          </>
        }
      />,
    );
    expect(html).toContain("All palettes");
    expect(html).toContain("Unfiled");
    expect(html).toContain('aria-label="Collapse Warm"');
    expect(html).not.toContain('aria-label="Collapse Cool"');
    expect(html).not.toContain("Drop here");
    expect(html).toContain('title="Warm/Skin"');
    expect(html).toContain('aria-current="true"');
  });

  it("renders SidePanel structured title/actions with NewFolderButton and Tree with unified TreeRow markup", () => {
    const panel = renderToStaticMarkup(
      <SidePanel title="Saved queues" actions={<NewFolderButton onClick={vi.fn()} />}>
        <Tree
          roots={[{ key: "ref", name: "Reference", hasChildren: true, count: 12 }]}
          loadChildren={async () => []}
          selected="ref"
          onSelect={vi.fn()}
          onContext={vi.fn()}
        />
      </SidePanel>,
    );
    expect(panel).toContain("Saved queues");
    expect(panel).toContain('aria-label="New folder"');
    expect(panel).toContain('aria-label="Expand Reference"');
    expect(panel).toContain('aria-label="Actions for Reference"');
    expect(panel).toContain(">12<");
  });
});
