import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { db } from "refr/server/db";
import * as config from "refr/server/services/config";
import { thumbPath } from "refr/server/services/thumbs";

const state = vi.hoisted(() => ({
  thumbRunning: false,
  drainHooks: new Map<string, () => void>(),
  rebuildCalls: 0,
  onRebuild: null as (() => void) | null,
}));

vi.mock("refr/server/services/thumbs", async (original) => {
  const actual = await original<typeof import("refr/server/services/thumbs")>();
  return {
    ...actual,
    thumbStatus: () => ({ running: state.thumbRunning, pending: state.thumbRunning ? 1 : 0, processed: 0, total: state.thumbRunning ? 1 : 0 }),
    registerOnThumbDrain: (key: string, cb: () => void) => {
      state.drainHooks.set(key, cb);
    },
    unregisterOnThumbDrain: (key: string) => {
      state.drainHooks.delete(key);
    },
  };
});

vi.mock("refr/server/services/clusters", async (original) => {
  const actual = await original<typeof import("refr/server/services/clusters")>();
  return {
    ...actual,
    rebuildIfStale: vi.fn(async () => {
      state.rebuildCalls++;
      state.onRebuild?.();
      return true;
    }),
  };
});

import * as ml from "refr/server/services/ml";
import { refreshVisualGroupsAfterScan } from "refr/server/services/scheduler";

const PREFIX = "sched_vg_";

