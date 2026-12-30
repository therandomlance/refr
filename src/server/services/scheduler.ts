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
let activeThumbWaiter: (() => void) | null = null;

async function waitForThumbDrain(): Promise<void> {
  const { thumbStatus, registerOnThumbDrain, unregisterOnThumbDrain } = await import("./thumbs");
  if (!thumbStatus().running) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      if (activeThumbWaiter === done) activeThumbWaiter = null;
      unregisterOnThumbDrain(AUTO_CLUSTER_HOOK_KEY);
      resolve();
    };
    activeThumbWaiter?.();
    activeThumbWaiter = done;
    registerOnThumbDrain(AUTO_CLUSTER_HOOK_KEY, done);
    if (!thumbStatus().running) done();
  });
}

/**
 * Refresh canonical visual groups after a nightly scan once thumbnails and
 * embeddings have settled. Awaits thumb drain (looping if thumbs restart
 * mid-embedding), embedding completion, and visual group rebuild so nightly
 * tasks stay strictly sequenced (no VACUUM INTO contending with thumbs,
 * embeddings, or cluster.py).
 */
export async function refreshVisualGroupsAfterScan(): Promise<void> {
  if (!get().ml.enabled || !get().ml.autoCluster) return;
  const { thumbStatus } = await import("./thumbs");
  const { waitForEmbeddings } = await import("./ml");

  for (;;) {
    if (!get().ml.enabled || !get().ml.autoCluster) return;
    if (thumbStatus().running) {
      await waitForThumbDrain();
      continue;
    }
    await waitForEmbeddings();
    if (!get().ml.enabled || !get().ml.autoCluster) return;
    if (thumbStatus().running) continue;
    break;
  }

  const { rebuildIfStale } = await import("./clusters");
  await rebuildIfStale();
}

export async function runNightlyTasks(): Promise<void> {
  await scanNow();
  await refreshVisualGroupsAfterScan().catch((e) =>
    console.error("[scheduler] visual groups refresh failed:", e),
  );
  const { maintainDb } = await import("./dbMigrate");
  await maintainDb().catch((e) =>
    console.error("[scheduler] db maintenance failed:", e),
  );
  if (!get().backup.enabled) return;
  // Wait for any thumbnail catch-up to finish before VACUUM INTO so the backup
  // doesn't contend with catchUpMissingThumbs() on Prisma's single SQLite connection.
  await waitForThumbDrain();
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
