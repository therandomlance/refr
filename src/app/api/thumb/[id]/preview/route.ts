import fsp from "node:fs/promises";
import { NextResponse } from "next/server";
import { db } from "refr/server/db";
import * as config from "refr/server/services/config";
import { requestAuthed } from "refr/server/services/requestAuth";
import { getOrGenerateVideoPreview } from "refr/server/services/videoPreview";

const NO_STORE = { "cache-control": "private, no-store" };

/** Serves a short looping preview clip for a video, computed on the fly with Range support. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await requestAuthed())) return new NextResponse(null, { status: 401 });
  const { id } = await ctx.params;
  if (!/^[0-9a-f]{64}$/.test(id)) return new NextResponse(null, { status: 400 });
  if (!config.get().animatedVideoThumbnails) {
    return new NextResponse(null, { status: 404, headers: NO_STORE });
  }

  const file = await db.file.findUnique({
    where: { hash: id },
    select: { mediaType: true, duration: true, width: true, height: true, paths: { select: { path: true } } },
  });
  const isGif = file?.paths.some((p) => p.path.toLowerCase().endsWith(".gif")) ?? false;
  if (!file || (file.mediaType !== "video" && !isGif)) {
    return new NextResponse(null, { status: 404, headers: NO_STORE });
  }

  // Prefer a .gif path when previewing a GIF that may also have non-gif paths.
  const candidates =
    file.mediaType === "video"
      ? file.paths
      : [...file.paths].sort((a, b) => Number(b.path.toLowerCase().endsWith(".gif")) - Number(a.path.toLowerCase().endsWith(".gif")));
  let existing: string | null = null;
  for (const p of candidates) {
    if (await fsp.access(p.path).then(() => true, () => false)) {
      existing = p.path;
      break;
    }
  }
  if (!existing) return new NextResponse(null, { status: 404, headers: NO_STORE });

  let preview;
  try {
    preview = await getOrGenerateVideoPreview({
      fileId: id,
      filePath: existing,
      duration: file.duration,
      width: file.width,
      height: file.height,
      signal: req.signal,
    });
  } catch (err) {
    if (req.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      return new NextResponse(null, { status: 499, headers: NO_STORE });
    }
    throw err;
  }

  if (!preview) return new NextResponse(null, { status: 404, headers: NO_STORE });

  const { data, contentType } = preview;
  const total = data.length;
  const baseHeaders: Record<string, string> = {
    "content-type": contentType,
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    // id = sha256 content hash, URL carries `?v=` version param: browser can cache permanently.
    "cache-control": "private, max-age=31536000, immutable",
  };

  const range = req.headers.get("range");
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && !(m[1] === "" && m[2] === "")) {
      let start: number;
      let end: number;
      if (m[1] === "") {
        const suffix = parseInt(m[2]!, 10);
        if (suffix <= 0) {
          return new NextResponse(null, {
            status: 416,
            headers: { "content-range": `bytes */${total}` },
          });
        }
        start = Math.max(0, total - suffix);
        end = total - 1;
      } else {
        start = parseInt(m[1]!, 10);
        end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
      }
      if (start < total && start <= end) {
        const slice = data.subarray(start, end + 1);
        return new NextResponse(new Uint8Array(slice), {
          status: 206,
          headers: {
            ...baseHeaders,
            "content-range": `bytes ${start}-${end}/${total}`,
            "content-length": String(slice.length),
          },
        });
      }
      return new NextResponse(null, {
        status: 416,
        headers: { "content-range": `bytes */${total}` },
      });
    }
  }

  return new NextResponse(new Uint8Array(data), {
    headers: {
      ...baseHeaders,
      "content-length": String(total),
    },
  });
}
