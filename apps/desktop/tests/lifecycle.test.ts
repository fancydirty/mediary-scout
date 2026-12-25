import { describe, it, expect } from "vitest";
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
