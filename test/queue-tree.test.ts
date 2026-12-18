import { describe, expect, it } from "vitest";
import * as queue from "refr/server/services/queue";
import type { QueueTreeNode } from "refr/lib/queue-order";

describe("saved queues folder tree", () => {
  const mine = new Set(["QTreeA", "QTreeB", "QTreeC", "QTreeZ"]);
  const shape = (nodes: QueueTreeNode[]): string[] =>
    nodes.flatMap((n) =>
      n.t === "folder"
        ? n.name.startsWith("QFolder") ? [`[${n.name}:${shape(n.children).join(",")}]`] : []
        : mine.has(n.name) ? [n.name] : [],
    );

  it("supports metadata counts, folders, reorder, rename, and delete reconciliation", () => {
    try {
      queue.setQueue(["f1", "f2"]);
      queue.saveQueue("QTreeA");
      queue.setQueue(["f1"]);
      queue.saveQueue("QTreeB");
      queue.setQueue(["f1", "f2", "f3"]);
      queue.saveQueue("QTreeC");

      const meta = new Map(queue.listSavedMeta().map((q) => [q.name, q.count]));
      expect(meta.get("QTreeA")).toBe(2);
      expect(meta.get("QTreeB")).toBe(1);
      expect(meta.get("QTreeC")).toBe(3);
      expect(shape(queue.tree())).toEqual(expect.arrayContaining(["QTreeA", "QTreeB", "QTreeC"]));

      queue.createFolder("QFolder1", null);
      queue.move("s:QTreeB", "QFolder1", null);
      queue.move("s:QTreeC", "QFolder1", "s:QTreeB");
      expect(shape(queue.tree())).toContain("[QFolder1:QTreeC,QTreeB]");

      expect(queue.renameSaved("QTreeC", "QTreeZ")).toBe("QTreeZ");
      expect(shape(queue.tree())).toContain("[QFolder1:QTreeZ,QTreeB]");
      expect(queue.loadQueue("QTreeZ")).toEqual(["f1", "f2", "f3"]);

      queue.deleteSaved("QTreeZ");
      expect(shape(queue.tree())).toContain("[QFolder1:QTreeB]");

      queue.deleteFolder("QFolder1");
      const flat = shape(queue.tree());
      expect(flat).toContain("QTreeB");
      expect(flat.some((s) => s.startsWith("[QFolder1"))).toBe(false);
    } finally {
      for (const n of mine) queue.deleteSaved(n);
      queue.deleteFolder("QFolder1");
      queue.clearQueue();
    }
  });

  it("rejects the reserved 'active' name when saving or renaming", () => {
    expect(() => queue.saveQueue("active")).toThrow(/reserved/);
    expect(() => queue.renameSaved("QTreeA", "active")).toThrow(/reserved/);
  });
});
