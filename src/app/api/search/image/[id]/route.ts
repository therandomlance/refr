import { NextResponse } from "next/server";
import { requestAuthed } from "refr/server/services/requestAuth";
import { isValidSearchImageId, readSearchImageThumb } from "refr/server/services/searchImageCache";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await requestAuthed())) return new NextResponse(null, { status: 401 });
  const { id } = await ctx.params;
  if (!isValidSearchImageId(id)) return new NextResponse(null, { status: 400 });

  const hit = await readSearchImageThumb(id);
  if (!hit) return new NextResponse(null, { status: 404 });

  const etag = `W/"${hit.stat.ino.toString(16)}-${hit.stat.size.toString(16)}-${Math.trunc(hit.stat.mtimeMs).toString(16)}"`;
  const cacheControl = "private, max-age=86400, immutable";
  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch?.split(",").some((t) => t.trim() === etag)) {
    return new NextResponse(null, {
      status: 304,
      headers: { etag, "cache-control": cacheControl },
    });
  }

  return new NextResponse(new Uint8Array(hit.buf), {
    headers: {
      "content-type": "image/webp",
      etag,
      "cache-control": cacheControl,
    },
  });
}
