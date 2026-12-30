const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|tiff?|heic|heif)$/i;
const LIBRARY_URL_RE = /\/api\/(?:thumb|file)\/([0-9a-f]{64})(?:$|[?#])/;
const SEARCH_IMAGE_URL_RE = /\/api\/search\/image\/([0-9a-f]{64})(?:$|[?#])/;
const IMG_SRC_RE = /<img\b[^>]*\bsrc=["']([^"']+)["']/i;
const DATA_IMAGE_RE = /^data:(image\/[a-z0-9.+-]+)(?:;charset=[^;,]+)?(;base64)?,(.*)$/i;

export type DroppedImageSource =
  | { kind: "file"; file: File }
  | { kind: "dataUrl"; url: string }
  | { kind: "library"; fileId: string }
  | { kind: "cachedImage"; id: string };

export function isImageFile(file: { type?: string; name?: string }): boolean {
  if (file.type?.toLowerCase().startsWith("image/")) return true;
  if (!file.type && file.name && IMAGE_EXT_RE.test(file.name)) return true;
  return false;
}

/** Fast check usable during dragenter/dragover when browsers hide file contents. */
export function dataTransferMayContainImage(
  dt: Pick<DataTransfer, "types" | "items"> | null | undefined,
): boolean {
  if (!dt) return false;
  if (dt.items && dt.items.length > 0) {
    for (const item of Array.from(dt.items)) {
      if (item.kind === "file" && (!item.type || item.type.toLowerCase().startsWith("image/"))) {
        return true;
      }
    }
  }
  const types = Array.from(dt.types ?? []);
  return types.includes("Files") || types.includes("text/uri-list");
}

/** Extract an image File from a paste event's clipboardData, if one is present. */
export function extractImageFromClipboard(
  dt: Pick<DataTransfer, "items" | "files"> | null | undefined,
): File | null {
  if (!dt) return null;
  if (dt.items && dt.items.length > 0) {
    for (const item of Array.from(dt.items)) {
      if (item.kind !== "file") continue;
      if (item.type && !item.type.toLowerCase().startsWith("image/")) continue;
      const file = item.getAsFile();
      if (file && isImageFile(file)) return file;
    }
  }
  if (dt.files && dt.files.length > 0) {
    for (const file of Array.from(dt.files)) {
      if (isImageFile(file)) return file;
    }
  }
  return null;
}

function classifyImageUrl(rawUrl: string, origin?: string): DroppedImageSource | null {
  const url = rawUrl.trim();
  if (!url || url.startsWith("#")) return null;
  if (DATA_IMAGE_RE.test(url)) return { kind: "dataUrl", url };

  let pathname = url;
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      if (origin && parsed.origin !== origin) return null;
      pathname = parsed.pathname + parsed.search;
    } catch {
      return null;
    }
  }
  const searchImgMatch = SEARCH_IMAGE_URL_RE.exec(pathname);
  if (searchImgMatch?.[1]) return { kind: "cachedImage", id: searchImgMatch[1] };
  const libMatch = LIBRARY_URL_RE.exec(pathname);
  if (libMatch?.[1]) return { kind: "library", fileId: libMatch[1] };
  return null;
}

/** Extract an image file, data URL, or same-origin refr image from a drop event. */
export function extractImageFromDataTransfer(
  dt: Pick<DataTransfer, "items" | "files" | "getData"> | null | undefined,
  origin?: string,
): DroppedImageSource | null {
  if (!dt) return null;
  const file = extractImageFromClipboard(dt);
  if (file) return { kind: "file", file };

  const uriList = dt.getData?.("text/uri-list") ?? "";
  for (const line of uriList.split(/\r?\n/)) {
    const found = classifyImageUrl(line, origin);
    if (found) return found;
  }

  const html = dt.getData?.("text/html") ?? "";
  if (html) {
    const match = IMG_SRC_RE.exec(html);
    if (match?.[1]) {
      const decoded = match[1].replace(/&amp;/g, "&");
      const found = classifyImageUrl(decoded, origin);
      if (found) return found;
    }
  }

  return null;
}

/** Convert a `data:image/...` URI into a Blob without issuing a fetch request. */
export function dataUrlToBlob(dataUrl: string): Blob | null {
  const match = DATA_IMAGE_RE.exec(dataUrl.trim());
  if (!match) return null;
  const mime = match[1]!;
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? "";
  try {
    if (isBase64) {
      const binary = atob(payload);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Blob([bytes], { type: mime });
    }
    const decoded = decodeURIComponent(payload);
    return new Blob([decoded], { type: mime });
  } catch {
    return null;
  }
}
