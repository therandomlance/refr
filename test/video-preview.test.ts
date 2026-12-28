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
  computePreviewSeek,
  getOrGenerateVideoPreview,
  PREVIEW_MAX_DIM,
  resetVideoPreviewState,
  videoPreviewCacheStats,
} from "refr/server/services/videoPreview";
import { videoPreviewUrl, VIDEO_PREVIEW_URL_VERSION } from "refr/lib/thumbs";
import { VideoPreviewScheduler } from "refr/lib/video-preview";
import { filterSettingsSections } from "refr/lib/settings-search";

const execFileP = promisify(execFile);

const auth = vi.hoisted(() => ({ allowed: true }));
vi.mock("refr/server/services/requestAuth", () => ({ requestAuthed: async () => auth.allowed }));
import { GET } from "refr/app/api/thumb/[id]/preview/route";

describe("video preview helpers and scheduler", () => {
  it("computes seek offsets cleanly for short, long, and unknown durations", () => {
    expect(computePreviewSeek(null)).toBe(0);
    expect(computePreviewSeek(undefined)).toBe(0);
    expect(computePreviewSeek(0)).toBe(0);
    expect(computePreviewSeek(2)).toBe(0);
    expect(computePreviewSeek(4.5)).toBe(0);
    expect(computePreviewSeek(5)).toBeCloseTo(0.5);
    expect(computePreviewSeek(30)).toBeCloseTo(3);
    expect(computePreviewSeek(600)).toBeCloseTo(60);
  });

  it("builds versioned preview URLs and indexes the setting in settings search", () => {
    const id = "ab" + "1".repeat(62);
    expect(videoPreviewUrl(id)).toBe(`/api/thumb/${id}/preview?v=${VIDEO_PREVIEW_URL_VERSION}`);
    expect(filterSettingsSections("animated video").map((r) => r.section.id)).toEqual(["appearance"]);
    expect(filterSettingsSections("looping preview").map((r) => r.section.id)).toEqual(["appearance"]);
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

  it("caps concurrent loads and active players and prioritizes hovered tiles", () => {
    const sched = new VideoPreviewScheduler({ maxActive: 3, maxConcurrentLoads: 2 });
    const active = new Map<string, boolean>();
    const makeCb = (id: string) => (on: boolean) => active.set(id, on);

    const h1 = sched.register("v1", makeCb("v1"));
    const h2 = sched.register("v2", makeCb("v2"));
    const h3 = sched.register("v3", makeCb("v3"));
    const h4 = sched.register("v4", makeCb("v4"));

    // Only 2 loads run concurrently at first.
    expect(sched.stats()).toEqual({ total: 4, active: 2, loading: 2, playing: 0 });
    expect(active.get("v1")).toBe(true);
    expect(active.get("v2")).toBe(true);
    expect(active.get("v3")).toBeUndefined();

    // Finishing load on v1 frees a load slot so v3 begins loading.
    sched.markLoaded(h1);
    expect(sched.stats()).toEqual({ total: 4, active: 3, loading: 2, playing: 1 });
    expect(active.get("v3")).toBe(true);
    expect(active.get("v4")).toBeUndefined();

    // Finishing v2 and v3 hits maxActive (3); v4 stays idle.
    sched.markLoaded(h2);
    sched.markLoaded(h3);
    expect(sched.stats()).toEqual({ total: 4, active: 3, loading: 0, playing: 3 });
    expect(active.get("v4")).toBeUndefined();

    // Hovering v4 evicts the oldest non-hovered active tile (v1) and starts loading v4.
    sched.setHovered(h4, true);
    expect(active.get("v1")).toBe(false);
    expect(active.get("v4")).toBe(true);
    expect(sched.stats()).toEqual({ total: 4, active: 3, loading: 1, playing: 2 });

    // Failing v4 marks it failed, unregisters it, and promotes v1 back.
    sched.markFailed(h4);
    expect(sched.hasFailed("v4")).toBe(true);
    expect(active.get("v4")).toBe(false);
    expect(active.get("v1")).toBe(true);

    // Failed IDs are skipped until clearFailures() is called.
    sched.register("v4", makeCb("v4"));
    expect(active.get("v4")).toBe(false);
    sched.clearFailures();
    expect(sched.hasFailed("v4")).toBe(false);

    sched.unregister(h1);
    sched.unregister(h2);
    sched.unregister(h3);
    expect(sched.stats()).toEqual({ total: 0, active: 0, loading: 0, playing: 0 });
  });
});

describe("on-the-fly video preview generation and API route", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-vprev-test-"));
  const longVideoPath = path.join(dir, "long.mp4");
  const shortVideoPath = path.join(dir, "short.mp4");
  const imagePath = path.join(dir, "still.png");
  const longId = "a1" + "2".repeat(62);
  const shortId = "a2" + "3".repeat(62);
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
      hasFfmpeg = true;
    } catch {
      hasFfmpeg = false;
    }
    fs.writeFileSync(imagePath, "fake-png");

    const now = new Date();
    await db.file.create({
      data: {
        id: longId, size: 1000n, mtime: now, mediaType: "video", width: 640, height: 360, duration: 8,
        paths: { create: { path: longVideoPath, size: 1000n, mtime: now } },
      },
    });
    await db.file.create({
      data: {
        id: shortId, size: 500n, mtime: now, mediaType: "video", width: 480, height: 270, duration: 2,
        paths: { create: { path: shortVideoPath, size: 500n, mtime: now } },
      },
    });
    await db.file.create({
      data: {
        id: imageId, size: 100n, mtime: now, mediaType: "image", width: 100, height: 100,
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
    await db.file.deleteMany({ where: { id: { in: [longId, shortId, imageId] } } });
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
});
