import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { thumbPath } from "refr/server/services/thumbs";
import { thumbUrl, THUMB_URL_VERSION } from "refr/lib/thumbs";

const auth = vi.hoisted(() => ({ allowed: true }));
vi.mock("refr/server/services/requestAuth", () => ({ requestAuthed: async () => auth.allowed }));
import { GET } from "refr/app/api/thumb/[id]/route";

const id = "ef" + "7".repeat(62);
const get = (fileId = id, headers?: HeadersInit) =>
  GET(new Request("http://localhost/api/thumb/" + fileId, { headers }), { params: Promise.resolve({ id: fileId }) });

it("serves cached bytes with ETag revalidation and returns 404 when absent", async () => {
  await fs.mkdir(path.dirname(thumbPath(id)), { recursive: true });
  await fs.writeFile(thumbPath(id), "cached-thumb");
  try {
    const response = await get();
    expect(await response.text()).toBe("cached-thumb");
    expect(response.headers.get("cache-control")).toBe("private, max-age=3600, must-revalidate");
    const etag = response.headers.get("etag");
    expect(etag).toBeTruthy();

    // Conditional request with matching ETag returns 304 without reading file bytes.
    const notModified = await get(id, { "if-none-match": etag! });
    expect(notModified.status).toBe(304);

    // Replacing via atomic rename (new inode/size) changes ETag and serves fresh bytes.
    await fs.writeFile(thumbPath(id) + ".tmp", "upright-thumb-bytes");
    await fs.rename(thumbPath(id) + ".tmp", thumbPath(id));
    const refreshed = await get(id, { "if-none-match": etag! });
    expect(refreshed.status).toBe(200);
    expect(await refreshed.text()).toBe("upright-thumb-bytes");
    expect(refreshed.headers.get("etag")).not.toBe(etag);

    await fs.rm(thumbPath(id));
    expect((await get()).status).toBe(404);
  } finally {
    await fs.rm(thumbPath(id), { force: true });
    await fs.rm(thumbPath(id) + ".tmp", { force: true });
  }
});

it("builds versioned thumbnail URLs that bypass stale immutable caches", () => {
  expect(thumbUrl(id)).toBe(`/api/thumb/${id}?v=${THUMB_URL_VERSION}`);
  expect(thumbUrl(id, 2)).toBe(`/api/thumb/${id}?v=${THUMB_URL_VERSION}&r=2`);
});

it("checks auth and validates ids before reading thumbnails", async () => {
  auth.allowed = false;
  try { expect((await get()).status).toBe(401); }
  finally { auth.allowed = true; }
  expect((await get("invalid")).status).toBe(400);
});

it("does not disguise unexpected stat or read failures as missing thumbnails", async () => {
  const failure = Object.assign(new Error("disk failure"), { code: "EIO" });
  const stat = vi.spyOn(fs, "stat").mockRejectedValueOnce(failure);
  try { await expect(get()).rejects.toBe(failure); }
  finally { stat.mockRestore(); }

  await fs.mkdir(path.dirname(thumbPath(id)), { recursive: true });
  await fs.writeFile(thumbPath(id), "cached-thumb");
  const read = vi.spyOn(fs, "readFile").mockRejectedValueOnce(failure);
  try { await expect(get()).rejects.toBe(failure); }
  finally {
    read.mockRestore();
    await fs.rm(thumbPath(id), { force: true });
  }
});
