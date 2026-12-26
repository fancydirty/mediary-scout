import { EventEmitter } from "node:events";
import fc from "fast-check";
import { describe, it, expect, vi } from "vitest";
import { resolveServerExecutable } from "../src/server-launch.js";
import { onWindowClose, trayMenuState, type TrayItem } from "../src/lifecycle.js";

describe("onWindowClose", () => {
  it("hides the window when background operation is enabled", () => {
    expect(onWindowClose({ isQuitting: false, keepRunning: true })).toBe("hide");
  });
  it("requests a graceful app quit when background operation is disabled", () => {
    expect(onWindowClose({ isQuitting: false, keepRunning: false })).toBe("quit");
  });
  it.each([true, false])("allows an app quit to close the window with keepRunning=%s", (keepRunning) => {
    expect(onWindowClose({ isQuitting: true, keepRunning })).toBe("close");
  });
});

describe("trayMenuState", () => {
  const ids = (items: TrayItem[]) => items.map((i) => i.id);

  it("exposes open / status / openAtLogin / quit items", () => {
    const state = trayMenuState({ openAtLogin: true, serverReady: true });
    expect(ids(state.items)).toEqual(["open", "status", "openAtLogin", "quit"]);
  });
  it("reflects the login-item checkbox", () => {
    expect(trayMenuState({ openAtLogin: true, serverReady: true }).items.find((i) => i.id === "openAtLogin")?.checked).toBe(true);
    expect(trayMenuState({ openAtLogin: false, serverReady: true }).items.find((i) => i.id === "openAtLogin")?.checked).toBe(false);
  });
  it("shows a running/stopped status label that is disabled (informational)", () => {
    const running = trayMenuState({ openAtLogin: false, serverReady: true }).items.find((i) => i.id === "status");
    const stopped = trayMenuState({ openAtLogin: false, serverReady: false }).items.find((i) => i.id === "status");
    expect(running?.enabled).toBe(false);
    expect(stopped?.enabled).toBe(false);
    expect(running?.label).not.toBe(stopped?.label); // different text for the two states
  });
  it("openAtLogin is a checkbox, others are normal", () => {
    const state = trayMenuState({ openAtLogin: false, serverReady: true });
    expect(state.items.find((i) => i.id === "openAtLogin")?.type).toBe("checkbox");
    expect(state.items.find((i) => i.id === "open")?.type).toBe("normal");
  });
  it("offers a newer release right under 「打开 巡影」, and nothing when there is none", () => {
    const withUpdate = trayMenuState({ openAtLogin: false, serverReady: true, update: { tag: "v2026.10.02" } });
    expect(ids(withUpdate.items)).toEqual(["open", "update", "status", "openAtLogin", "quit"]);
    const item = withUpdate.items.find((i) => i.id === "update");
    expect(item).toMatchObject({ label: "下载新版本 v2026.10.02", type: "normal", enabled: true });
    const ready = trayMenuState({ openAtLogin: false, serverReady: true, update: { tag: "v2026.10.02", ready: true } });
    expect(ready.items.find(i => i.id === "update")?.label).toBe("重启并完成更新 v2026.10.02");
    expect(ids(trayMenuState({ openAtLogin: false, serverReady: true, update: null }).items)).toEqual([
      "open",
      "status",
      "openAtLogin",
      "quit",
    ]);
  });
});

it("R1.10 allows only the lock owner to schedule startup across double launch and restart", async () => {
  let locked = false;
  async function launch() {
    const app = Object.assign(new EventEmitter(), {
      isPackaged: false,
      requestSingleInstanceLock: vi.fn(() => {
        if (locked) return false;
        return locked = true;
      }),
      quit: vi.fn(), setAppUserModelId: vi.fn(),
      whenReady: vi.fn(() => new Promise<void>(() => {})),
    });
    vi.resetModules();
    vi.doMock("electron", () => ({ app }));
    await import("../src/main.js");
    return app;
  }
  try {
    for (let restart = 0; restart < 2; restart++) {
      const owner = await launch(), duplicate = await launch();
      expect(owner.requestSingleInstanceLock).toHaveBeenCalledOnce();
      expect(owner.whenReady).toHaveBeenCalledOnce();
      expect(duplicate.quit).toHaveBeenCalledOnce();
      expect(duplicate.whenReady).not.toHaveBeenCalled();
      for (const event of ["second-instance", "activate"]) {
        expect(owner.listenerCount(event)).toBe(1);
        expect(duplicate.listenerCount(event)).toBe(0);
        // Repeated activation while the server is starting does not run a second bootstrap.
        owner.emit(event);
        owner.emit(event);
      }
      expect(onWindowClose({ isQuitting: false, keepRunning: true })).toBe("hide");
      expect(owner.quit).not.toHaveBeenCalled();
      expect(owner.whenReady).toHaveBeenCalledOnce();
      locked = false;
    }
  } finally { vi.doUnmock("electron"); vi.resetModules(); }
});

it("R1.10 chooses the exact bundled macOS background Helper across renamed installation directories", () => {
  fc.assert(fc.property(fc.constantFrom("Mediary Scout", "巡影 测试", "Mediary Beta"), fc.nat(), (name, suffix) => {
    const root = "/隔离目录 " + suffix + "/" + name + ".app/Contents";
    const execPath = root + "/MacOS/" + name;
    const expected = root + "/Frameworks/" + name + " Helper.app/Contents/MacOS/" + name + " Helper";
    const result = resolveServerExecutable({ platform: "darwin", isPackaged: true, execPath, existsSync: file => file === expected });
    expect(result).toBe(expected);
    expect(result).not.toBe(execPath);
  }), { seed: 520110, numRuns: 20 });
});
