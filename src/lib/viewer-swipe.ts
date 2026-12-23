/** Gap between adjacent panes in the viewer swipe track, px. */
export const PANE_GAP = 16;

/** Default snap animation duration, ms. */
export const SNAP_MS = 220;

/** Slide-out duration when dismissing vertically, ms. */
export const DISMISS_MS = 170;

export type SwipeDir = -1 | 1;

export type SwipeControllerHooks = {
  setTrack: (px: number, ms?: number) => void;
  getWidth: () => number;
  hasNeighbor: (dir: SwipeDir) => boolean;
  /** Trigger navigation by `dir`; return true if a navigation was initiated. */
  onCommit: (dir: SwipeDir) => boolean;
  reduceMotion: () => boolean;
  /** Optional vertical swipe-to-dismiss hooks (up or down swipe closes the viewer). */
  setVertical?: (py: number, ms?: number) => void;
  getHeight?: () => number;
  canDismiss?: () => boolean;
  onDismiss?: () => void;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout?: (id: ReturnType<typeof globalThis.setTimeout>) => void;
};

type DragState = {
  x: number;
  y: number;
  axis: "x" | "y" | null;
  dx: number;
  dy: number;
  lastX: number;
  lastY: number;
  lastT: number;
  v: number;
  vy: number;
};

export type SwipeController = {
  /** Begin a single-finger touch gesture. Flushes any in-flight slide so rapid flicks chain cleanly. */
  start: (x: number, y: number, timeStamp: number) => void;
  /** Update the active drag position. */
  move: (x: number, y: number, timeStamp: number) => void;
  /** End the active drag, either committing a slide to the neighbor, dismissing vertically, or snapping back. */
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
 * State machine for the viewer's horizontal navigation swipe and vertical
 * swipe-to-dismiss gestures.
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
  let pendingDismiss = false;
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

  const finishDismiss = () => {
    if (!pendingDismiss) return;
    pendingDismiss = false;
    clearTimers();
    hooks.onDismiss?.();
  };

  const finish = () => {
    if (pendingDismiss) {
      finishDismiss();
      return;
    }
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
      if (pendingDismiss) return;
      if (pendingNav != null) finish();
      drag = { x, y, axis: null, dx: 0, dy: 0, lastX: x, lastY: y, lastT: timeStamp, v: 0, vy: 0 };
    },

    move(x, y, timeStamp) {
      const d = drag;
      if (!d || pendingDismiss) return;
      const dx = x - d.x;
      const dy = y - d.y;
      if (!d.axis) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
        d.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      }
      const dt = timeStamp - d.lastT;
      if (d.axis === "x") {
        if (dt > 0) d.v = 0.8 * ((x - d.lastX) / dt) + 0.2 * d.v;
        d.lastX = x;
        d.lastT = timeStamp;
        const dir: SwipeDir = dx < 0 ? 1 : -1;
        // rubber-band past either end of the list
        d.dx = hooks.hasNeighbor(dir) ? dx : dx * 0.25;
        hooks.setTrack(d.dx);
        return;
      }
      if (!hooks.onDismiss || hooks.canDismiss?.() === false) return;
      if (dt > 0) d.vy = 0.8 * ((y - d.lastY) / dt) + 0.2 * d.vy;
      d.lastY = y;
      d.lastT = timeStamp;
      d.dy = dy;
      hooks.setVertical?.(d.dy);
    },

    end(timeStamp) {
      const d = drag;
      drag = null;
      if (!d || pendingDismiss) return;
      if (d.axis === "y") {
        if (!hooks.onDismiss || hooks.canDismiss?.() === false) return;
        const height = hooks.getHeight?.() ?? 600;
        const vy = timeStamp - d.lastT > 80 ? 0 : d.vy;
        const flung = Math.abs(vy) > 0.45 && Math.sign(vy) === Math.sign(d.dy) && Math.abs(d.dy) > 24;
        const threshold = Math.max(84, height * 0.16);
        if (Math.abs(d.dy) > threshold || flung) {
          clearTimers();
          if (hooks.reduceMotion() || !hooks.setVertical) {
            hooks.onDismiss();
            return;
          }
          pendingDismiss = true;
          const dir = d.dy >= 0 ? 1 : -1;
          hooks.setVertical(dir * Math.max(height, 400), DISMISS_MS);
          fallbackTimer = schedule(finishDismiss, DISMISS_MS + 80);
          return;
        }
        hooks.setVertical?.(0, SNAP_MS);
        return;
      }
      if (d.axis !== "x") return;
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
      const wasY = drag.axis === "y";
      drag = null;
      if (wasX) hooks.setTrack(0, SNAP_MS);
      else if (wasY) hooks.setVertical?.(0, SNAP_MS);
    },

    onTransitionEnd(propertyName) {
      if (propertyName && propertyName !== "transform") return;
      finish();
    },

    onNavigated() {
      const wasSettling = settling;
      clearTimers();
      pendingNav = null;
      pendingDismiss = false;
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
      pendingDismiss = false;
      settling = false;
    },
  };
}
