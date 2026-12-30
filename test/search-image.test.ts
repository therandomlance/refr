import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import sharp from "sharp";
import { db } from "refr/server/db";
import * as config from "refr/server/services/config";
import * as ml from "refr/server/services/ml";
import { imageSearch } from "refr/server/services/semantic";
import {
  _clearSearchImageMemoryCacheForTest,
  embedAndCacheSearchImage,
  getCachedSearchImageVector,
  SearchImageError,
} from "refr/server/services/searchImageCache";
import { isVectorToken, makeToken, serializeQuery, tokenSchema } from "refr/server/services/search";
import { setTags } from "refr/server/services/tags";
import {
  dataTransferMayContainImage,
  dataUrlToBlob,
  extractImageFromClipboard,
  extractImageFromDataTransfer,
  isImageFile,
} from "refr/lib/search-image";

const auth = vi.hoisted(() => ({ allowed: true }));
vi.mock("refr/server/services/requestAuth", () => ({ requestAuthed: async () => auth.allowed }));
import { POST } from "refr/app/api/search/image/route";
import { GET } from "refr/app/api/search/image/[id]/route";

function makeVec(seed: number, dim = 8): number[] {
  const v = Array.from({ length: dim }, (_, i) => Math.sin(seed * (i + 1)));
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / norm);
}

describe("search-image client helpers", () => {
  it("identifies image files by MIME type or extension fallback", () => {
    expect(isImageFile({ type: "image/png", name: "clip.png" })).toBe(true);
    expect(isImageFile({ type: "IMAGE/WEBP", name: "x" })).toBe(true);
    expect(isImageFile({ type: "", name: "photo.jpg" })).toBe(true);
    expect(isImageFile({ type: "", name: "notes.txt" })).toBe(false);
    expect(isImageFile({ type: "text/plain", name: "photo.png" })).toBe(false);
  });

  it("distinguishes image drags from plain-text/folder-tree drags", () => {
    expect(dataTransferMayContainImage({ types: ["Files"], items: [] as unknown as DataTransferItemList })).toBe(true);
    expect(dataTransferMayContainImage({ types: ["text/uri-list"], items: [] as unknown as DataTransferItemList })).toBe(true);
    expect(dataTransferMayContainImage({ types: ["text/plain"], items: [] as unknown as DataTransferItemList })).toBe(false);
    expect(
      dataTransferMayContainImage({
        types: ["text/plain"],
        items: [{ kind: "file", type: "image/png" }] as unknown as DataTransferItemList,
      }),
    ).toBe(true);
  });

  it("extracts clipboard images while ignoring plain-text pastes", () => {
    const imgFile = new File([new Uint8Array([1, 2, 3])], "paste.png", { type: "image/png" });
    const withImageAndText = {
      items: [
        { kind: "string", type: "text/plain", getAsFile: () => null },
        { kind: "file", type: "image/png", getAsFile: () => imgFile },
      ] as unknown as DataTransferItemList,
      files: [] as unknown as FileList,
    };
    expect(extractImageFromClipboard(withImageAndText)).toBe(imgFile);

    const textOnly = {
      items: [{ kind: "string", type: "text/plain", getAsFile: () => null }] as unknown as DataTransferItemList,
      files: [] as unknown as FileList,
    };
    expect(extractImageFromClipboard(textOnly)).toBeNull();
  });

  it("extracts dropped files, data URLs, and same-origin refr images", () => {
    const hash = "a".repeat(64);
    const emptyFiles = { items: [] as unknown as DataTransferItemList, files: [] as unknown as FileList };

    const fromThumb = extractImageFromDataTransfer(
      { ...emptyFiles, getData: (t) => (t === "text/uri-list" ? `http://localhost:3000/api/thumb/${hash}?v=2` : "") },
      "http://localhost:3000",
    );
    expect(fromThumb).toEqual({ kind: "library", fileId: hash });

    const fromCached = extractImageFromDataTransfer(
      { ...emptyFiles, getData: (t) => (t === "text/uri-list" ? `http://localhost:3000/api/search/image/${hash}` : "") },
      "http://localhost:3000",
    );
    expect(fromCached).toEqual({ kind: "cachedImage", id: hash });

    const crossOrigin = extractImageFromDataTransfer(
      { ...emptyFiles, getData: (t) => (t === "text/uri-list" ? `https://evil.example/api/thumb/${hash}` : "") },
      "http://localhost:3000",
    );
    expect(crossOrigin).toBeNull();

    const dataUri = "data:image/png;base64,iVBORw0KGgo=";
    const fromHtml = extractImageFromDataTransfer(
      { ...emptyFiles, getData: (t) => (t === "text/html" ? `<img src="${dataUri}" />` : "") },
      "http://localhost:3000",
    );
    expect(fromHtml).toEqual({ kind: "dataUrl", url: dataUri });
    const blob = dataUrlToBlob(dataUri);
    expect(blob).not.toBeNull();
    expect(blob?.type).toBe("image/png");
    expect(blob?.size).toBe(8);
  });

  it("treats kind='image' as a non-text vector token", () => {
    const hash = "b".repeat(64);
    const tok = tokenSchema.parse({ kind: "image", tag: hash });
    expect(isVectorToken(tok)).toBe(true);
    expect(serializeQuery([tok, makeToken({ tag: "portrait" })])).toBe("portrait");
  });
});

