/** Delay before starting a hover preview so fast pointer sweeps don't trigger encodes. */
export const VIDEO_PREVIEW_HOVER_DELAY_MS = 120;
const FAILED_PREVIEW_TTL_MS = 30_000;

const failedIds = new Map<string, number>();

export function hasFailedVideoPreview(id: string): boolean {
  const until = failedIds.get(id);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  failedIds.delete(id);
  return false;
}

export function markFailedVideoPreview(id: string) {
  failedIds.set(id, Date.now() + FAILED_PREVIEW_TTL_MS);
}

export function clearFailedVideoPreviews() {
  failedIds.clear();
}
