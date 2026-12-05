import fs from "node:fs/promises";
import { NextResponse } from "next/server";
import { requestAuthed } from "refr/server/services/requestAuth";
import { thumbPath, thumbStatus } from "refr/server/services/thumbs";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await requestAuthed())) return new NextResponse(null, { status: 401 });
  const { id } = await ctx.params;
  if (!/^[0-9a-f]{64}$/.test(id)) return new NextResponse(null, { status: 400 });
  const file = thumbPath(id);
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return new NextResponse(null, { status: 404 });
    }
    throw error;
  }
  const etag = `W/"${stat.ino.toString(16)}-${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
  // Don't pin thumbnails in browser cache while regeneration is in flight;
  // once idle, allow short-term caching with ETag revalidation (no `immutable`,
  // so reloads and post-rebuild requests pick up regenerated files).
  const cacheControl = thumbStatus().running
    ? "private, no-cache"
    : "private, max-age=3600, must-revalidate";
  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch?.split(",").some((t) => t.trim() === etag)) {
    return new NextResponse(null, {
      status: 304,
      headers: { etag, "cache-control": cacheControl },
    });
  }
  let buf: Buffer;
  try {
    buf = await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return new NextResponse(null, { status: 404 });
    }
    throw error;
  }
  return new NextResponse(new Uint8Array(buf), {
    headers: {
      "content-type": "image/webp",
      etag,
      "cache-control": cacheControl,
    },
  });
}
