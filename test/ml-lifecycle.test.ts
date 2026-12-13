import fs from "node:fs";
import type { ChildProcess } from "node:child_process";
import { expect, it, vi } from "vitest";
import * as config from "refr/server/services/config";

const state = vi.hoisted(() => ({
  children: [] as ChildProcess[],
  spawns: [] as { cmd: string; args: string[] }[],
  alive: false,
  fail: false,
  pipExitCode: 0,
  healthGate: null as Promise<void> | null,
}));
vi.mock("node:child_process", async (original) => {
  const { EventEmitter } = await import("node:events");
  return { ...await original<typeof import("node:child_process")>(), spawn: (cmd: string, args: string[] = []) => {
    state.spawns.push({ cmd, args });
    const isPip = args[0] === "-m" && args[1] === "pip";
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null as number | null,
      kill: vi.fn(() => {
        if (!isPip) state.alive = false;
        child.exitCode = 0;
        child.emit("exit", 0);
        child.emit("close", 0);
        return true;
      }),
    });
    if (!isPip) state.children.push(child as unknown as ChildProcess);
    queueMicrotask(() => {
      if (isPip) {
        child.exitCode = state.pipExitCode;
        child.emit("exit", state.pipExitCode);
        child.emit("close", state.pipExitCode);
      } else if (state.fail) {
        child.emit("error", new Error("spawn failed"));
      } else {
        state.alive = true;
        child.emit("spawn");
      }
    });
    return child;
  } };
});
vi.mock("refr/server/services/thumbs", () => ({ thumbStatus: () => ({ running: true }), hasThumb: () => false, thumbPath: () => "unused" }));

it("shares sidecar ownership, startup, errors and cleanup across module graphs", async () => {
  const previous = config.get().ml;
  const exists = fs.existsSync;
  const disk = vi.spyOn(fs, "existsSync").mockImplementation((file) => {
    const s = String(file);
    if (s.endsWith("ml/.venv/bin/python")) return true;
    if (s.endsWith("ml/requirements.txt")) return false;
    return exists(file);
  });
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/health")) {
      await state.healthGate;
      if (!state.alive) throw new Error("offline");
      const ml = config.get().ml;
      return Response.json({ status: "ready", model: `${ml.model}__${ml.pretrained}` });
    }
    return Response.json({ vectors: [] });
  });
  const first = await import("refr/server/services/ml");
  const listeners = process.listenerCount("exit");
  vi.resetModules();
  const other = await import("refr/server/services/ml");
  try {
    expect(process.listenerCount("exit")).toBe(listeners);
    await Promise.all([first.setEnabled(true), other.setEnabled(true)]);
    await expect.poll(async () => (await other.status()).state).toBe("ready");
    expect(state.children).toHaveLength(1);
    expect((await other.status()).log).toContain("sidecar ready");
    await other.setEnabled(false);
    expect(state.children[0]!.kill).toHaveBeenCalledOnce();
    expect((await first.status()).state).toBe("disabled");

    let release!: () => void;
    state.healthGate = new Promise<void>((resolve) => { release = resolve; });
    const enabling = first.setEnabled(true);
    await other.setEnabled(false);
    release();
    await enabling;
    state.healthGate = null;
    expect(state.children).toHaveLength(1); // cancelled bootstrap must not spawn later

    state.healthGate = new Promise<void>((resolve) => { release = resolve; });
    const cancelled = first.setEnabled(true);
    await other.setEnabled(false);
    const restarted = other.setEnabled(true);
    release();
    await Promise.all([cancelled, restarted]);
    state.healthGate = null;
    await expect.poll(async () => (await first.status()).state).toBe("ready");
    expect(state.children).toHaveLength(2);
    await other.setEnabled(false);

    state.fail = true;
    await first.setEnabled(true);
    await expect.poll(async () => (await other.status()).state).toBe("error");
    expect((await other.status()).error).toBe("spawn failed");
  } finally {
    await other.setEnabled(false);
    config.patch({ ml: previous });
    disk.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("syncs requirements via python -m pip and still boots sidecar if sync fails on an existing venv", async () => {
  const previous = config.get().ml;
  state.fail = false;
  state.alive = false;
  state.pipExitCode = 1;
  state.spawns.length = 0;
  const exists = fs.existsSync;
  const disk = vi.spyOn(fs, "existsSync").mockImplementation((file) => {
    const s = String(file);
    if (s.endsWith("ml/.venv/bin/python")) return true;
    if (s.endsWith("ml/.venv/.requirements.sha256")) return false;
    return exists(file);
  });
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/health")) {
      if (!state.alive) throw new Error("offline");
      const ml = config.get().ml;
      return Response.json({ status: "ready", model: `${ml.model}__${ml.pretrained}` });
    }
    return Response.json({ vectors: [] });
  });
  const mlMod = await import("refr/server/services/ml");
  try {
    await mlMod.setEnabled(true);
    await expect.poll(async () => (await mlMod.status()).state).toBe("ready");
    const pipCall = state.spawns.find((s) => s.args[0] === "-m" && s.args[1] === "pip");
    expect(pipCall).toBeDefined();
    expect(pipCall?.cmd.endsWith("ml/.venv/bin/python")).toBe(true);
    expect(pipCall?.args.slice(0, 4)).toEqual(["-m", "pip", "install", "-r"]);
  } finally {
    await mlMod.setEnabled(false);
    state.pipExitCode = 0;
    config.patch({ ml: previous });
    disk.mockRestore();
    vi.unstubAllGlobals();
  }
});
