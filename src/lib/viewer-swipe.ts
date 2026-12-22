/** Gap between adjacent panes in the viewer swipe track, px. */
export const PANE_GAP = 16;

/** Default snap animation duration, ms. */
export const SNAP_MS = 220;

export type SwipeDir = -1 | 1;

export type SwipeControllerHooks = {
  setTrack: (px: number, ms?: number) => void;
  getWidth: () => number;
  hasNeighbor: (dir: SwipeDir) => boolean;
  /** Trigger navigation by `dir`; return true if a navigation was initiated. */
  onCommit: (dir: SwipeDir) => boolean;
  reduceMotion: () => boolean;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout?: (id: ReturnType<typeof globalThis.setTimeout>) => void;
};

type DragState = {
  x: number;
  y: number;
  axis: "x" | "y" | null;
  dx: number;
  lastX: number;
  lastT: number;
  v: number;
};

export type SwipeController = {
  /** Begin a single-finger touch gesture. Flushes any in-flight slide so rapid flicks chain cleanly. */
  start: (x: number, y: number, timeStamp: number) => void;
  /** Update the active drag position. */
  move: (x: number, y: number, timeStamp: number) => void;
  /** End the active drag, either committing a slide to the neighbor or snapping back. */
  end: (timeStamp: number) => void;
  /** Cancel the active drag (e.g. second finger for pinch-zoom, touchcancel). */
  cancel: () => void;
  /** Called from the track's transitionend handler. */
  onTransitionEnd: (propertyName?: string) => void;
  /** Called from layout effect after React commits a new item. */
  onNavigated: () => void;
  /** Clean up timers on unmount. */
  destroy: () => void;
};

/**
 * State machine for the viewer's horizontal swipe track.
 *
 * Keeps all timers tracked and cancellable so rapid back-to-back swipes cannot
 * fire stale fallback/safety callbacks mid-animation, and flushes an in-flight
 * slide-out if the user immediately begins the next swipe.
 */
export function createSwipeController(hooks: SwipeControllerHooks): SwipeController {
  const schedule = hooks.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const unschedule = hooks.clearTimeout ?? ((id) => globalThis.clearTimeout(id));

  let drag: DragState | null = null;
  let pendingNav: SwipeDir | null = null;
  let settling = false;
  let fallbackTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let safetyTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearTimers = () => {
    if (fallbackTimer != null) {
      unschedule(fallbackTimer);
      fallbackTimer = null;
    }
    if (safetyTimer != null) {
      unschedule(safetyTimer);
      safetyTimer = null;
    }
  };

  const finish = () => {
    const dir = pendingNav;
    if (dir == null) return;
    pendingNav = null;
    clearTimers();
    settling = true;
    const moved = hooks.onCommit(dir);
    if (!moved) {
      settling = false;
      hooks.setTrack(drag?.axis === "x" ? drag.dx : 0);
      return;
    }
    // Safety net if controlled navigation didn't actually change the rendered item
    safetyTimer = schedule(() => {
      safetyTimer = null;
      if (!settling) return;
      settling = false;
      hooks.setTrack(drag?.axis === "x" ? drag.dx : 0);
    }, 300);
  };

  return {
    start(x, y, timeStamp) {
      // If the previous swipe is still finishing its slide-out animation, commit it
      // right away so fast flick-flick-flick browsing never drops gestures.
      if (pendingNav != null) finish();
      drag = { x, y, axis: null, dx: 0, lastX: x, lastT: timeStamp, v: 0 };
    },

    move(x, y, timeStamp) {
      const d = drag;
      if (!d) return;
      const dx = x - d.x;
      const dy = y - d.y;
      if (!d.axis) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
        d.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      }
      if (d.axis !== "x") return;
      const dt = timeStamp - d.lastT;
      if (dt > 0) d.v = 0.8 * ((x - d.lastX) / dt) + 0.2 * d.v;
      d.lastX = x;
      d.lastT = timeStamp;
      const dir: SwipeDir = dx < 0 ? 1 : -1;
      // rubber-band past either end of the list
      d.dx = hooks.hasNeighbor(dir) ? dx : dx * 0.25;
      hooks.setTrack(d.dx);
    },

    end(timeStamp) {
      const d = drag;
      drag = null;
      if (d?.axis !== "x") return;
      const width = hooks.getWidth();
      const dir: SwipeDir = d.dx < 0 ? 1 : -1;
      const v = timeStamp - d.lastT > 80 ? 0 : d.v;
      const flung = Math.abs(v) > 0.45 && Math.sign(v) === Math.sign(d.dx) && Math.abs(d.dx) > 24;
      if (!hooks.hasNeighbor(dir) || width <= 0 || !(Math.abs(d.dx) > width * 0.22 || flung)) {
        hooks.setTrack(0, SNAP_MS);
        return;
      }
      clearTimers();
      pendingNav = dir;
      const remaining = width + PANE_GAP - Math.abs(d.dx);
      if (hooks.reduceMotion() || remaining <= 0) {
        finish();
        return;
      }
      // finish the slide at the finger's speed (clamped) so a fast fling doesn't decelerate
      const ms = Math.round(Math.min(SNAP_MS, Math.max(120, remaining / Math.max(Math.abs(v), 0.1))));
      hooks.setTrack(-dir * (width + PANE_GAP), ms);
      // transitionend can be skipped (hidden tab, interrupted transition)
      fallbackTimer = schedule(finish, ms + 80);
    },

    cancel() {
      if (!drag) return;
      const wasX = drag.axis === "x";
      drag = null;
      if (wasX) hooks.setTrack(0, SNAP_MS);
    },

    onTransitionEnd(propertyName) {
      if (propertyName && propertyName !== "transform") return;
      finish();
    },

    onNavigated() {
      const wasSettling = settling;
      clearTimers();
      pendingNav = null;
      settling = false;
      if (!wasSettling) {
        drag = null;
        hooks.setTrack(0);
      } else {
        hooks.setTrack(drag?.axis === "x" ? drag.dx : 0);
      }
    },

    destroy() {
      clearTimers();
      drag = null;
      pendingNav = null;
      settling = false;
    },
  };
}
