/**
 * Coordinates visible animated video thumbnail previews in the gallery:
 * - Caps concurrent network/ffmpeg loads so static thumbnails & API calls keep free connections.
 * - Caps simultaneous playing `<video>` elements to stay within browser hardware decoder limits.
 * - Prioritizes the hovered tile so hovering any visible video always plays it.
 */

export const MAX_ACTIVE_VIDEO_PREVIEWS = 12;
export const MAX_CONCURRENT_VIDEO_LOADS = 2;
export const VIDEO_PREVIEW_DWELL_MS = 150;

export type VideoPreviewHandle = {
  readonly id: string;
  hovered: boolean;
  state: "idle" | "loading" | "playing";
  readonly onChange: (active: boolean) => void;
};

export class VideoPreviewScheduler {
  private readonly maxActive: number;
  private readonly maxConcurrentLoads: number;
  private readonly entries = new Set<VideoPreviewHandle>();
  private readonly failedIds = new Set<string>();

  constructor(opts?: { maxActive?: number; maxConcurrentLoads?: number }) {
    this.maxActive = opts?.maxActive ?? MAX_ACTIVE_VIDEO_PREVIEWS;
    this.maxConcurrentLoads = opts?.maxConcurrentLoads ?? MAX_CONCURRENT_VIDEO_LOADS;
  }

  hasFailed(id: string): boolean {
    return this.failedIds.has(id);
  }

  clearFailures() {
    this.failedIds.clear();
  }

  register(id: string, onChange: (active: boolean) => void, hovered = false): VideoPreviewHandle {
    const handle: VideoPreviewHandle = { id, hovered, state: "idle", onChange };
    if (this.failedIds.has(id)) return handle;
    this.entries.add(handle);
    this.pump();
    return handle;
  }

  unregister(handle: VideoPreviewHandle) {
    if (!this.entries.delete(handle)) return;
    const wasActive = handle.state !== "idle";
    handle.state = "idle";
    if (wasActive) handle.onChange(false);
    this.pump();
  }

  setHovered(handle: VideoPreviewHandle, hovered: boolean) {
    if (handle.hovered === hovered) return;
    handle.hovered = hovered;
    if (hovered && this.entries.has(handle) && handle.state === "idle") {
      this.pump();
    }
  }

  markLoaded(handle: VideoPreviewHandle) {
    if (!this.entries.has(handle) || handle.state !== "loading") return;
    handle.state = "playing";
    this.pump();
  }

  markFailed(handle: VideoPreviewHandle) {
    this.failedIds.add(handle.id);
    this.unregister(handle);
  }

  stats() {
    let active = 0;
    let loading = 0;
    let playing = 0;
    for (const e of this.entries) {
      if (e.state === "loading") {
        loading++;
        active++;
      } else if (e.state === "playing") {
        playing++;
        active++;
      }
    }
    return { total: this.entries.size, active, loading, playing };
  }

  private pump() {
    let activeCount = 0;
    let loadingCount = 0;
    for (const e of this.entries) {
      if (e.state === "loading") {
        loadingCount++;
        activeCount++;
      } else if (e.state === "playing") {
        activeCount++;
      }
    }

    // Prioritize hovered idle entries before normal idle entries (preserving insertion order within each tier).
    const idleHovered: VideoPreviewHandle[] = [];
    const idleNormal: VideoPreviewHandle[] = [];
    for (const e of this.entries) {
      if (e.state !== "idle") continue;
      if (this.failedIds.has(e.id)) continue;
      if (e.hovered) idleHovered.push(e);
      else idleNormal.push(e);
    }

    // If a hovered tile wants to play and we're at active capacity, evict the oldest non-hovered active tile.
    for (const candidate of idleHovered) {
      if (loadingCount >= this.maxConcurrentLoads) break;
      if (activeCount >= this.maxActive) {
        const victim = this.findEvictionCandidate();
        if (!victim) break;
        if (victim.state === "loading") loadingCount--;
        activeCount--;
        victim.state = "idle";
        victim.onChange(false);
      }
      candidate.state = "loading";
      loadingCount++;
      activeCount++;
      candidate.onChange(true);
    }

    for (const candidate of idleNormal) {
      if (loadingCount >= this.maxConcurrentLoads || activeCount >= this.maxActive) break;
      candidate.state = "loading";
      loadingCount++;
      activeCount++;
      candidate.onChange(true);
    }
  }

  private findEvictionCandidate(): VideoPreviewHandle | null {
    // Prefer evicting an already-playing non-hovered tile first, then a loading non-hovered tile.
    let loadingFallback: VideoPreviewHandle | null = null;
    for (const e of this.entries) {
      if (e.hovered || e.state === "idle") continue;
      if (e.state === "playing") return e;
      loadingFallback ??= e;
    }
    return loadingFallback;
  }
}

export const videoPreviewScheduler = new VideoPreviewScheduler();
