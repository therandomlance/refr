import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSwipeController, PANE_GAP, SNAP_MS, type SwipeDir } from "refr/lib/viewer-swipe";
import { StudyImage } from "refr/app/_components/study-image";
import type { StudyTools } from "refr/app/_components/study-tools";
import { ZOOM_RESET } from "refr/lib/zoom";
import { thumbUrl } from "refr/lib/thumbs";

const TOOLS: StudyTools = { flip: false, gray: false, blur: false, value: 0, grid: "off" };

function makeHarness(count = 5, opts?: { width?: number; reduceMotion?: boolean; autoCommitLayout?: boolean }) {
  const width = opts?.width ?? 400;
  let index = 0;
  let trackPx = 0;
  let trackMs = 0;
  const trackCalls: Array<{ px: number; ms: number }> = [];
  const commits: Array<{ from: number; dir: SwipeDir; to: number }> = [];

  const ctrl = createSwipeController({
    setTrack: (px, ms = 0) => {
      trackPx = px;
      trackMs = ms;
      trackCalls.push({ px, ms });
    },
    getWidth: () => width,
    hasNeighbor: (dir) => index + dir >= 0 && index + dir < count,
    onCommit: (dir) => {
      const next = index + dir;
      if (next < 0 || next >= count) return false;
      commits.push({ from: index, dir, to: next });
      index = next;
      if (opts?.autoCommitLayout !== false) ctrl.onNavigated();
      return true;
    },
    reduceMotion: () => opts?.reduceMotion ?? false,
  });

  const flickLeft = (t0: number) => {
    ctrl.start(300, 200, t0);
    ctrl.move(260, 200, t0 + 10);
    ctrl.move(200, 200, t0 + 25);
    ctrl.end(t0 + 25);
  };

  return {
    ctrl,
    flickLeft,
    get index() { return index; },
    get trackPx() { return trackPx; },
    get trackMs() { return trackMs; },
    trackCalls,
    commits,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("viewer swipe controller", () => {
  it("cancels fallback and safety timers so rapid back-to-back swipes within 80ms and 300ms never glitch", () => {
    vi.useFakeTimers();
    const h = makeHarness(6);

    // Swipe 1: 0 -> 1, settles via transitionend at 120ms
    h.flickLeft(0);
    expect(h.trackPx).toBe(-(400 + PANE_GAP));
    expect(h.trackMs).toBeGreaterThanOrEqual(120);
    vi.advanceTimersByTime(120);
    h.ctrl.onTransitionEnd("transform");
    expect(h.index).toBe(1);
    expect(h.trackPx).toBe(0);

    // Swipe 2 starts 20ms later (inside Swipe 1's old 80ms fallback window AND 300ms safety window)
    h.flickLeft(140);
    expect(h.trackPx).toBe(-(400 + PANE_GAP));

    // Advance past when Swipe 1's stale ms+80 fallback (~200ms) and 300ms safety (~420ms) would have fired
    vi.advanceTimersByTime(70);
    expect(h.index).toBe(1); // still mid-slide, NOT prematurely committed by Swipe 1's fallback timer
    expect(h.trackPx).toBe(-(400 + PANE_GAP)); // NOT snapped back to 0 by Swipe 1's safety timer

    // Swipe 2 finishes cleanly on its own transitionend
    vi.advanceTimersByTime(50);
    h.ctrl.onTransitionEnd("transform");
    expect(h.index).toBe(2);
    expect(h.trackPx).toBe(0);

    // Swipe 3 starts 100ms later (inside Swipe 1 & 2's 300ms safety windows)
    vi.advanceTimersByTime(100);
    h.flickLeft(400);
    vi.advanceTimersByTime(80);
    expect(h.index).toBe(2);
    expect(h.trackPx).toBe(-(400 + PANE_GAP));
    h.ctrl.onTransitionEnd("transform");
    expect(h.index).toBe(3);
    expect(h.trackPx).toBe(0);

    // Let all time pass — nothing stray fires
    vi.advanceTimersByTime(1000);
    expect(h.index).toBe(3);
    expect(h.trackPx).toBe(0);
    expect(h.commits.map((c) => c.to)).toEqual([1, 2, 3]);
  });

  it("commits an in-flight swipe immediately when a new touch starts mid-slide", () => {
    vi.useFakeTimers();
    const h = makeHarness(5);

    // Flick 1 starts sliding 0 -> 1
    h.flickLeft(0);
    expect(h.index).toBe(0);
    expect(h.trackPx).toBe(-(400 + PANE_GAP));

    // 50ms later, before transitionend, user immediately flicks again (1 -> 2)
    vi.advanceTimersByTime(50);
    h.ctrl.start(300, 200, 50);
    expect(h.index).toBe(1);
    expect(h.trackPx).toBe(0);

    h.ctrl.move(260, 200, 60);
    expect(h.trackPx).toBe(-40);
    h.ctrl.move(200, 200, 75);
    h.ctrl.end(75);
    expect(h.trackPx).toBe(-(400 + PANE_GAP));

    // Finishes via transitionend
    h.ctrl.onTransitionEnd("transform");
    expect(h.index).toBe(2);
    expect(h.trackPx).toBe(0);
    expect(h.commits.map((c) => c.to)).toEqual([1, 2]);
  });

  it("snaps the track back when cancelled mid-horizontal-drag (e.g. second finger pinch)", () => {
    const h = makeHarness(5);
    h.ctrl.start(200, 200, 0);
    h.ctrl.move(140, 200, 16);
    expect(h.trackPx).toBe(-60);

    h.ctrl.cancel();
    expect(h.trackPx).toBe(0);
    expect(h.trackMs).toBe(SNAP_MS);
    expect(h.index).toBe(0);
  });

  it("decays velocity when finger pauses before release and ignores non-transform transitionend", () => {
    vi.useFakeTimers();
    const h = makeHarness(5);

    // Fast move of 40px (< 22% of 400px), then pause 120ms before lifting -> should snap back, not fling
    h.ctrl.start(200, 200, 0);
    h.ctrl.move(160, 200, 16);
    h.ctrl.end(136);
    expect(h.index).toBe(0);
    expect(h.trackPx).toBe(0);
    expect(h.trackMs).toBe(SNAP_MS);

    // Real flick ignores unrelated transitionend properties
    h.flickLeft(200);
    h.ctrl.onTransitionEnd("opacity");
    expect(h.index).toBe(0);
    h.ctrl.onTransitionEnd("transform");
    expect(h.index).toBe(1);
  });

  it("commits immediately if dragged past a full pane width or under reduced motion", () => {
    const h = makeHarness(5);
    h.ctrl.start(450, 200, 0);
    h.ctrl.move(20, 200, 20); // dx = -430 > width + PANE_GAP (416)
    h.ctrl.end(20);
    expect(h.index).toBe(1);
    expect(h.trackPx).toBe(0);

    const rm = makeHarness(5, { reduceMotion: true });
    rm.flickLeft(0);
    expect(rm.index).toBe(1);
    expect(rm.trackPx).toBe(0);
  });

  it("resets track via safety net if controlled navigation does not commit a new item", () => {
    vi.useFakeTimers();
    const h = makeHarness(5, { autoCommitLayout: false });
    h.flickLeft(0);
    h.ctrl.onTransitionEnd("transform");
    expect(h.index).toBe(1);
    expect(h.trackPx).toBe(-(400 + PANE_GAP));

    vi.advanceTimersByTime(300);
    expect(h.trackPx).toBe(0);
  });

  it("supports vertical swipe up or down to dismiss and snaps back on short drags", () => {
    vi.useFakeTimers();
    let vertPx = 0;
    let vertMs = 0;
    const onDismiss = vi.fn();
    const ctrl = createSwipeController({
      setTrack: () => undefined,
      setVertical: (py, ms = 0) => { vertPx = py; vertMs = ms; },
      getWidth: () => 400,
      getHeight: () => 700,
      hasNeighbor: () => false,
      onCommit: () => false,
      canDismiss: () => true,
      onDismiss,
      reduceMotion: () => false,
    });

    // Small drag down snaps back without dismissing
    ctrl.start(200, 300, 0);
    ctrl.move(200, 340, 50);
    expect(vertPx).toBe(40);
    ctrl.end(200);
    expect(vertPx).toBe(0);
    expect(vertMs).toBe(SNAP_MS);
    expect(onDismiss).not.toHaveBeenCalled();

    // Drag up past threshold animates out and dismisses
    ctrl.start(200, 400, 300);
    ctrl.move(200, 260, 320);
    expect(vertPx).toBe(-140);
    ctrl.end(320);
    expect(vertPx).toBe(-700);
    ctrl.onTransitionEnd("transform");
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Quick downward fling also dismisses
    ctrl.start(200, 200, 500);
    ctrl.move(200, 240, 515);
    ctrl.move(200, 290, 530);
    ctrl.end(530);
    expect(vertPx).toBe(700);
    ctrl.onTransitionEnd("transform");
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });
});

describe("StudyImage SSR / pane rendering", () => {
  it("renders thumbnail placeholder underneath a loading full-res image and supports non-interactive neighbours", () => {
    const curHtml = renderToStaticMarkup(
      <StudyImage
        id="abcdef01"
        tools={TOOLS}
        zoom={ZOOM_RESET}
        initialSize={{ w: 1200, h: 800 }}
        interactive
      />,
    );
    expect(curHtml).toContain('data-backdrop=""');
    expect(curHtml).toContain('class="vstudy-thumb"');
    expect(curHtml).toContain(`src="${thumbUrl("abcdef01")}"`);
    expect(curHtml).toContain('class="vstudy-full loading"');
    expect(curHtml).toContain('src="/api/file/abcdef01"');
    expect(curHtml.toLowerCase()).toContain('fetchpriority="high"');

    const neighborHtml = renderToStaticMarkup(
      <StudyImage
        id="abcdef02"
        tools={TOOLS}
        zoom={ZOOM_RESET}
        initialSize={{ w: 1200, h: 800 }}
        interactive={false}
      />,
    );
    expect(neighborHtml).not.toContain("data-backdrop");
    expect(neighborHtml).toContain('class="vstudy-thumb"');
    expect(neighborHtml).toContain('class="vstudy-full loading"');
    expect(neighborHtml.toLowerCase()).toContain('fetchpriority="low"');
  });
});
