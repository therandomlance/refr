import "server-only";
import { configEvents, get } from "./config";
import { scanNow } from "./scanner";

let timer: NodeJS.Timeout | null = null;

function msUntilNext(time: string): number {
  const [h, m] = time.split(":").map(Number);
  const now = new Date();
  const next = new Date(now);
  next.setHours(h ?? 0, m ?? 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

const AUTO_CLUSTER_HOOK_KEY = "scheduler:autoCluster";

/**
 * Refresh canonical visual groups after a nightly scan once thumbnails and
 * embeddings have settled. If thumbnails are still running, defers to thumb
 * drain (re-deferring if thumbs restart mid-embedding) so newly scanned files
 * are embedded before staleness is checked and visual groups are rebuilt.
 */
export async function refreshVisualGroupsAfterScan(): Promise<void> {
  if (!get().ml.enabled || !get().ml.autoCluster) return;
  const { thumbStatus, registerOnThumbDrain, unregisterOnThumbDrain } = await import("./thumbs");

  if (thumbStatus().running) {
    registerOnThumbDrain(AUTO_CLUSTER_HOOK_KEY, () => {
      unregisterOnThumbDrain(AUTO_CLUSTER_HOOK_KEY);
      void refreshVisualGroupsAfterScan().catch((e) =>
        console.error("[scheduler] post-thumb visual groups refresh failed:", e),
      );
    });
    return;
  }

  const { waitForEmbeddings } = await import("./ml");
  await waitForEmbeddings();

  if (!get().ml.enabled || !get().ml.autoCluster) return;
  if (thumbStatus().running) {
    // Thumbnails restarted while embeddings were running (pausing the embed pass);
    // wait for this thumb pass to drain before rebuilding visual groups.
    registerOnThumbDrain(AUTO_CLUSTER_HOOK_KEY, () => {
      unregisterOnThumbDrain(AUTO_CLUSTER_HOOK_KEY);
      void refreshVisualGroupsAfterScan().catch((e) =>
        console.error("[scheduler] post-thumb visual groups refresh failed:", e),
      );
    });
    return;
  }

  const { rebuildIfStale } = await import("./clusters");
  await rebuildIfStale();
}

export async function runNightlyTasks(): Promise<void> {
  await scanNow();
  await refreshVisualGroupsAfterScan().catch((e) =>
    console.error("[scheduler] visual groups refresh failed:", e),
  );
  if (!get().backup.enabled) return;
  const { snapshotDb } = await import("./backup");
  await snapshotDb();
}

function arm() {
  if (timer) clearTimeout(timer);
  timer = null;
  const scanTime = get().scanTime;
  if (!scanTime) return;
  timer = setTimeout(() => {
    void runNightlyTasks()
      .catch((e) => console.error("[scheduler] nightly scan/backup failed:", e))
      .finally(arm);
  }, msUntilNext(scanTime));
  timer.unref?.();
}

export function startScheduler() {
  arm();
  configEvents.on("change", arm);
}
