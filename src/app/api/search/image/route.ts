import { NextResponse } from "next/server";
import { requestAuthed } from "refr/server/services/requestAuth";
import { SidecarError } from "refr/server/services/ml";
import {
  embedAndCacheSearchImage,
  MAX_SEARCH_IMAGE_BYTES,
  SearchImageError,
} from "refr/server/services/searchImageCache";

async function readBoundedBody(req: Request, maxBytes: number): Promise<Buffer> {
  const lenHeader = req.headers.get("content-length");
  if (lenHeader) {
    const len = Number(lenHeader);
    if (Number.isFinite(len) && len > maxBytes) {
      throw new SearchImageError("Image is too large (max 25 MB).", 413);
    }
  }
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new SearchImageError("Image is too large (max 25 MB).", 413);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Accept a dragged or pasted image, compute (or reuse cached) CLIP embedding,
 * and return its content-addressed cache ID for `kind: "image"` search tokens.
 */
export async function POST(req: Request) {
  if (!(await requestAuthed())) return new NextResponse(null, { status: 401 });

  try {
    const contentType = req.headers.get("content-type")?.toLowerCase() ?? "";
    let bytes: Buffer;
    if (contentType.includes("multipart/form-data")) {
      const lenHeader = req.headers.get("content-length");
      if (lenHeader) {
        const len = Number(lenHeader);
        if (Number.isFinite(len) && len > MAX_SEARCH_IMAGE_BYTES + 256 * 1024) {
          throw new SearchImageError("Image is too large (max 25 MB).", 413);
        }
      }
      const form = await req.formData();
      const entry = form.get("file") ?? form.get("image");
      if (!(entry instanceof Blob)) {
        throw new SearchImageError("Missing image file.", 400);
      }
      if (entry.size > MAX_SEARCH_IMAGE_BYTES) {
        throw new SearchImageError("Image is too large (max 25 MB).", 413);
      }
      bytes = Buffer.from(await entry.arrayBuffer());
    } else {
      bytes = await readBoundedBody(req, MAX_SEARCH_IMAGE_BYTES);
    }

    const result = await embedAndCacheSearchImage(bytes);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof SearchImageError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof SidecarError) {
      return NextResponse.json({ error: err.message }, { status: 503 });
    }
    console.error("[search-image] upload failed:", err);
    return NextResponse.json({ error: "Could not process image." }, { status: 500 });
  }
}