describe("search-image caching & semantic search", () => {
  let embedCalls = 0;
  let knnCalls = 0;
  let lastKnnVector: number[] | undefined;
  let seedCounter = 1;

  const stub = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}") as { paths?: string[]; vector?: number[]; includeIds?: string[] };
      if (req.url === "/health") {
        res.end(JSON.stringify({ status: "ready", device: "cpu", model: ml.currentModelId() }));
      } else if (req.url === "/embed/image") {
        embedCalls++;
        const paths = parsed.paths ?? [];
        const vecs = paths.map(() => makeVec(seedCounter++));
        res.end(JSON.stringify({ vectors: vecs, kept: paths.map((_, i) => i) }));
      } else if (req.url === "/knn") {
        knnCalls++;
        lastKnnVector = parsed.vector;
        const pool = parsed.includeIds ?? ["si-match-1", "si-match-2"];
        res.end(JSON.stringify(pool.map((fileId, i) => ({ fileId, score: 0.99 - i * 0.05 }))));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
  });

  let samplePngA: Buffer;
  let samplePngB: Buffer;
  const origMl = { ...config.get().ml };

  beforeAll(async () => {
    await new Promise<void>((r) => stub.listen(0, r));
    const port = (stub.address() as { port: number }).port;
    config.patch({ ml: { enabled: true, port } });
    ml._setStateForTest("ready");

    samplePngA = await sharp({
      create: { width: 32, height: 24, channels: 3, background: { r: 220, g: 80, b: 60 } },
    })
      .png()
      .toBuffer();
    samplePngB = await sharp({
      create: { width: 24, height: 32, channels: 3, background: { r: 40, g: 140, b: 220 } },
    })
      .png()
      .toBuffer();

    await db.file.createMany({
      data: [
        { hash: "si-match-1", size: 10, mtime: new Date(), mediaType: "image" },
        { hash: "si-match-2", size: 10, mtime: new Date(), mediaType: "image" },
      ],
    });
    await setTags(["si-match-1"], ["si-portrait"], []);
    await setTags(["si-match-2"], ["si-landscape"], []);
  });

  afterAll(() => {
    config.patch({ ml: origMl });
    stub.close();
  });

  it("computes embedding once and reuses RAM and disk caches across reloads and re-searches", async () => {
    embedCalls = 0;
    knnCalls = 0;

    // 1. First upload computes & caches embedding.
    const first = await embedAndCacheSearchImage(samplePngA);
    expect(first.cached).toBe(false);
    expect(first.id).toMatch(/^[0-9a-f]{64}$/);
    expect(embedCalls).toBe(1);

    const vec1 = await getCachedSearchImageVector(first.id);
    expect(vec1).not.toBeNull();
    expect(embedCalls).toBe(1);

    // 2. Re-uploading the same image hits RAM cache without recomputing.
    const second = await embedAndCacheSearchImage(samplePngA);
    expect(second).toEqual({ id: first.id, cached: true });
    expect(embedCalls).toBe(1);

    // 3. Running imageSearch and re-searching with tag filters reuses cached vector (0 embeds).
    const res1 = await imageSearch(first.id, [], null, 20);
    expect(res1.items.map((x) => x.id)).toEqual(["si-match-1", "si-match-2"]);
    expect(embedCalls).toBe(1);
    expect(knnCalls).toBe(1);
    expect(lastKnnVector).toHaveLength(vec1!.length);

    const resFiltered = await imageSearch(first.id, [makeToken({ tag: "si-portrait" })], null, 20);
    expect(resFiltered.items.map((x) => x.id)).toEqual(["si-match-1"]);
    expect(embedCalls).toBe(1);
    expect(knnCalls).toBe(2);

    // 4. Clearing RAM cache simulates a page reload after server restart / separate module graph:
    //    both getCachedSearchImageVector and re-uploading hit the disk cache without recomputing.
    _clearSearchImageMemoryCacheForTest();
    const vecFromDisk = await getCachedSearchImageVector(first.id);
    expect(vecFromDisk).not.toBeNull();
    expect(Array.from(vecFromDisk!)).toEqual(Array.from(vec1!));
    expect(embedCalls).toBe(1);

    _clearSearchImageMemoryCacheForTest();
    const third = await embedAndCacheSearchImage(samplePngA);
    expect(third).toEqual({ id: first.id, cached: true });
    expect(embedCalls).toBe(1);
  });

  it("lazily re-embeds from cached preview when the active CLIP model changes", async () => {
    const startEmbeds = embedCalls;
    const uploaded = await embedAndCacheSearchImage(samplePngB);
    expect(uploaded.cached).toBe(false);
    expect(embedCalls).toBe(startEmbeds + 1);
    const origVec = await getCachedSearchImageVector(uploaded.id);
    const origPretrained = config.get().ml.pretrained;

    try {
      config.patch({ ml: { pretrained: "alt-pretrained" } });
      const newVec = await getCachedSearchImageVector(uploaded.id);
      expect(newVec).not.toBeNull();
      expect(embedCalls).toBe(startEmbeds + 2);
      expect(Array.from(newVec!)).not.toEqual(Array.from(origVec!));

      // Subsequent lookup under the new model hits cache.
      _clearSearchImageMemoryCacheForTest();
      const newVecCached = await getCachedSearchImageVector(uploaded.id);
      expect(Array.from(newVecCached!)).toEqual(Array.from(newVec!));
      expect(embedCalls).toBe(startEmbeds + 2);
    } finally {
      config.patch({ ml: { pretrained: origPretrained } });
    }
  });

  it("returns an expiry notice when an unknown/expired image hash is searched", async () => {
    const missing = "0".repeat(64);
    const res = await imageSearch(missing, [], null, 20);
    expect(res.items).toEqual([]);
    expect("notice" in res && res.notice).toMatch(/no longer available/i);
  });

  it("rejects empty or non-image payloads with 400 and disabled ML with 503", async () => {
    await expect(embedAndCacheSearchImage(Buffer.alloc(0))).rejects.toMatchObject({
      name: SearchImageError.name,
      status: 400,
    });
    await expect(embedAndCacheSearchImage(Buffer.from("not an image"))).rejects.toMatchObject({
      name: SearchImageError.name,
      status: 400,
    });

    config.patch({ ml: { enabled: false } });
    try {
      await expect(embedAndCacheSearchImage(samplePngA)).rejects.toMatchObject({
        name: SearchImageError.name,
        status: 503,
      });
    } finally {
      config.patch({ ml: { enabled: true } });
    }
  });

  it("handles POST /api/search/image and GET /api/search/image/[id] with auth, multipart, and ETag", async () => {
    // Unauthenticated requests are rejected.
    auth.allowed = false;
    try {
      const res401 = await POST(new Request("http://localhost/api/search/image", { method: "POST", body: new Uint8Array(samplePngA) }));
      expect(res401.status).toBe(401);
      const thumb401 = await GET(new Request("http://localhost/api/search/image/" + "a".repeat(64)), {
        params: Promise.resolve({ id: "a".repeat(64) }),
      });
      expect(thumb401.status).toBe(401);
    } finally {
      auth.allowed = true;
    }

    // Raw binary POST returns cached ID.
    const postRes = await POST(
      new Request("http://localhost/api/search/image", {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: new Uint8Array(samplePngA),
      }),
    );
    expect(postRes.status).toBe(200);
    const body = (await postRes.json()) as { id: string; cached: boolean };
    expect(body.id).toMatch(/^[0-9a-f]{64}$/);
    expect(body.cached).toBe(true);

    // Multipart POST also works.
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(samplePngA)], { type: "image/png" }), "clip.png");
    const mpRes = await POST(new Request("http://localhost/api/search/image", { method: "POST", body: form }));
    expect(mpRes.status).toBe(200);
    expect(((await mpRes.json()) as { id: string }).id).toBe(body.id);

    // GET serves cached WebP thumbnail with ETag and 304 support.
    const thumbRes = await GET(new Request(`http://localhost/api/search/image/${body.id}`), {
      params: Promise.resolve({ id: body.id }),
    });
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("content-type")).toBe("image/webp");
    const etag = thumbRes.headers.get("etag");
    expect(etag).toBeTruthy();

    const notMod = await GET(
      new Request(`http://localhost/api/search/image/${body.id}`, { headers: { "if-none-match": etag! } }),
      { params: Promise.resolve({ id: body.id }) },
    );
    expect(notMod.status).toBe(304);

    // Invalid ID -> 400, missing ID -> 404.
    const badId = await GET(new Request("http://localhost/api/search/image/bad"), {
      params: Promise.resolve({ id: "bad" }),
    });
    expect(badId.status).toBe(400);
    const missingId = await GET(new Request("http://localhost/api/search/image/" + "f".repeat(64)), {
      params: Promise.resolve({ id: "f".repeat(64) }),
    });
    expect(missingId.status).toBe(404);
  });
});
