/** Bumped whenever thumbnail rendering changes (e.g. EXIF orientation repair)
 *  so browsers bypass any previously-cached `immutable` `/api/thumb/<id>` responses. */
export const THUMB_URL_VERSION = 2;

export function thumbUrl(id: string, retry = 0): string {
  return retry > 0
    ? `/api/thumb/${id}?v=${THUMB_URL_VERSION}&r=${retry}`
    : `/api/thumb/${id}?v=${THUMB_URL_VERSION}`;
}