function fakeVec(seed: number): number[] {
  const v = Array.from({ length: 8 }, (_, i) => Math.sin((seed + 1) * (i + 1)));
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

function fireThumbDrain() {
  state.thumbRunning = false;
  for (const hook of [...state.drainHooks.values()]) hook();
}

describe("nightly visual groups scheduler refresh", () => {
  let stub: http.Server;
  let holdImages = false;
  let releaseImages: (() => void) | undefined;
  let prevMl: config.Config["ml"];
  const createdThumbPaths: string[] = [];

  beforeAll(async () => {
    prevMl = config.get().ml;
    stub = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { paths?: string[] };
        if (req.url === "/health") {
          const cfg = config.get().ml;
          res.end(JSON.stringify({ status: "ready", device: "cpu", model: `${cfg.model}__${cfg.pretrained}` }));
        } else if (req.url === "/embed/image") {
          const paths = parsed.paths ?? [];
          const reply = () =>
            res.end(JSON.stringify({ vectors: paths.map((_, i) => fakeVec(i)), kept: paths.map((_, i) => i) }));
          if (holdImages) releaseImages = reply;
          else reply();
        } else {
          res.end(JSON.stringify({ vectors: [] }));
        }
      });
    });
    await new Promise<void>((resolve) => stub.listen(0, resolve));
    const port = (stub.address() as { port: number }).port;
    config.patch({ ml: { enabled: true, autoCluster: true, port } });
    ml._setStateForTest("ready");
  });

  beforeEach(() => {
    state.thumbRunning = false;
    state.drainHooks.clear();
    state.rebuildCalls = 0;
    state.onRebuild = null;
    holdImages = false;
    releaseImages = undefined;
  });

  afterAll(async () => {
    config.patch({ ml: prevMl });
    for (const p of createdThumbPaths) fs.rmSync(p, { force: true });
    await db.file.deleteMany({ where: { id: { startsWith: PREFIX } } });
    stub.close();
  });

  async function seedUnembeddedFile(id: string) {
    await db.file.upsert({
      where: { id },
      create: { id, size: 100n, mtime: new Date(), mediaType: "image" },
      update: {},
    });
    await db.fileEmbedding.deleteMany({ where: { fileId: id } });
    const tp = thumbPath(id);
    fs.mkdirSync(path.dirname(tp), { recursive: true });
    fs.writeFileSync(tp, "stub thumb");
    createdThumbPaths.push(tp);
  }

  it("waits for the boot 'embeddings' drain hook pass to finish before rebuilding visual groups", async () => {
    const fileId = `${PREFIX}drain_race`;
    await seedUnembeddedFile(fileId);

    // Boot & scanner register the 'embeddings' hook BEFORE the scheduler registers 'scheduler:autoCluster'.
    state.drainHooks.set("embeddings", () => {
      void ml.enqueueEmbeddings();
    });
    state.thumbRunning = true;

    await refreshVisualGroupsAfterScan();
    expect(state.rebuildCalls).toBe(0);
    expect(state.drainHooks.has("scheduler:autoCluster")).toBe(true);

    holdImages = true;
    let embeddedAtRebuild = false;
    state.onRebuild = () => {
      // Captured right when rebuildIfStale is invoked: embedding must already be persisted.
      embeddedAtRebuild = !releaseImages;
    };

    // Thumbs drain: 'embeddings' fires first and starts the sidecar request, then 'scheduler:autoCluster' fires.
    fireThumbDrain();

    await expect.poll(() => !!releaseImages).toBe(true);
    // Give microtasks a chance to flush: rebuildIfStale must NOT have fired while embeddings are still in flight.
    await new Promise((r) => setTimeout(r, 30));
    expect(state.rebuildCalls).toBe(0);
    expect(await db.fileEmbedding.findUnique({ where: { fileId } })).toBeNull();

    // Release the sidecar embedding response -> embedding finishes -> rebuildIfStale fires.
    holdImages = false;
    const finish = releaseImages!;
    releaseImages = undefined;
    finish();

    await expect.poll(() => state.rebuildCalls).toBe(1);
    expect(embeddedAtRebuild).toBe(true);
    expect(await db.fileEmbedding.findUnique({ where: { fileId } })).not.toBeNull();

    // The one-shot scheduler hook was unregistered, so a later thumb drain does not re-trigger it.
    expect(state.drainHooks.has("scheduler:autoCluster")).toBe(false);
    fireThumbDrain();
    await new Promise((r) => setTimeout(r, 20));
    expect(state.rebuildCalls).toBe(1);
  });

  it("waits for an already-running embedding pass even when thumbs are no longer running", async () => {
    const fileId = `${PREFIX}already_drained`;
    await seedUnembeddedFile(fileId);

    holdImages = true;
    const embedPromise = ml.enqueueEmbeddings();
    await expect.poll(() => !!releaseImages).toBe(true);

    // Thumbs already finished before refreshVisualGroupsAfterScan() ran, while embeddings are in flight.
    const refreshPromise = refreshVisualGroupsAfterScan();
    await new Promise((r) => setTimeout(r, 30));
    expect(state.rebuildCalls).toBe(0);

    holdImages = false;
    const finish = releaseImages!;
    releaseImages = undefined;
    finish();

    await Promise.all([embedPromise, refreshPromise]);
    expect(state.rebuildCalls).toBe(1);
    expect(await db.fileEmbedding.findUnique({ where: { fileId } })).not.toBeNull();
  });

  it("re-defers to thumb drain if thumbnails restart while embeddings are running", async () => {
    const fileId = `${PREFIX}restart_thumbs`;
    await seedUnembeddedFile(fileId);

    holdImages = true;
    const embedPromise = ml.enqueueEmbeddings();
    await expect.poll(() => !!releaseImages).toBe(true);

    const refreshPromise = refreshVisualGroupsAfterScan();
    await new Promise((r) => setTimeout(r, 20));
    expect(state.rebuildCalls).toBe(0);

    // Simulate thumbnails starting again mid-embedding (causing enqueueEmbeddings to yield early).
    state.thumbRunning = true;
    holdImages = false;
    const finish = releaseImages!;
    releaseImages = undefined;
    finish();

    await Promise.all([embedPromise, refreshPromise]);
    // Must have re-deferred instead of rebuilding while thumbs were active.
    expect(state.rebuildCalls).toBe(0);
    expect(state.drainHooks.has("scheduler:autoCluster")).toBe(true);

    // Once thumbs drain, embeddings complete and visual groups rebuild.
    fireThumbDrain();
    await expect.poll(() => state.rebuildCalls).toBe(1);
  });
});
