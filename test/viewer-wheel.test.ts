import { describe, expect, it } from "vitest";
import { createWheelNavController, type WheelNavEvent } from "refr/lib/viewer-wheel";

function ev(overrides: Partial<WheelNavEvent> & { deltaY: number; timeStamp: number }): WheelNavEvent {
  return {
    deltaX: 0,
    deltaMode: 0,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...overrides,
  };
}

describe("viewer wheel navigation controller", () => {
  it("steps to the next image on scroll down and previous on scroll up", () => {
    const ctrl = createWheelNavController();
    expect(ctrl.step(ev({ deltaY: 100, timeStamp: 100 }))).toBe(1);
    expect(ctrl.step(ev({ deltaY: -100, timeStamp: 500 }))).toBe(-1);
  });

  it("handles line-mode and page-mode mouse wheel events (e.g. Firefox)", () => {
    const ctrl = createWheelNavController();
    expect(ctrl.step(ev({ deltaY: 1, deltaMode: 1, timeStamp: 100 }))).toBe(1);
    expect(ctrl.step(ev({ deltaY: -3, deltaMode: 1, timeStamp: 180 }))).toBe(-1);
    expect(ctrl.step(ev({ deltaY: 1, deltaMode: 2, timeStamp: 260 }))).toBe(1);
  });

  it("advances once per notch on rapid discrete mouse wheel clicks", () => {
    const ctrl = createWheelNavController();
    expect(ctrl.step(ev({ deltaY: 100, timeStamp: 0 }))).toBe(1);
    expect(ctrl.step(ev({ deltaY: 100, timeStamp: 70 }))).toBe(1);
    expect(ctrl.step(ev({ deltaY: 100, timeStamp: 140 }))).toBe(1);
    expect(ctrl.step(ev({ deltaY: -100, timeStamp: 210 }))).toBe(-1);
  });

  it("suppresses trackpad momentum/inertia tail so one flick moves exactly one image", () => {
    const ctrl = createWheelNavController();
    const deltas = [12, 24, 30, 26, 22, 18, 15, 12, 10, 8, 6, 5, 4, 3, 2, 1, 1];
    const fired: Array<number | null> = [];
    deltas.forEach((deltaY, i) => {
      fired.push(ctrl.step(ev({ deltaY, timeStamp: i * 16 })));
    });
    expect(fired.filter((d) => d !== null)).toEqual([1]);
  });

  it("suppresses inertia even when a fast trackpad fling starts with a large first delta", () => {
    const ctrl = createWheelNavController();
    const deltas = [90, 80, 65, 45, 30, 20, 14, 10, 7, 5, 3, 2, 1];
    const fired = deltas
      .map((deltaY, i) => ctrl.step(ev({ deltaY, timeStamp: i * 16 })))
      .filter((d) => d !== null);
    expect(fired).toEqual([1]);
  });

  it("allows immediate direction reversal during trackpad cooldown", () => {
    const ctrl = createWheelNavController();
    expect(ctrl.step(ev({ deltaY: 20, timeStamp: 0 }))).toBeNull();
    expect(ctrl.step(ev({ deltaY: 20, timeStamp: 16 }))).toBe(1);
    // Immediately reverse direction 50ms later
    expect(ctrl.step(ev({ deltaY: -20, timeStamp: 66 }))).toBeNull();
    expect(ctrl.step(ev({ deltaY: -20, timeStamp: 82 }))).toBe(-1);
  });

  it("fires a second step when the user starts a fresh flick after the lock window", () => {
    const ctrl = createWheelNavController();
    // First flick
    expect(ctrl.step(ev({ deltaY: 16, timeStamp: 0 }))).toBeNull();
    expect(ctrl.step(ev({ deltaY: 24, timeStamp: 16 }))).toBe(1);
    // Tail decays down to 4px
    let t = 32;
    for (const d of [18, 12, 8, 5, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4]) {
      expect(ctrl.step(ev({ deltaY: d, timeStamp: t }))).toBeNull();
      t += 16;
    }
    // Fresh downward push (>260ms after fire, sharp acceleration)
    expect(ctrl.step(ev({ deltaY: 18, timeStamp: t }))).toBeNull();
    expect(ctrl.step(ev({ deltaY: 24, timeStamp: t + 16 }))).toBe(1);
  });

  it("ignores Ctrl, Meta, and Alt modified wheel events so zoom and browser shortcuts stay separate", () => {
    const ctrl = createWheelNavController();
    expect(ctrl.step(ev({ deltaY: 100, ctrlKey: true, timeStamp: 0 }))).toBeNull();
    expect(ctrl.step(ev({ deltaY: 100, metaKey: true, timeStamp: 100 }))).toBeNull();
    expect(ctrl.step(ev({ deltaY: 100, altKey: true, timeStamp: 200 }))).toBeNull();
  });

  it("ignores zero-delta and predominantly horizontal wheel events", () => {
    const ctrl = createWheelNavController();
    expect(ctrl.step(ev({ deltaY: 0, timeStamp: 0 }))).toBeNull();
    expect(ctrl.step(ev({ deltaX: 80, deltaY: 20, timeStamp: 50 }))).toBeNull();
    expect(ctrl.step(ev({ deltaX: -60, deltaY: -50, timeStamp: 100 }))).toBeNull();
  });
});
