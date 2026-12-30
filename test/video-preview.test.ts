import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "refr/server/db";
import * as config from "refr/server/services/config";
import { paths } from "refr/server/services/dataDir";
import {
  buildPreviewFilter,
  computePreviewSeek,
  getOrGenerateVideoPreview,
  PREVIEW_MAX_DIM,
  resetVideoPreviewState,
  videoPreviewCacheStats,
} from "refr/server/services/videoPreview";
import { videoPreviewUrl, VIDEO_PREVIEW_URL_VERSION } from "refr/lib/thumbs";
import {
  cancelPrewarmVideoPreview,
  clearFailedVideoPreviews,
  enqueuePrewarmVideoPreview,
  getCachedVideoPreviewUrl,
  hasFailedVideoPreview,
  loadVideoPreviewUrl,
  markFailedVideoPreview,
  resetClientVideoPreviewCache,
} from "refr/lib/video-preview";
import { filterSettingsSections } from "refr/lib/settings-search";

const execFileP = promisify(execFile);

const auth = vi.hoisted(() => ({ allowed: true }));
vi.mock("refr/server/services/requestAuth", () => ({ requestAuthed: async () => auth.allowed }));
import { GET } from "refr/app/api/thumb/[id]/preview/route";

describe("video preview helpers", () => {
  it("computes seek offsets and quote-free scale filters cleanly", () => {
    expect(computePreviewSeek(null)).toBe(0);
    expect(computePreviewSeek(undefined)).toBe(0);
    expect(computePreviewSeek(0)).toBe(0);
    expect(computePreviewSeek(2)).toBe(0);
    expect(computePreviewSeek(4.5)).toBe(0);
    expect(computePreviewSeek(5)).toBeCloseTo(0.5);
    expect(computePreviewSeek(30)).toBeCloseTo(3);
    expect(computePreviewSeek(600)).toBeCloseTo(60);

    const large = buildPreviewFilter(1920, 1080);
    expect(large).toBe("scale=640:640:force_original_aspect_ratio=decrease:flags=bilinear,scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=20");
    expect(large).not.toContain("'");
    expect(buildPreviewFilter(200, 150)).toContain("scale=200:200:");
    expect(buildPreviewFilter(null, null)).toContain("scale=640:640:");
  });

  it("builds versioned preview URLs and indexes the setting in settings search", () => {
    const id = "ab" + "1".repeat(62);
    expect(videoPreviewUrl(id)).toBe(`/api/thumb/${id}/preview?v=${VIDEO_PREVIEW_URL_VERSION}`);
    expect(filterSettingsSections("animated video").map((r) => r.section.id)).toEqual(["appearance"]);
    expect(filterSettingsSections("looping preview").map((r) => r.section.id)).toEqual(["appearance"]);
    expect(filterSettingsSections("hovering video").map((r) => r.section.id)).toEqual(["appearance"]);
  });

  it("defaults animatedVideoThumbnails to true and persists config changes", () => {
    const orig = config.get().animatedVideoThumbnails;
    try {
      expect(orig).toBe(true);
      config.patch({ animatedVideoThumbnails: false });
      expect(config.get().animatedVideoThumbnails).toBe(false);
      config.patch({ animatedVideoThumbnails: true });
      expect(config.get().animatedVideoThumbnails).toBe(true);
    } finally {
      config.patch({ animatedVideoThumbnails: orig });
    }
  });

  it("tracks failed preview ids and resets them on clear", () => {
    clearFailedVideoPreviews();
    expect(hasFailedVideoPreview("v1")).toBe(false);
    markFailedVideoPreview("v1");
    expect(hasFailedVideoPreview("v1")).toBe(true);
    clearFailedVideoPreviews();
    expect(hasFailedVideoPreview("v1")).toBe(false);
  });

  it("caches fetched preview blobs, aborts unrelated pre-warms on hover, and shares same-id pre-warms", async () => {
    resetClientVideoPreviewCache();
    let seq = 0;
    const createUrl = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test-${++seq}`);
    const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    const pending = new Map<string, { resolve: (r: Response) => void; signal?: AbortSignal }>();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const m = /\/api\/thumb\/([^/]+)\/preview/.exec(url);
      const id = m?.[1] ?? url;
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal ?? undefined;
        sig?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        pending.set(id, { resolve, signal: sig });
      });
    });

    try {
      // Pre-warm tile A in the background.
      enqueuePrewarmVideoPreview("a");
      expect(pending.has("a")).toBe(true);
      const prewarmA = pending.get("a")!;

      // Hovering tile B immediately aborts tile A's background pre-warm and fetches B.
      const hoverB = new AbortController();
      const bPromise = loadVideoPreviewUrl("b", hoverB.signal);
      expect(prewarmA.signal?.aborted).toBe(true);
      expect(pending.has("b")).toBe(true);
      pending.get("b")!.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
      const bUrl = await bPromise;
      expect(bUrl).toBe("blob:test-1");
      expect(getCachedVideoPreviewUrl("b")).toBe("blob:test-1");

      // Re-hovering B hits the in-memory Blob cache with zero network requests.
      const callsBefore = fetchMock.mock.calls.length;
      expect(await loadVideoPreviewUrl("b", new AbortController().signal)).toBe("blob:test-1");
      expect(fetchMock.mock.calls.length).toBe(callsBefore);

      // Hovering tile C while C is already pre-warming shares the in-flight request instead of aborting it.
      enqueuePrewarmVideoPreview("c");
      expect(pending.has("c")).toBe(true);
      const prewarmC = pending.get("c")!;
      const cPromise = loadVideoPreviewUrl("c", new AbortController().signal);
      expect(prewarmC.signal?.aborted).toBe(false);
      prewarmC.resolve(new Response(new Uint8Array([4, 5, 6]), { status: 200 }));
      expect(await cPromise).toBe("blob:test-2");

      cancelPrewarmVideoPreview("d");
    } finally {
      resetClientVideoPreviewCache();
      fetchMock.mockRestore();
      createUrl.mockRestore();
      revokeUrl.mockRestore();
    }
  });
});

describe("on-the-fly video preview generation and API route", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-vprev-test-"));
  const longVideoPath = path.join(dir, "long.mp4");
  const shortVideoPath = path.join(dir, "short.mp4");
  const gifPath = path.join(dir, "anim.gif");
  const imagePath = path.join(dir, "still.png");
  const longId = "a1" + "2".repeat(62);
  const shortId = "a2" + "3".repeat(62);
  const gifId = "a4" + "5".repeat(62);
  const imageId = "a3" + "4".repeat(62);
  let hasFfmpeg = false;

  const get = (fileId: string, headers?: HeadersInit, signal?: AbortSignal) =>
    GET(new Request(`http://localhost/api/thumb/${fileId}/preview`, { headers, signal }), {
      params: Promise.resolve({ id: fileId }),
    });

  beforeAll(async () => {
    try {
      await execFileP("ffmpeg", [
        "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=8",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=8",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
        "-c:a", "aac", "-shortest",
        longVideoPath,
      ]);
      await execFileP("ffmpeg", [
        "-y", "-f", "lavfi", "-i", "testsrc2=size=480x270:rate=24:duration=2",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
        shortVideoPath,
      ]);
      await execFileP("ffmpeg", [
        "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=10:duration=2",
        gifPath,
      ]);
      hasFfmpeg = true;
    } catch {
      hasFfmpeg = false;
    }
    fs.writeFileSync(imagePath, "fake-png");

    const now = new Date();
    await db.file.create({
      data: {
        hash: longId, size: 1000n, mtime: now, mediaType: "video", ext: "mp4", width: 640, height: 360, duration: 8,
        paths: { create: { path: longVideoPath, size: 1000n, mtime: now } },
      },
    });
    await db.file.create({
      data: {
        hash: shortId, size: 500n, mtime: now, mediaType: "video", ext: "mp4", width: 480, height: 270, duration: 2,
        paths: { create: { path: shortVideoPath, size: 500n, mtime: now } },
      },
    });
    await db.file.create({
      data: {
        hash: gifId, size: 400n, mtime: now, mediaType: "image", ext: "gif", width: 320, height: 240,
        paths: { create: { path: gifPath, size: 400n, mtime: now } },
      },
    });
    await db.file.create({
      data: {
        hash: imageId, size: 100n, mtime: now, mediaType: "image", ext: "png", width: 100, height: 100,
        paths: { create: { path: imagePath, size: 100n, mtime: now } },
      },
    });
  });

  beforeEach(() => {
    resetVideoPreviewState();
    config.patch({ animatedVideoThumbnails: true });
  });

  afterAll(async () => {
    resetVideoPreviewState();
    config.patch({ animatedVideoThumbnails: true });
    await db.file.deleteMany({ where: { hash: { in: [longId, shortId, gifId, imageId] } } });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("enforces auth, validates ids, rejects images, and respects the animatedVideoThumbnails setting", async () => {
    auth.allowed = false;
    try {
      expect((await get(longId)).status).toBe(401);
    } finally {
      auth.allowed = true;
    }

    expect((await get("not-a-sha256")).status).toBe(400);
    expect((await get(imageId)).status).toBe(404);

    config.patch({ animatedVideoThumbnails: false });
    const disabled = await get(longId);
    expect(disabled.status).toBe(404);
    expect(disabled.headers.get("cache-control")).toBe("private, no-store");
  });

  it("generates a muted, scaled, short MP4 preview on the fly without writing to thumbnail storage and supports Range requests", async () => {
    if (!hasFfmpeg) return;

    const thumbFilesBefore = fs.existsSync(paths.thumbnails) ? fs.readdirSync(paths.thumbnails) : [];

    // Generate & serve full preview clip.
    const res = await get(longId);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    const fullBytes = Buffer.from(await res.arrayBuffer());
    expect(fullBytes.length).toBeGreaterThan(1024);
    expect(res.headers.get("content-length")).toBe(String(fullBytes.length));

    // Stored in bounded in-memory cache, with nothing written to disk thumbnails dir.
    expect(videoPreviewCacheStats().entries).toBe(1);
    const thumbFilesAfter = fs.existsSync(paths.thumbnails) ? fs.readdirSync(paths.thumbnails) : [];
    expect(thumbFilesAfter).toEqual(thumbFilesBefore);

    // Probe generated clip with ffprobe: downscaled, even dims, muted, clipped to ~4s.
    const probePath = path.join(dir, "out-probe.mp4");
    fs.writeFileSync(probePath, fullBytes);
    const { stdout } = await execFileP("ffprobe", [
      "-v", "quiet", "-print_format", "json", "-show_streams", "-show_format", probePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      streams: { codec_type: string; width?: number; height?: number }[];
      format: { duration?: string };
    };
    const videoStream = parsed.streams.find((s) => s.codec_type === "video");
    const audioStream = parsed.streams.find((s) => s.codec_type === "audio");
    expect(videoStream).toBeDefined();
    expect(audioStream).toBeUndefined();
    expect(videoStream!.width!).toBeLessThanOrEqual(PREVIEW_MAX_DIM);
    expect(videoStream!.height!).toBeLessThanOrEqual(PREVIEW_MAX_DIM);
    expect(videoStream!.width! % 2).toBe(0);
    expect(videoStream!.height! % 2).toBe(0);
    expect(parseFloat(parsed.format.duration ?? "99")).toBeLessThanOrEqual(4.6);

    // Range probe (Safari-style bytes=0-1) hits the in-memory cache and returns exact slice.
    const rangeProbe = await get(longId, { range: "bytes=0-1" });
    expect(rangeProbe.status).toBe(206);
    expect(rangeProbe.headers.get("content-range")).toBe(`bytes 0-1/${fullBytes.length}`);
    expect(rangeProbe.headers.get("content-length")).toBe("2");
    expect(Buffer.from(await rangeProbe.arrayBuffer())).toEqual(fullBytes.subarray(0, 2));

    // Suffix range (last 16 bytes).
    const suffixRange = await get(longId, { range: "bytes=-16" });
    expect(suffixRange.status).toBe(206);
    expect(suffixRange.headers.get("content-range")).toBe(
      `bytes ${fullBytes.length - 16}-${fullBytes.length - 1}/${fullBytes.length}`,
    );
    expect(Buffer.from(await suffixRange.arrayBuffer())).toEqual(fullBytes.subarray(fullBytes.length - 16));

    // Out-of-bounds range returns 416.
    const invalidRange = await get(longId, { range: `bytes=${fullBytes.length + 10}-` });
    expect(invalidRange.status).toBe(416);
    expect(invalidRange.headers.get("content-range")).toBe(`bytes */${fullBytes.length}`);
  });

  it("handles short clips, deduplicates concurrent requests, and does not poison cache on abort", async () => {
    if (!hasFfmpeg) return;

    // Pre-aborted caller fails with AbortError without marking the file as failed.
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      getOrGenerateVideoPreview({ fileId: shortId, filePath: shortVideoPath, duration: 2, signal: aborted.signal }),
    ).rejects.toThrow();

    // Concurrent calls share the same generation and return identical buffers.
    const [a, b] = await Promise.all([
      getOrGenerateVideoPreview({ fileId: shortId, filePath: shortVideoPath, duration: 2 }),
      getOrGenerateVideoPreview({ fileId: shortId, filePath: shortVideoPath, duration: 2 }),
    ]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a!.data).toBe(b!.data);
  });

  it("generates on-the-fly animated previews for GIF files too", async () => {
    if (!hasFfmpeg) return;
    const res = await get(gifId);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.length).toBeGreaterThan(500);
  });
});
