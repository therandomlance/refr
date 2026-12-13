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

function arm() {
  if (timer) clearTimeout(timer);
  timer = null;
  const scanTime = get().scanTime;
  if (!scanTime) return;
  timer = setTimeout(() => {
    void scanNow()
      .then(async () => {
        if (get().ml.enabled && get().ml.autoCluster) {
          const { thumbStatus, registerOnThumbDrain } = await import("./thumbs");
          const { rebuildIfStale } = await import("./clusters");
          if (thumbStatus().running) {
            // New files from tonight's scan are still getting thumbnails/embeddings;
            // refresh visual groups once the thumb drain + embedding pass finishes.
            let fired = false;
            registerOnThumbDrain("scheduler:autoCluster", () => {
              if (fired) return;
              fired = true;
              void (async () => {
                const { enqueueEmbeddings } = await import("./ml");
                await enqueueEmbeddings();
                if (get().ml.enabled && get().ml.autoCluster) {
                  await rebuildIfStale();
                }
              })().catch((e) => console.error("[scheduler] post-thumb visual groups refresh failed:", e));
            });
          } else {
            await rebuildIfStale().catch((e) => console.error("[scheduler] visual groups refresh failed:", e));
          }
        }
        if (!get().backup.enabled) return;
        const { snapshotDb } = await import("./backup");
        await snapshotDb();
      })
      .catch((e) => console.error("[scheduler] nightly scan/backup failed:", e))
      .finally(arm);
  }, msUntilNext(scanTime));
  timer.unref?.();
}

export function startScheduler() {
  arm();
  configEvents.on("change", arm);
}
