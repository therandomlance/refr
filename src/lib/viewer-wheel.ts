export type WheelNavDir = -1 | 1;

export type WheelNavEvent = Pick<
  WheelEvent,
  "deltaX" | "deltaY" | "deltaMode" | "ctrlKey" | "metaKey" | "altKey" | "timeStamp"
>;

export type WheelNavController = {
  /** Feed a wheel event; returns +1 (next), -1 (previous), or null when suppressed/accumulating. */
  step: (e: WheelNavEvent) => WheelNavDir | null;
  /** Reset accumulated gesture state. */
  reset: () => void;
};

const LINE_PX = 40;
const PAGE_PX = 400;
const THRESHOLD_PX = 32;
const IDLE_RESET_MS = 180;
const STREAM_GAP_MS = 40;
const STREAM_LOCK_MS = 260;
const DISCRETE_MIN_GAP_MS = 30;

/**
 * Translates wheel events into single-image navigation steps (-1 / +1) for both
 * notched mouse wheels and continuous trackpads.
 *
 * - Discrete mouse wheel notches trigger immediately (1 notch = 1 image, even on fast rolls).
 * - Continuous trackpad streams accumulate to a threshold, step once, then ignore
 *   decaying inertia tails until the gesture stops, reverses, or accelerates again.
 */
export function createWheelNavController(): WheelNavController {
  let accum = 0;
  let lastDir: WheelNavDir | 0 = 0;
  let lastEventAt = -Infinity;
  let lastFireAt = -Infinity;
  let inStream = false;
  let locked = false;
  let minAbsAfterFire = Infinity;
  let prevAbsDy = 0;

  const reset = () => {
    accum = 0;
    lastDir = 0;
    lastEventAt = -Infinity;
    lastFireAt = -Infinity;
    inStream = false;
    locked = false;
    minAbsAfterFire = Infinity;
    prevAbsDy = 0;
  };

  return {
    reset,
    step(e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return null;

      const scale = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? PAGE_PX : 1;
      const dy = e.deltaY * scale;
      const dx = e.deltaX * scale;
      if (dy === 0 || Math.abs(dx) > Math.abs(dy)) return null;

      const dir: WheelNavDir = dy > 0 ? 1 : -1;
      const absDy = Math.abs(dy);
      const now = e.timeStamp;
      const dt = lastEventAt === -Infinity ? Infinity : Math.max(0, now - lastEventAt);

      if (dt > IDLE_RESET_MS || (lastDir !== 0 && dir !== lastDir)) {
        accum = 0;
        inStream = false;
        locked = false;
        minAbsAfterFire = Infinity;
        prevAbsDy = 0;
      } else if (e.deltaMode === 0 && dt < STREAM_GAP_MS) {
        inStream = true;
      }

      lastEventAt = now;
      lastDir = dir;

      const isDiscrete = e.deltaMode !== 0 || (!inStream && absDy >= THRESHOLD_PX);
      if (isDiscrete) {
        if (now - lastFireAt < DISCRETE_MIN_GAP_MS) {
          prevAbsDy = absDy;
          return null;
        }
        accum = 0;
        lastFireAt = now;
        locked = true;
        minAbsAfterFire = absDy;
        prevAbsDy = absDy;
        return dir;
      }

      if (locked) {
        const canUnlock =
          now - lastFireAt >= STREAM_LOCK_MS &&
          (absDy > minAbsAfterFire * 1.4 + 3 || (absDy >= 25 && absDy >= prevAbsDy));
        if (!canUnlock) {
          if (absDy < minAbsAfterFire) minAbsAfterFire = absDy;
          prevAbsDy = absDy;
          return null;
        }
        locked = false;
        accum = 0;
      }

      prevAbsDy = absDy;
      accum += dy;
      if (Math.abs(accum) >= THRESHOLD_PX) {
        accum = 0;
        lastFireAt = now;
        locked = true;
        minAbsAfterFire = absDy;
        return dir;
      }
      return null;
    },
  };
}
