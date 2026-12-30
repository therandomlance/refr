/** Bumped whenever thumbnail rendering changes (e.g. EXIF orientation repair)
 *  so browsers bypass any previously-cached `immutable` `/api/thumb/<id>` responses. */
export const THUMB_URL_VERSION = 2;

/** Bumped whenever on-the-fly video preview encoding parameters change. */
export const VIDEO_PREVIEW_URL_VERSION = 2;

export function thumbUrl(id: string, retry = 0): string {
  return retry > 0
    ? `/api/thumb/${id}?v=${THUMB_URL_VERSION}&r=${retry}`
    : `/api/thumb/${id}?v=${THUMB_URL_VERSION}`;
}

export function videoPreviewUrl(id: string): string {
  return `/api/thumb/${id}/preview?v=${VIDEO_PREVIEW_URL_VERSION}`;
}

export function searchImageThumbUrl(id: string): string {
  return `/api/search/image/${id}`;
}
