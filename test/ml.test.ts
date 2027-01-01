import { describe, expect, it, afterAll, vi } from "vitest";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { db } from "refr/server/db";
import * as config from "refr/server/services/config";
import * as ml from "refr/server/services/ml";
import { semanticSearch, suggestSearch, vectorSearch } from "refr/server/services/semantic";
import { merge, rename, setTags } from "refr/server/services/tags";
import { paths } from "refr/server/services/dataDir";
import { saveRules } from "refr/server/services/tagRules";
import { makeToken } from "refr/server/services/search";
import { thumbPath } from "refr/server/services/thumbs";
import { decodeEmbeddingVector, encodeFloat16 } from "refr/lib/float16";

async function fid(hash: string): Promise<number> {
  return (await db.file.findUniqueOrThrow({ where: { hash }, select: { id: true } })).id;
}

// deterministic test vectors
let vecDim = 768;
function vec(seed: number, dim = vecDim): number[] {
  const v = Array.from({ length: dim }, (_, i) => Math.sin(seed * (i + 1)));
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / norm);
}

let holdImages = false;
let releaseImages: (() => void) | undefined;
let releaseImagesQueue: (() => void)[] = [];
let inFlightImages = 0;
let maxInFlightImages = 0;
let failNextImageBatch = false;
let healthEmbedBatchSize: number | undefined;
let lastSharedStatusUrl: string | undefined;
let lastSharedWarmBody: Record<string, unknown> | undefined;
let binaryImages = false;
let imageBatchSizes: number[] = [];
let holdTexts = false;
let releaseTexts: (() => void) | undefined;
let textBatches = 0;
let lastKnn: { vector: number[]; excludeIds?: string[]; includeIds?: string[] } | undefined;
let lastSuggestImages: {
  tag: string;
  mode: string;
  k: number;
  skip: number;
  scope?: string;
  excludeTag?: string;
  excludeTags?: string[];
  excludeIds?: string[];
  denyIds?: string[];
  includeIds?: string[];
  exclusivityTraining?: boolean;
} | undefined;
let lastSuggestTags: { vector?: number[]; vectors?: number[][]; excludeNames: string[]; limit?: number; perGroup?: number } | undefined;
let sharedSuggestReady = false;
let sharedWarmCount = 0;
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const parsed = JSON.parse(body || "{}") as { texts?: string[]; paths?: string[]; encoding?: string };
    if (req.url === "/health") {
      res.end(JSON.stringify({
        status: "ready",
        device: "cpu",
        model: mlModel(),
        ...(healthEmbedBatchSize !== undefined ? { embedBatchSize: healthEmbedBatchSize } : {}),
      }));
    } else if (req.url === "/embed/text") {
      textBatches++;
      const reply = () => res.end(JSON.stringify({ vectors: (parsed.texts ?? []).map((t) => vec(t.length % 97)) }));
      if (holdTexts) releaseTexts = reply;
      else reply();
    } else if (req.url === "/embed/image") {
      const paths = parsed.paths ?? [];
      imageBatchSizes.push(paths.length);
      inFlightImages++;
      if (inFlightImages > maxInFlightImages) maxInFlightImages = inFlightImages;
      const reply = () => {
        inFlightImages--;
        if (failNextImageBatch) {
          failNextImageBatch = false;
          res.statusCode = 500;
          res.end("transient error");
          return;
        }
        const vecs = paths.map((p) => vec(p.length % 97));
        const kept = paths.map((_, i) => i);
        if (binaryImages && parsed.encoding === "f32b64") {
          const flat = new Float32Array(vecs.length * vecDim);
          for (let i = 0; i < vecs.length; i++) flat.set(vecs[i]!, i * vecDim);
          const b64 = Buffer.from(flat.buffer, flat.byteOffset, flat.byteLength).toString("base64");
          res.end(JSON.stringify({ vectorsB64: b64, dim: vecDim, kept }));
        } else {
          res.end(JSON.stringify({ vectors: vecs, kept }));
        }
      };
      if (holdImages) {
        releaseImages = reply;
        releaseImagesQueue.push(reply);
      } else {
        reply();
      }
    } else if (req.url === "/knn") {
      lastKnn = parsed as unknown as typeof lastKnn;
      res.end(JSON.stringify([]));
    } else if (req.url === "/suggest/images") {
      const r = parsed as unknown as NonNullable<typeof lastSuggestImages>;
      lastSuggestImages = r;
      const pool = r.includeIds ?? ["mlf0", "mlf2", "mlf4", "mlf6", "mlf8"];
      const excl = new Set(r.excludeIds ?? []);
      const filtered = pool.filter((id) => !excl.has(id));
      const slice = filtered.slice(r.skip ?? 0, (r.skip ?? 0) + (r.k ?? 60));
      res.end(JSON.stringify(slice.map((fileId, i) => ({ fileId, score: 1 - i * 0.05 }))));
    } else if (req.url === "/suggest/tags") {
      const r = parsed as unknown as NonNullable<typeof lastSuggestTags>;
      lastSuggestTags = r;
      if (!sharedSuggestReady) {
        res.end(JSON.stringify({ ready: false }));
      } else if (r.perGroup !== undefined && r.perGroup !== null) {
        res.end(JSON.stringify({
          ready: true,
          groups: [{ root: "shared", tags: [{ tag: "shared/hit", score: 0.94 }] }],
        }));
      } else {
        res.end(JSON.stringify({
          ready: true,
          tags: [{ tag: "shared/hit", score: 0.94 }],
        }));
      }
    } else if (req.url === "/shared/warm") {
      sharedWarmCount++;
      lastSharedWarmBody = parsed;
      res.end(JSON.stringify({ started: false, ready: true, training: false, trainedTags: 4, graphLoaded: true, graphFileExists: true, graphFiles: 10 }));
    } else if (req.url?.startsWith("/shared/status")) {
      lastSharedStatusUrl = req.url;
      res.end(JSON.stringify({ ready: true, training: false, trainedTags: 4, graphLoaded: true, graphFileExists: true, graphFiles: 10 }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
});

function portOf(server: http.Server): number {
  return (server.address() as { port: number }).port;
}

describe("ml (stub sidecar)", () => {
  it("setup stub + enable", async () => {
    await new Promise<void>((r) => stub.listen(0, r));
    config.patch({ ml: { enabled: true, port: portOf(stub), tagModel: "local" } });
    ml._setStateForTest("ready");

    await db.file.create({ data: { hash: "ml1", size: 1, mtime: new Date(), mediaType: "image" } });
    await setTags(["ml1"], ["mltag"], []);
  });
  afterAll(async () => {
    await ml.enqueueTagVectors();
    config.patch({ ml: { enabled: false } });
    stub.close();
  });

  it("reports actual embedding activity, not incomplete coverage", async () => {
    const ids = ["ml-progress-ready", "ml-progress-no-thumb", "ml-progress-old-model"];
    await db.file.createMany({ data: ids.map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" })) });
    await db.fileEmbedding.create({ data: { fileId: await fid(ids[2]!), vector: encodeFloat16(new Float32Array(vec(1))), model: "old-model" } });
    const before = await ml.status();
    expect(before.embeddingRunning).toBe(false);
    expect(before.embedded).toBe(await db.fileEmbedding.count({ where: { model: mlModel() } }));

    const thumb = thumbPath(ids[0]!);
    fs.mkdirSync(path.dirname(thumb), { recursive: true });
    fs.writeFileSync(thumb, "stub thumbnail");
    holdImages = true;
    const run = ml.enqueueEmbeddings();
    try {
      await expect.poll(() => !!releaseImages).toBe(true);
      expect((await ml.status()).embeddingRunning).toBe(true);
      await ml.enqueueEmbeddings(); // already running: must not start a second worker
      expect(releaseImages).toBeDefined(); // …only queue a follow-up sweep
    } finally {
      holdImages = false;
      releaseImages?.();
      releaseImages = undefined;
      await run;
      fs.rmSync(thumb, { force: true });
    }
    // the queued follow-up sweep finds nothing new and exits
    await expect.poll(async () => (await ml.status()).embeddingRunning).toBe(false);
    const after = await ml.status();
    expect(after.embedded).toBe(before.embedded + 1);
    expect(after.embedded).toBeLessThan(after.total);
    expect(await db.fileEmbedding.findUnique({ where: { fileId: await fid(ids[1]!) } })).toBeNull();
  });

  it("suggestForFiles queries the normalised mean embedding, excluding the files", async () => {
    const model = mlModel();
    await db.file.createMany({ data: ["mlb1", "mlb2", "mlb3"].map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" })) });
    await db.fileEmbedding.createMany({ data: [
      { fileId: await fid("mlb1"), vector: Buffer.from(new Float32Array(vec(3)).buffer), fmt: 0, model },
      { fileId: await fid("mlb2"), vector: Buffer.from(new Float32Array(vec(5)).buffer), fmt: 0, model },
      { fileId: await fid("mlb3"), vector: Buffer.from(new Float32Array(vec(7)).buffer), fmt: 0, model: "old-model" },
    ] });
    lastKnn = undefined;
    await ml.suggestForFiles(["mlb1", "mlb2", "mlb3"]);
    const a = vec(3);
    const b = vec(5);
    const sum = a.map((x, i) => x + b[i]!);
    const n = Math.hypot(...sum);
    expect(lastKnn!.vector[0]).toBeCloseTo(sum[0]! / n, 5);
    expect(lastKnn!.vector[100]).toBeCloseTo(sum[100]! / n, 5);
    expect(lastKnn!.excludeIds).toEqual(["mlb1", "mlb2", "mlb3"]);
    expect(await ml.suggestForFiles(["mlb3"])).toEqual([]); // stale-model only → nothing to query
  });

  it("combined tag vector: cold start = text embedding; cache invalidated by deletion", async () => {
    const tag = await db.tag.findUnique({ where: { name: "mltag" } });
    const v1 = await ml.tagVector(tag!.id);
    expect(v1).not.toBeNull();
    const norm = Math.sqrt(v1!.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 3);

    // invalidate → row deleted → next call recomputes
    await ml.invalidateTagVectors(["mltag"]);
    const gone = await db.tagVector.findUnique({ where: { tagId: tag!.id } });
    expect(gone).toBeNull();
    await ml.tagVector(tag!.id);
    const cached = await db.tagVector.findUnique({ where: { tagId: tag!.id } });
    expect(cached).not.toBeNull();
  });

  it("setTags invalidates only changed tags and their ancestors, keeping unrelated tags cached", async () => {
    const id = "ml-selective-inv";
    await db.file.create({ data: { hash: id, size: 1, mtime: new Date(), mediaType: "image" } });
    await setTags([id], ["selkeep/one", "selparent/a"], []);
    const keepTag = await db.tag.findUnique({ where: { name: "selkeep/one" } });
    const parentTag = await db.tag.findUnique({ where: { name: "selparent/a" } });
    try {
      await ml.tagVector(keepTag!.id);
      await ml.tagVector(parentTag!.id);
      expect(await db.tagVector.findUnique({ where: { tagId: keepTag!.id } })).not.toBeNull();
      expect(await db.tagVector.findUnique({ where: { tagId: parentTag!.id } })).not.toBeNull();

      // Adding a new tag on the same file must NOT wipe selkeep/one or selparent/a
      await setTags([id], ["seladded/leaf"], []);
      expect(await db.tagVector.findUnique({ where: { tagId: keepTag!.id } })).not.toBeNull();
      expect(await db.tagVector.findUnique({ where: { tagId: parentTag!.id } })).not.toBeNull();

      // Removing selparent/a invalidates selparent/a while keeping selkeep/one cached
      await setTags([id], [], ["selparent/a"]);
      expect(await db.tagVector.findUnique({ where: { tagId: parentTag!.id } })).toBeNull();
      expect(await db.tagVector.findUnique({ where: { tagId: keepTag!.id } })).not.toBeNull();
    } finally {
      await db.file.deleteMany({ where: { hash: id } });
      await db.tag.deleteMany({ where: { name: { in: ["selkeep/one", "selparent/a", "seladded/leaf"] } } });
    }
  });

  it("suggestTagsForFile excludes tags already on the file", async () => {
    await setTags(["ml1"], ["other"], []);
    const out = await ml.suggestTagsForFile("ml1");
    expect(out.every((s) => s.tag !== "mltag" && s.tag !== "other")).toBe(true);
  });

  it("suggestTagGroupsForFile groups suggestions by top-level tag with per-group limits and skips unused tags", async () => {
    const id = "grp-img";
    const otherId = "grp-img-other";
    const rootId = "grp-img-root";
    const names = [
      "grp-art",
      "grp-art/a",
      "grp-art/b",
      "grp-art/c",
      "grp-ref/pose",
      "grp-ref/hand",
      "grp-flat",
    ];
    const orphanName = "grp-typo/deleted";
    await db.file.createMany({
      data: [
        { hash: id, size: 1, mtime: new Date(), mediaType: "image" },
        { hash: otherId, size: 1, mtime: new Date(), mediaType: "image" },
        { hash: rootId, size: 1, mtime: new Date(), mediaType: "image" },
      ],
    });
    await db.fileEmbedding.create({
      data: { fileId: await fid(id), vector: encodeFloat16(new Float32Array(vec(11))), model: mlModel() },
    });
    try {
      await setTags([id], ["grp-ref/pose"], []);
      await setTags([rootId], ["grp-art"], []);
      await setTags([otherId], names.filter((n) => n !== "grp-art"), []);
      // simulate a leftover orphaned Tag + TagVector with 0 files
      const orphan = await db.tag.upsert({ where: { name: orphanName }, create: { name: orphanName }, update: {} });
      await ml.tagVector(orphan.id);
      for (const name of names) {
        const tag = await db.tag.findUniqueOrThrow({ where: { name } });
        await ml.tagVector(tag.id);
      }
      const groups = await ml.suggestTagGroupsForFile(id, 2);
      const art = groups.find((g) => g.root === "grp-art");
      const ref = groups.find((g) => g.root === "grp-ref");
      const flat = groups.find((g) => g.root === null);
      expect(art).toBeDefined();
      expect(art!.tags).toHaveLength(2);
      expect(art!.tags.every((t) => t.tag === "grp-art" || t.tag.startsWith("grp-art/"))).toBe(true);
      expect(ref).toBeDefined();
      expect(ref!.tags.map((t) => t.tag)).toEqual(["grp-ref/hand"]);
      expect(flat).toBeDefined();
      expect(flat!.tags.some((t) => t.tag === "grp-flat")).toBe(true);
      expect(groups.some((g) => g.root === "grp-typo" || g.tags.some((t) => t.tag === orphanName))).toBe(false);
      // named roots sorted alphabetically, null ("Other") last
      const roots = groups.map((g) => g.root);
      expect(roots.indexOf("grp-art")).toBeLessThan(roots.indexOf("grp-ref"));
      expect(roots[roots.length - 1]).toBeNull();
    } finally {
      await db.file.deleteMany({ where: { hash: { in: [id, otherId, rootId] } } });
      await db.tag.deleteMany({ where: { name: { in: [...names, orphanName] } } });
    }
  });

  it("semantic search over-fetches knn pages and filters by tag set", async () => {
    const evens = Array.from({ length: 600 }, (_, i) => `mlf${i}`).filter(
      (id) => Number(id.slice(3)) % 2 === 0,
    );
    await db.file.createMany({
      data: Array.from({ length: 600 }, (_, i) => ({
        hash: `mlf${i}`,
        size: 1,
        mtime: new Date(i),
        mediaType: "image" as const,
      })),
    });
    await setTags(evens, ["evenonly"], []);

    const hits = Array.from({ length: 600 }, (_, i) => ({
      fileId: `mlf${i}`,
      score: 1 - i / 600,
    }));
    const stubKnn = async (_q: unknown, k: number, skip: number) => hits.slice(skip, skip + k);

    const res = await semanticSearch(
      makeToken({ kind: "text", tag: "hello" }),
      [makeToken({ tag: "evenonly" })],
      null,
      5,
      stubKnn,
    );
    expect(res.items).toHaveLength(5);
    expect(res.items.every((i) => Number(i.id.slice(3)) % 2 === 0)).toBe(true);
    expect(res.nextCursor).not.toBeNull();
    const second = await semanticSearch(makeToken({ kind: "text", tag: "hello" }), [makeToken({ tag: "evenonly" })], res.nextCursor, 5, stubKnn);
    expect(second.items.map((i) => i.id)).toEqual(["mlf10", "mlf12", "mlf14", "mlf16", "mlf18"]);
  });

  it("sidecar failure falls back to tag-only paging without reusing a vector cursor", async () => {
    const fail = async () => { throw new ml.SidecarError("unavailable"); };
    const text = makeToken({ kind: "text", tag: "hello" });
    const tags = [makeToken({ tag: "evenonly" })];
    const restart = await semanticSearch(text, tags, "4000", 5, fail);
    expect(restart.items).toEqual([]);
    expect("restart" in restart && restart.restart).toBe(true);
    const first = await semanticSearch(text, tags, null, 5, fail);
    expect(first.items.map((i) => i.id)).toEqual(["mlf598", "mlf596", "mlf594", "mlf592", "mlf590"]);
    expect(first.nextCursor).toMatch(/^tag:/);
    expect("notice" in first && first.notice).toContain("unavailable");
    const second = await semanticSearch(text, tags, first.nextCursor, 5, fail);
    expect(second.items.map((i) => i.id)).toEqual(["mlf588", "mlf586", "mlf584", "mlf582", "mlf580"]);
    await expect(semanticSearch(text, tags, null, 5, async () => { throw new Error("not a sidecar failure"); })).rejects.toThrow("not a sidecar failure");
  });

  it("suggestion rejection can be undone without confusing an existing denial", async () => {
    expect(await ml.excludeSuggestion("denial-test", "ml1")).toEqual({ alreadyExcluded: false });
    expect(await ml.excludeSuggestion("denial-test", "ml1")).toEqual({ alreadyExcluded: true });
    expect((await ml.getExclusions("denial-test")).has("ml1")).toBe(true);
    await ml.restoreSuggestion("denial-test", "ml1");
    expect((await ml.getExclusions("denial-test")).has("ml1")).toBe(false);
  });

  it("batches suggestion rejections and restorations in one pass without duplicating existing denials", async () => {
    await db.file.createMany({
      data: [
        { hash: "deny-b1", size: 1, mtime: new Date(), mediaType: "image" },
        { hash: "deny-b2", size: 1, mtime: new Date(), mediaType: "image" },
      ],
    });
    try {
      await ml.excludeSuggestion("denial-batch", "deny-b1");
      const res = await ml.excludeSuggestions("denial-batch", ["deny-b1", "deny-b2", "deny-b2"]);
      expect(res.newlyExcluded).toEqual(["deny-b2"]);
      const excl = await ml.getExclusions("denial-batch");
      expect(excl.has("deny-b1")).toBe(true);
      expect(excl.has("deny-b2")).toBe(true);
      await ml.restoreSuggestions("denial-batch", ["deny-b1", "deny-b2"]);
      expect((await ml.getExclusions("denial-batch")).size).toBe(0);
    } finally {
      await db.file.deleteMany({ where: { hash: { in: ["deny-b1", "deny-b2"] } } });
    }
  });

  it("forwards debounceSeconds and exclusivityTraining to /shared/warm and /suggest/images", async () => {
    lastSharedWarmBody = undefined;
    await ml.enqueueTagVectors({ debounceSharedSeconds: 20 });
    expect(lastSharedWarmBody).toEqual({ debounceSeconds: 20, exclusivityTraining: true });

    config.patch({ ml: { exclusivityTraining: false } });
    try {
      lastSharedWarmBody = undefined;
      await ml.enqueueTagVectors();
      expect(lastSharedWarmBody).toEqual({ exclusivityTraining: false });

      lastSuggestImages = undefined;
      await ml.suggestImagesForTag("mltag");
      expect(lastSuggestImages!.exclusivityTraining).toBe(false);
    } finally {
      config.patch({ ml: { exclusivityTraining: true } });
    }
  });

  it("tag vector uses image centroid when images are embedded (§13.4)", async () => {
    // embed one file tagged with "weighted"
    await db.file.create({ data: { hash: "img1", size: 1, mtime: new Date(), mediaType: "image" } });
    await setTags(["img1"], ["weighted"], []);
    await db.fileEmbedding.create({
      data: { fileId: await fid("img1"), vector: Buffer.from(new Float32Array(vec(42)).buffer), fmt: 0, model: mlModel() },
    });
    const tag = await db.tag.findUnique({ where: { name: "weighted" } });
    const v = await ml.tagVector(tag!.id);
    expect(v).not.toBeNull();
    const norm = Math.sqrt(v!.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 3);
    const row = await db.tagVector.findUnique({ where: { tagId: tag!.id } });
    expect(row!.fileCount).toBeGreaterThan(0);
  });

  it("tag vector mixes the text embedding with a unit image centroid", async () => {
    const tag = await db.tag.findUnique({ where: { name: "weighted" } });
    const text = vec("weighted".length % 97);
    const image = vec(42); // the only embedded file tagged "weighted"
    const mixed = text.map((t, i) => 0.25 * t + 0.75 * image[i]!);
    const n = Math.sqrt(dot(mixed, mixed));
    const expected = mixed.map((x) => x / n);
    expect(dot((await ml.tagVector(tag!.id))!, expected)).toBeCloseTo(1, 4);
    expect((await db.tagVector.findUnique({ where: { tagId: tag!.id } }))!.model).toBe(`${mlModel()}|norm:w=0.25`);
  });

  it("migrates legacy tagModel ('auto' / 'vector') and removed text-weight config cleanly to 'local'", () => {
    config.patch({ ml: { tagModel: "auto", tagSuggestionTextWeight: 0.1 } as unknown as Partial<config.Config["ml"]> });
    expect(config.get().ml.tagModel).toBe("local");
    config.patch({ ml: { tagModel: "vector" } as unknown as Partial<config.Config["ml"]> });
    expect(config.get().ml.tagModel).toBe("local");
  });

  it("vectorSearch excludes the similar seed id and paginates", async () => {
    for (let i = 0; i < 10; i++) {
      await db.file.create({ data: { hash: `vs${i}`, size: 1, mtime: new Date(i), mediaType: "image" } });
    }
    const hits = Array.from({ length: 10 }, (_, i) => ({ fileId: `vs${i}`, score: 1 - i / 10 }));
    const stubKnn = async (_q: unknown, k: number, skip: number) => hits.slice(skip, skip + k);
    const res = await vectorSearch(new Float32Array(768), [], null, 5, "vs0", stubKnn);
    expect(res.items.map((i) => i.id)).toEqual(["vs1", "vs2", "vs3", "vs4", "vs5"]);
    expect(res.nextCursor).not.toBeNull();
    const second = await vectorSearch(new Float32Array(768), [], res.nextCursor, 5, "vs0", stubKnn);
    expect(second.items.map((i) => i.id)).toEqual(["vs6", "vs7", "vs8", "vs9"]);
    expect(second.nextCursor).toBeNull();
  });

  it("suggestTagsForFiles scores the selection centroid, excludes selection-wide tags", async () => {
    await db.file.create({ data: { hash: "img2", size: 1, mtime: new Date(), mediaType: "image" } });
    await db.fileEmbedding.create({
      data: { fileId: await fid("img2"), vector: encodeFloat16(new Float32Array(vec(7))), model: mlModel() },
    });
    // "commontag" sits on the whole selection → excluded; "weighted" only on img1
    await setTags(["img1", "img2"], ["commontag"], []);
    await ml.enqueueTagVectors();
    const out = await ml.suggestTagsForFiles(["img1", "img2"]);
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((s) => s.tag !== "commontag")).toBe(true);
    // scores descend
    for (let i = 1; i < out.length; i++) expect(out[i - 1]!.score).toBeGreaterThanOrEqual(out[i]!.score);
    // no embeddings → no suggestions
    expect(await ml.suggestTagsForFiles(["vs0"])).toEqual([]);
  });

  it("suggestTagGroupsForFiles groups selection centroid suggestions by root and excludes selection-wide tags", async () => {
    const ids = ["grpsel-1", "grpsel-2", "grpsel-other"];
    const names = ["gs-art/a", "gs-art/b", "gs-art/c", "gs-pose/sit", "gs-pose/stand", "gs-flat"];
    await db.file.createMany({
      data: ids.map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" })),
    });
    await db.fileEmbedding.createMany({
      data: [
        { fileId: await fid("grpsel-1"), vector: encodeFloat16(new Float32Array(vec(21))), model: mlModel() },
        { fileId: await fid("grpsel-2"), vector: encodeFloat16(new Float32Array(vec(22))), model: mlModel() },
        { fileId: await fid("grpsel-other"), vector: encodeFloat16(new Float32Array(vec(21))), model: mlModel() },
      ],
    });
    try {
      // gs-pose/sit sits on BOTH selected files → excluded; gs-pose/stand only on grpsel-1 → still suggested
      await setTags(["grpsel-1", "grpsel-2"], ["gs-pose/sit"], []);
      await setTags(["grpsel-1"], ["gs-pose/stand"], []);
      await setTags(["grpsel-other"], names, []);
      for (const name of names) {
        const tag = await db.tag.findUniqueOrThrow({ where: { name } });
        await ml.tagVector(tag.id);
      }
      const groups = await ml.suggestTagGroupsForFiles(["grpsel-1", "grpsel-2"], 2);
      const art = groups.find((g) => g.root === "gs-art");
      const pose = groups.find((g) => g.root === "gs-pose");
      const flat = groups.find((g) => g.root === null);
      expect(art).toBeDefined();
      expect(art!.tags).toHaveLength(2);
      expect(pose).toBeDefined();
      expect(pose!.tags.map((t) => t.tag)).toEqual(["gs-pose/stand"]);
      expect(flat).toBeDefined();
      expect(flat!.tags.some((t) => t.tag === "gs-flat")).toBe(true);
      const roots = groups.map((g) => g.root);
      expect(roots.indexOf("gs-art")).toBeLessThan(roots.indexOf("gs-pose"));
      expect(roots[roots.length - 1]).toBeNull();
      expect(await ml.suggestTagGroupsForFiles(["vs0"])).toEqual([]);
    } finally {
      await db.file.deleteMany({ where: { hash: { in: ids } } });
      await db.tag.deleteMany({ where: { name: { in: names } } });
    }
  });

  it("serves cached suggestions without waiting for a shared background repair", async () => {
    await ml.enqueueTagVectors();
    vi.resetModules();
    const other = await import("refr/server/services/ml");
    holdTexts = true;
    const before = textBatches;
    await ml.invalidateAllTagVectors();
    let returned = false;
    const requests = Promise.all([ml.suggestTagsForFiles(["img1"]), other.suggestTagsForFiles(["img1"])])
      .then((results) => { returned = true; return results; });
    try {
      await expect.poll(() => !!releaseTexts).toBe(true);
      await expect.poll(() => returned, { timeout: 1000 }).toBe(true);
      expect(await requests).toEqual([[], []]);
      expect(textBatches - before).toBe(1);
      await setTags(["img2"], ["weighted"], []); // invalidate the held batch before it can write
    } finally {
      holdTexts = false;
      releaseTexts?.();
      releaseTexts = undefined;
      await requests;
      await ml.enqueueTagVectors();
    }
    expect((await ml.suggestTagsForFiles(["img1"])).length).toBeGreaterThan(0);
    expect(textBatches - before).toBe(2);
    expect((await db.tagVector.findFirst({ where: { tag: { name: "weighted" } } }))?.fileCount).toBe(2);
  });

  it("warms more than 500 missing tag vectors without another suggestion request", async () => {
    const names = Array.from({ length: 501 }, (_, i) => `background-tag-${i}`);
    await db.tag.createMany({ data: names.map((name) => ({ name })) });
    try {
      await ml.enqueueTagVectors();
      expect(await db.tagVector.count({ where: { model: `${mlModel()}|norm:w=0.25`, tag: { name: { in: names } } } })).toBe(501);
    } finally { await db.tag.deleteMany({ where: { name: { in: names } } }); }
  });

  it("suggestImagesByScope forwards all 5 scopes to the sidecar without scanning FileEmbedding", async () => {
    lastSuggestImages = undefined;
    await ml.suggestImagesByScope("sibroot/par/a", "global");
    expect(lastSuggestImages!.scope).toBe("global");
    expect(lastSuggestImages!.excludeTag).toBe("sibroot/par/a");

    lastSuggestImages = undefined;
    await ml.suggestImagesByScope("sibroot/par/a", "withinParent");
    expect(lastSuggestImages!.scope).toBe("withinParent");
    expect(lastSuggestImages!.includeIds).toBeUndefined();
    expect(await ml.suggestImagesWithinParent("sibroot")).toEqual([]);

    lastSuggestImages = undefined;
    await ml.suggestImagesByScope("sibroot/par/a", "siblings");
    expect(lastSuggestImages!.scope).toBe("siblings");
    expect(lastSuggestImages!.excludeTag).toBe("sibroot/par/a");
    expect(lastSuggestImages!.includeIds).toBeUndefined();
    expect(await ml.suggestImagesInSiblings("sibroot")).toEqual([]);

    lastSuggestImages = undefined;
    await ml.suggestImagesByScope("sibroot/par/a", "excludeParent");
    expect(lastSuggestImages!.scope).toBe("excludeParent");
    expect(lastSuggestImages!.excludeTag).toBe("sibroot/par");
    expect(await ml.suggestImagesOutsideParent("sibroot")).toEqual([]);

    lastSuggestImages = undefined;
    await ml.suggestImagesByScope("sibroot/par/a", "excludeRoot");
    expect(lastSuggestImages!.scope).toBe("excludeRoot");
    expect(lastSuggestImages!.excludeTag).toBe("sibroot");
    expect(await ml.suggestImagesOutsideRoot("sibroot")).toEqual([]);
  });

  it("supports non-768-dim models without NaN in tag vectors and suggestions", async () => {
    const prevModel = config.get().ml.model;
    vecDim = 512;
    config.patch({ ml: { model: "ViT-B-32" } });
    const model = mlModel();
    const id = "ml-dim-512";
    const otherId = "ml-dim-512-other";
    await db.file.createMany({
      data: [
        { hash: id, size: 1, mtime: new Date(), mediaType: "image" },
        { hash: otherId, size: 1, mtime: new Date(), mediaType: "image" },
      ],
    });
    await db.fileEmbedding.create({ data: { fileId: await fid(id), vector: encodeFloat16(new Float32Array(vec(13, 512))), model } });
    await setTags([id], ["dim512a"], []);
    await setTags([otherId], ["dim512b"], []);
    try {
      const tv = await ml.tagVectorByName("dim512a");
      expect(tv).not.toBeNull();
      expect(tv!.length).toBe(512);
      expect(tv!.every(Number.isFinite)).toBe(true);
      await ml.tagVectorByName("dim512b");
      const out = await ml.suggestTagsForFiles([id]);
      expect(out.length).toBeGreaterThan(0);
      expect(out.every((s) => Number.isFinite(s.score))).toBe(true);
    } finally {
      vecDim = 768;
      config.patch({ ml: { model: prevModel } });
      await db.file.deleteMany({ where: { hash: { in: [id, otherId] } } });
      await db.tag.deleteMany({ where: { name: { in: ["dim512a", "dim512b"] } } });
    }
  });

  it("reembedAll returns immediately while embeddings run in the background", async () => {
    const id = "ml-reembed-bg";
    await db.file.create({ data: { hash: id, size: 1, mtime: new Date(), mediaType: "image" } });
    const thumb = thumbPath(id);
    fs.mkdirSync(path.dirname(thumb), { recursive: true });
    fs.writeFileSync(thumb, "stub thumb");
    holdImages = true;
    try {
      let resolved = false;
      const p = ml.reembedAll().then(() => { resolved = true; });
      await expect.poll(() => resolved, { timeout: 1000 }).toBe(true);
      await p;
    } finally {
      holdImages = false;
      releaseImages?.();
      releaseImages = undefined;
      await expect.poll(async () => (await ml.status()).embeddingRunning).toBe(false);
      await db.file.deleteMany({ where: { hash: id } });
      fs.rmSync(thumb, { force: true });
    }
  });

  it("decodes f32b64 responses and pipelines multi-batch embeddings", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `ml-pipe-${String(i).padStart(2, "0")}`);
    await db.file.createMany({ data: ids.map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" })) });
    for (const id of ids) {
      const tp = thumbPath(id);
      fs.mkdirSync(path.dirname(tp), { recursive: true });
      fs.writeFileSync(tp, "stub thumb");
    }
    binaryImages = true;
    imageBatchSizes = [];
    try {
      await ml.enqueueEmbeddings();
      const rows = await db.fileEmbedding.findMany({
        where: { file: { hash: { in: ids } }, model: mlModel() },
        select: { file: { select: { hash: true } }, vector: true, fmt: true },
      });
      expect(rows).toHaveLength(20);
      // 20 files with CPU batch size 16 exercises multiple pipelined batches (> old batch size 8).
      expect(imageBatchSizes.length).toBeGreaterThanOrEqual(2);
      expect(Math.max(...imageBatchSizes)).toBeGreaterThan(8);
      expect(Math.max(...imageBatchSizes)).toBeLessThanOrEqual(16);
      // Verify float16-stored binary decoding matches the stub's vector values.
      const sample = rows.find((r) => r.file.hash === ids[0]!)!;
      expect(sample.fmt).toBe(1);
      const decoded = decodeEmbeddingVector(sample.vector, sample.fmt);
      const expected = vec(thumbPath(ids[0]!).length % 97);
      expect(decoded.length).toBe(vecDim);
      expect(decoded[0]).toBeCloseTo(expected[0]!, 3);
      expect(decoded[123]).toBeCloseTo(expected[123]!, 3);
    } finally {
      binaryImages = false;
      await db.file.deleteMany({ where: { hash: { in: ids } } });
      for (const id of ids) fs.rmSync(thumbPath(id), { force: true });
    }
  });

  it("pipelines 2 in-flight /embed/image batches, honors sidecar embedBatchSize, skips /shared/status refresh while embedding, and retries transient failures", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `ml-p2-${String(i).padStart(2, "0")}`);
    await db.file.createMany({ data: ids.map((hash) => ({ hash, size: 1, mtime: new Date(), mediaType: "image" })) });
    for (const id of ids) {
      const tp = thumbPath(id);
      fs.mkdirSync(path.dirname(tp), { recursive: true });
      fs.writeFileSync(tp, "stub thumb");
    }
    // Wait out the 3s positive health cache so the new embedBatchSize is picked up, or switch model momentarily.
    const prevModel = config.get().ml.model;
    config.patch({ ml: { model: "ViT-B-16-SigLIP2-PipeTest" } });
    healthEmbedBatchSize = 4;
    binaryImages = true;
    imageBatchSizes = [];
    maxInFlightImages = 0;
    releaseImagesQueue = [];
    holdImages = true;
    let run: Promise<void> | undefined;
    try {
      run = ml.enqueueEmbeddings();
      // With 10 files and batch size 4, batches 0 and 1 should be concurrently in flight.
      await expect.poll(() => releaseImagesQueue.length).toBe(2);
      expect(maxInFlightImages).toBe(2);
      expect(imageBatchSizes.slice(0, 2)).toEqual([4, 4]);

      // Status poll during active embedding passes refresh=0 so kNN matrix doesn't churn.
      lastSharedStatusUrl = undefined;
      const stDuring = await ml.status();
      expect(stDuring.embeddingRunning).toBe(true);
      expect(lastSharedStatusUrl).toBe("/shared/status?refresh=0");

      // Fail batch 0 transiently while batch 1 is already in flight; both drain cleanly and batch 0 retries.
      failNextImageBatch = true;
      holdImages = false;
      const first = releaseImagesQueue.shift()!;
      const second = releaseImagesQueue.shift()!;
      first();
      second();
      await run;
      run = undefined;

      const rows = await db.fileEmbedding.findMany({
        where: { file: { hash: { in: ids } }, model: mlModel() },
        select: { fileId: true, vector: true, updatedAt: true },
      });
      expect(rows).toHaveLength(10);
      expect(rows.every((r) => r.updatedAt instanceof Date && r.updatedAt.getTime() > 0)).toBe(true);
    } finally {
      holdImages = false;
      failNextImageBatch = false;
      while (releaseImagesQueue.length > 0) releaseImagesQueue.shift()!();
      releaseImages = undefined;
      await run?.catch(() => undefined);
      healthEmbedBatchSize = undefined;
      binaryImages = false;
      config.patch({ ml: { model: prevModel } });
      await db.file.deleteMany({ where: { hash: { in: ids } } });
      for (const id of ids) fs.rmSync(thumbPath(id), { force: true });
    }
  });

  it("keeps the in-RAM tag matrix hot across single-tag edits without reloading TagVector from SQLite", async () => {
    const id = "ml-cache-hot-1";
    const otherId = "ml-cache-hot-2";
    await db.file.createMany({
      data: [
        { hash: id, size: 1, mtime: new Date(), mediaType: "image" },
        { hash: otherId, size: 1, mtime: new Date(), mediaType: "image" },
      ],
    });
    await db.fileEmbedding.create({
      data: { fileId: await fid(id), vector: encodeFloat16(new Float32Array(vec(31))), model: mlModel() },
    });
    try {
      await setTags([otherId], ["hotcache/keep", "hotcache/drop"], []);
      await ml.enqueueTagVectors();

      // Warm the in-RAM matrix
      const before = await ml.suggestTagGroupsForFile(id);
      expect(before.some((g) => g.root === "hotcache")).toBe(true);

      const rawSpy = vi.spyOn(db, "$queryRawUnsafe");
      try {
        // Second call serves from RAM without querying TagVector or TagClassifier
        await ml.suggestTagGroupsForFile(id);
        const tagVecReads1 = rawSpy.mock.calls.filter(([sql]) => String(sql).includes("FROM TagVector"));
        expect(tagVecReads1).toHaveLength(0);

        // Editing one unrelated tag evicts only that tag — matrix stays warm (no TagVector reload)
        await setTags([otherId], [], ["hotcache/drop"]);
        rawSpy.mockClear();
        const after = await ml.suggestTagGroupsForFile(id);
        const tagVecReads2 = rawSpy.mock.calls.filter(([sql]) => String(sql).includes("FROM TagVector"));
        expect(tagVecReads2).toHaveLength(0);
        const hotGroup = after.find((g) => g.root === "hotcache");
        expect(hotGroup?.tags.some((t) => t.tag === "hotcache/keep")).toBe(true);
        expect(hotGroup?.tags.some((t) => t.tag === "hotcache/drop")).toBe(false);
      } finally {
        rawSpy.mockRestore();
      }
    } finally {
      await db.file.deleteMany({ where: { hash: { in: [id, otherId] } } });
      await db.tag.deleteMany({ where: { name: { startsWith: "hotcache" } } });
    }
  });

  it("supports Option 2b ('local') and Option 3 ('graph') suggestion modes end-to-end with fallback", async () => {
    const id = "ml-shared-mode-file";
    const id2 = "ml-shared-mode-file-2";
    await db.file.createMany({
      data: [
        { hash: id, size: 1, mtime: new Date(), mediaType: "image" },
        { hash: id2, size: 1, mtime: new Date(), mediaType: "image" },
      ],
    });
    await db.fileEmbedding.createMany({
      data: [
        { fileId: await fid(id), vector: encodeFloat16(new Float32Array(vec(19))), model: mlModel() },
        { fileId: await fid(id2), vector: encodeFloat16(new Float32Array(vec(23))), model: mlModel() },
      ],
    });
    await setTags([id], ["mlshared/a"], []);
    await ml.excludeSuggestion("mlshared/a", "ml1");
    try {
      // Option 2b ('local') routes suggestImagesForTag, suggestImagesOutsideRoot, and suggestTagsForFile
      config.patch({ ml: { tagModel: "local" } });
      lastSuggestImages = undefined;
      const imgs = await ml.suggestImagesForTag("mlshared/a");
      expect(imgs.length).toBeGreaterThan(0);
      expect(lastSuggestImages!.mode).toBe("local");
      expect(lastSuggestImages!.tag).toBe("mlshared/a");
      expect(lastSuggestImages!.excludeTag).toBe("mlshared/a");
      expect(lastSuggestImages!.denyIds).toContain("ml1");

      lastSuggestImages = undefined;
      await ml.suggestImagesOutsideRoot("mlshared/a");
      expect(lastSuggestImages!.excludeTag).toBe("mlshared");

      sharedSuggestReady = true;
      const tags = await ml.suggestTagsForFile(id);
      expect(tags[0]).toEqual({ tag: "shared/hit", score: 0.94 });
      expect(lastSuggestTags?.vector?.length).toBe(768);
      const groups = await ml.suggestTagGroupsForFile(id, 3);
      expect(groups[0]?.root).toBe("shared");

      // Multi-selection sends individual file vectors (not a single smeared centroid)
      lastSuggestTags = undefined;
      const multiTags = await ml.suggestTagsForFiles([id, id2]);
      expect(multiTags[0]).toEqual({ tag: "shared/hit", score: 0.94 });
      expect(lastSuggestTags!.vectors?.length).toBe(2);
      expect(lastSuggestTags!.vector).toBeUndefined();

      // When shared model is still warming up ({ ready: false }), gracefully falls back to tagMatrix
      sharedSuggestReady = false;
      const fallbackTags = await ml.suggestTagsForFile(id);
      expect(fallbackTags.every((t) => t.tag !== "shared/hit")).toBe(true);
      sharedSuggestReady = true;

      // Option 3 ('graph') passes mode='graph' and surfaces shared status in ml.status()
      config.patch({ ml: { tagModel: "graph" } });
      lastSuggestImages = undefined;
      await ml.suggestImagesForTag("mlshared/a");
      expect(lastSuggestImages!.mode).toBe("graph");

      const warmBefore = sharedWarmCount;
      await ml.enqueueTagVectors();
      expect(sharedWarmCount).toBeGreaterThan(warmBefore);

      const st = await ml.status();
      expect(st.tags?.shared?.ready).toBe(true);
      expect(st.tags?.shared?.graphLoaded).toBe(true);
    } finally {
      sharedSuggestReady = false;
      config.patch({ ml: { tagModel: "local" } });
      await ml.restoreSuggestion("mlshared/a", "ml1");
      await db.file.deleteMany({ where: { hash: { in: [id, id2] } } });
      await db.tag.deleteMany({ where: { name: "mlshared/a" } });
    }
  });

  it("applies mutual exclusivity rules to image and tag suggestions, with ignoreExclusivity override", async () => {
    const fDay = "mlexcl-day";
    const fNight = "mlexcl-night";
    const fNeutral = "mlexcl-neutral";
    await db.file.createMany({
      data: [
        { hash: fDay, size: 1, mtime: new Date(), mediaType: "image" },
        { hash: fNight, size: 1, mtime: new Date(), mediaType: "image" },
        { hash: fNeutral, size: 1, mtime: new Date(), mediaType: "image" },
      ],
    });
    await db.fileEmbedding.createMany({
      data: [
        { fileId: await fid(fDay), vector: encodeFloat16(new Float32Array(vec(31))), model: mlModel() },
        { fileId: await fid(fNight), vector: encodeFloat16(new Float32Array(vec(32))), model: mlModel() },
        { fileId: await fid(fNeutral), vector: encodeFloat16(new Float32Array(vec(33))), model: mlModel() },
      ],
    });
    await setTags([fDay], ["mlex/day/noon"], []);
    await setTags([fNight], ["mlex/night/midnight", "mlex/sunset"], []);
    await setTags([fNeutral], ["mlex/neutral"], []);
    saveRules({
      aliases: {},
      implications: { "mlex/sunset": ["mlex/night"] },
      folderImplications: {},
      exclusivities: [
        { id: "e-hard", mode: "hard", tags: ["mlex/day", "mlex/night"] },
        { id: "e-soft", mode: "soft", tags: ["mlex/day", "mlex/indoor"] },
      ],
    });
    try {
      // Image suggestions pass conflicting exclusive tags (both hard and soft) to the sidecar across scopes
      lastSuggestImages = undefined;
      await ml.suggestImagesByScope("mlex/day", "global");
      expect(lastSuggestImages!.excludeTags).toEqual(["mlex/indoor", "mlex/night"]);

      lastSuggestImages = undefined;
      await ml.suggestImagesByScope("mlex/day/noon", "siblings");
      expect(lastSuggestImages!.scope).toBe("siblings");
      expect(lastSuggestImages!.excludeTags).toEqual(["mlex/indoor", "mlex/night"]);

      // ignoreExclusivity omits excludeTags for any scope
      lastSuggestImages = undefined;
      await ml.suggestImagesByScope("mlex/day", "global", { ignoreExclusivity: true });
      expect(lastSuggestImages!.excludeTags).toBeUndefined();

      lastSuggestImages = undefined;
      await ml.suggestImagesByScope("mlex/day/noon", "siblings", { ignoreExclusivity: true });
      expect(lastSuggestImages!.scope).toBe("siblings");
      expect(lastSuggestImages!.excludeTags).toBeUndefined();

      // Tag suggestions exclude mutually exclusive tags, their descendants, and implication triggers
      sharedSuggestReady = true;
      lastSuggestTags = undefined;
      await ml.suggestTagsForFile(fDay);
      expect(lastSuggestTags!.excludeNames).toEqual(
        expect.arrayContaining([
          "mlex/day/noon",
          "mlex/day",
          "mlex",
          "mlex/night",
          "mlex/night/midnight",
          "mlex/indoor",
          "mlex/sunset",
        ]),
      );
      expect(lastSuggestTags!.excludeNames).not.toContain("mlex/neutral");
    } finally {
      sharedSuggestReady = false;
      fs.rmSync(paths.tagRules, { force: true });
      await db.file.deleteMany({ where: { hash: { in: [fDay, fNight, fNeutral] } } });
      await db.tag.deleteMany({ where: { name: { startsWith: "mlex/" } } });
    }
  });

  it("suggestSearch pre-filters selective tag chips via includeIds in a single sidecar call", async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `spf-${i}`);
    await db.file.createMany({
      data: ids.map((hash, i) => ({ hash, size: 1, mtime: new Date(1000 + i), mediaType: "image" })),
    });
    try {
      await setTags(["spf-0", "spf-2", "spf-4"], ["spftag"], []);

      // Page 1: selective tag narrows to 3 files -> single sidecar call with includeIds + p: cursor
      lastSuggestImages = undefined;
      const p1 = await suggestSearch("rating/explicit", [makeToken({ tag: "spftag" })], null, 2);
      expect(lastSuggestImages).toBeDefined();
      expect(lastSuggestImages!.k).toBe(3); // pageSize + 1 for exact hasMore
      expect(lastSuggestImages!.skip).toBe(0);
      expect(lastSuggestImages!.includeIds?.slice().sort()).toEqual(["spf-0", "spf-2", "spf-4"]);
      expect(p1.items).toHaveLength(2);
      expect(p1.nextCursor).toBe("p:2");

      // Page 2: continues with skip=2 inside filtered pool, terminates cleanly with nextCursor=null
      lastSuggestImages = undefined;
      const p2 = await suggestSearch("rating/explicit", [makeToken({ tag: "spftag" })], p1.nextCursor, 2);
      expect(lastSuggestImages!.skip).toBe(2);
      expect(p2.items).toHaveLength(1);
      expect(p2.nextCursor).toBeNull();

      // Empty filter short-circuits without calling the sidecar at all
      lastSuggestImages = undefined;
      const empty = await suggestSearch("rating/explicit", [makeToken({ tag: "spftag-nonexistent" })], null, 2);
      expect(empty.items).toEqual([]);
      expect(empty.nextCursor).toBeNull();
      expect(lastSuggestImages).toBeUndefined();
    } finally {
      await db.file.deleteMany({ where: { hash: { in: ids } } });
      await db.tag.deleteMany({ where: { name: "spftag" } });
    }
  });

  it("vectorSearch falls back to adaptive streaming when candidate count exceeds prefilterLimit, and ml.knn forwards includeIds", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `vsb-${i}`);
    await db.file.createMany({
      data: ids.map((hash, i) => ({ hash, size: 1, mtime: new Date(2000 + i), mediaType: "image" })),
    });
    try {
      await setTags(ids.slice(0, 6), ["vsbtag"], []);

      // Selective (6 <= prefilterLimit 10): uses fetchFiltered once and excludes excludeId
      const filteredCalls: { k: number; skip: number; includeIds: string[] }[] = [];
      const streamCalls: { k: number; skip: number }[] = [];
      const sel = await vectorSearch(
        new Float32Array(4),
        [makeToken({ tag: "vsbtag" })],
        null,
        3,
        "vsb-0",
        async (_q, k, skip) => {
          streamCalls.push({ k, skip });
          return [];
        },
        {
          prefilterLimit: 10,
          fetchFiltered: async (_q, k, skip, includeIds) => {
            filteredCalls.push({ k, skip, includeIds });
            return includeIds.slice(skip, skip + k).map((fileId, i) => ({ fileId, score: 1 - i * 0.1 }));
          },
        },
      );
      expect(filteredCalls).toHaveLength(1);
      expect(streamCalls).toHaveLength(0);
      expect(filteredCalls[0]!.includeIds).not.toContain("vsb-0");
      expect(sel.items).toHaveLength(3);
      expect(sel.nextCursor).toBe("p:3");

      // Broad (6 > prefilterLimit 3): skips fetchFiltered and streams with CROSS JOIN json_each
      filteredCalls.length = 0;
      const allHits = ids.map((fileId, i) => ({ fileId, score: 1 - i * 0.05 }));
      const broad = await vectorSearch(
        new Float32Array(4),
        [makeToken({ tag: "vsbtag" })],
        null,
        3,
        "vsb-0",
        async (_q, k, skip) => {
          streamCalls.push({ k, skip });
          return allHits.slice(skip, skip + k);
        },
        {
          prefilterLimit: 3,
          fetchFiltered: async (_q, k, skip, includeIds) => {
            filteredCalls.push({ k, skip, includeIds });
            return [];
          },
        },
      );
      expect(filteredCalls).toHaveLength(0);
      expect(streamCalls.length).toBeGreaterThan(0);
      expect(broad.items.map((f) => f.id)).toEqual(["vsb-1", "vsb-2", "vsb-3"]);

      // ml.knn forwards includeIds to /knn
      lastKnn = undefined;
      await ml.knn(new Float32Array([1, 0, 0, 0]), 10, 0, undefined, undefined, ["vsb-1", "vsb-2"]);
      expect(lastKnn!.includeIds).toEqual(["vsb-1", "vsb-2"]);
    } finally {
      await db.file.deleteMany({ where: { hash: { in: ids } } });
      await db.tag.deleteMany({ where: { name: "vsbtag" } });
    }
  });

  it("enforces ml.suggestionBlacklist (tag+children vs tag-only) across tag suggestions, image suggestions, suggest: search, and tag renames/merges", async () => {
    const ids = ["sbl-target", "sbl-donor", "sbl-other"];
    const tagNames = ["sbl-root", "sbl-root/child", "sbl-only", "sbl-only/child", "sbl-ok"];
    const prevBlacklist = config.get().ml.suggestionBlacklist;
    const prevSharedReady = sharedSuggestReady;
    await db.file.createMany({
      data: ids.map((hash, i) => ({ hash, size: 1, mtime: new Date(3000 + i), mediaType: "image" })),
    });
    await db.fileEmbedding.createMany({
      data: [
        { fileId: await fid("sbl-target"), vector: encodeFloat16(new Float32Array(vec(31))), model: mlModel() },
        { fileId: await fid("sbl-donor"), vector: encodeFloat16(new Float32Array(vec(31))), model: mlModel() },
        { fileId: await fid("sbl-other"), vector: encodeFloat16(new Float32Array(vec(31))), model: mlModel() },
      ],
    });
    try {
      await setTags(["sbl-donor"], ["sbl-root", "sbl-only"], []);
      await setTags(["sbl-other"], ["sbl-root/child", "sbl-only/child", "sbl-ok"], []);
      for (const name of tagNames) {
        const tag = await db.tag.findUniqueOrThrow({ where: { name } });
        await ml.tagVector(tag.id);
      }

      config.patch({
        ml: {
          suggestionBlacklist: [
            { tag: "sbl-root", includeChildren: true },
            { tag: "sbl-only", includeChildren: false },
          ],
        },
      });
      expect(config.get().ml.suggestionBlacklist).toEqual([
        { tag: "sbl-only", includeChildren: false },
        { tag: "sbl-root", includeChildren: true },
      ]);

      // Fallback matrix tag suggestions (single file & multi-file):
      // sbl-root and sbl-root/child are both excluded; sbl-only is excluded, sbl-only/child remains!
      sharedSuggestReady = false;
      const singleGroups = await ml.suggestTagGroupsForFile("sbl-target", 10);
      const singleFlat = singleGroups.flatMap((g) => g.tags.map((t) => t.tag));
      expect(singleFlat).not.toContain("sbl-root");
      expect(singleFlat).not.toContain("sbl-root/child");
      expect(singleFlat).not.toContain("sbl-only");
      expect(singleFlat).toContain("sbl-only/child");
      expect(singleFlat).toContain("sbl-ok");

      const multiGroups = await ml.suggestTagGroupsForFiles(["sbl-target", "sbl-donor"], 10);
      const multiFlat = multiGroups.flatMap((g) => g.tags.map((t) => t.tag));
      expect(multiFlat).not.toContain("sbl-root");
      expect(multiFlat).not.toContain("sbl-root/child");
      expect(multiFlat).not.toContain("sbl-only");
      expect(multiFlat).toContain("sbl-only/child");

      // Shared sidecar path receives blacklisted tags in excludeNames AND post-filters blacklisted hits
      sharedSuggestReady = true;
      lastSuggestTags = undefined;
      await ml.suggestTagGroupsForFile("sbl-target", 5);
      expect(lastSuggestTags!.excludeNames).toContain("sbl-root");
      expect(lastSuggestTags!.excludeNames).toContain("sbl-root/child");
      expect(lastSuggestTags!.excludeNames).toContain("sbl-only");
      expect(lastSuggestTags!.excludeNames).not.toContain("sbl-only/child");

      // Post-filter blocks stub's "shared/hit" when "shared" (with children) is blacklisted
      config.patch({
        ml: {
          suggestionBlacklist: [
            { tag: "sbl-root", includeChildren: true },
            { tag: "sbl-only", includeChildren: false },
            { tag: "shared", includeChildren: true },
          ],
        },
      });
      expect(await ml.suggestTagsForFile("sbl-target")).toEqual([]);
      expect(await ml.suggestTagGroupsForFile("sbl-target", 5)).toEqual([]);

      // Image suggestions return [] without calling the sidecar for blacklisted tags/children,
      // while children of tag-only entries still query the sidecar.
      lastSuggestImages = undefined;
      expect(await ml.suggestImagesForTag("sbl-root")).toEqual([]);
      expect(await ml.suggestImagesByScope("sbl-root/child", "global")).toEqual([]);
      expect(await ml.suggestImagesForTag("sbl-only")).toEqual([]);
      expect(lastSuggestImages).toBeUndefined();

      const allowedImgs = await ml.suggestImagesForTag("sbl-only/child");
      expect(lastSuggestImages!.tag).toBe("sbl-only/child");
      expect(allowedImgs.length).toBeGreaterThan(0);

      // suggest: search returns empty with a short explanatory status notice
      lastSuggestImages = undefined;
      const exactRes = await suggestSearch("sbl-only", [], null, 20);
      expect(exactRes.items).toEqual([]);
      expect(exactRes.nextCursor).toBeNull();
      expect("notice" in exactRes && exactRes.notice).toContain("sbl-only");
      expect("notice" in exactRes && exactRes.notice).toContain("blacklisted in Settings");
      expect(lastSuggestImages).toBeUndefined();

      const childRes = await suggestSearch("sbl-root/child", [makeToken({ tag: "sbl-ok" })], null, 20);
      expect(childRes.items).toEqual([]);
      expect("notice" in childRes && childRes.notice).toContain("sbl-root/child");
      expect("notice" in childRes && childRes.notice).toContain("sbl-root");
      expect("notice" in childRes && childRes.notice).toContain("children");
      expect(lastSuggestImages).toBeUndefined();

      // Tag-only child still runs suggestSearch normally
      const okChildRes = await suggestSearch("sbl-only/child", [], null, 20);
      expect(lastSuggestImages!.tag).toBe("sbl-only/child");
      expect("notice" in okChildRes && okChildRes.notice).toBeFalsy();

      // Tag rename and merge rewrite ml.suggestionBlacklist while keeping includeChildren
      await rename("sbl-root", "sbl-renamed");
      expect(config.get().ml.suggestionBlacklist).toContainEqual({
        tag: "sbl-renamed",
        includeChildren: true,
      });
      await merge(["sbl-only"], "sbl-merged");
      expect(config.get().ml.suggestionBlacklist).toContainEqual({
        tag: "sbl-merged",
        includeChildren: false,
      });
      await ml.enqueueTagVectors();
    } finally {
      sharedSuggestReady = prevSharedReady;
      config.patch({ ml: { suggestionBlacklist: prevBlacklist } });
      await db.file.deleteMany({ where: { hash: { in: ids } } });
      await db.tag.deleteMany({
        where: {
          name: {
            in: [
              ...tagNames,
              "sbl-renamed",
              "sbl-renamed/child",
              "sbl-merged",
            ],
          },
        },
      });
    }
  });
});

function mlModel(): string {
  return `${config.get().ml.model}__${config.get().ml.pretrained}`;
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}
