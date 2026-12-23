import { describe, expect, it, vi } from "vitest";
import { PlaybackCutoff } from "./playback-cutoff.js";
import { mayOpenExternal } from "./external-links.js";

describe("OCR Batch B regressions (apps/desktop)", () => {
  it("invalidates on viewer <-> standby role switch in the same partition, but not on renewal", () => {
    let mono = 1000;
    const stop = vi.fn();
    const cutoff = new PlaybackCutoff(() => mono, stop, () => mono, 0);

    cutoff.update({ view: "cinema", role: "viewer", partition: "p1", version: 1, deadline: 60_000 });
    expect(stop).toHaveBeenCalledTimes(0);

    // Normal renewal keeps same role + partition
    mono = 2000;
    cutoff.update({ view: "cinema", role: "viewer", partition: "p1", version: 2, deadline: 90_000 });
    expect(stop).toHaveBeenCalledTimes(0);

    // Switching viewer -> standby in same partition must invalidate
    mono = 3000;
    cutoff.update({ view: "cinema", role: "standby", partition: "p1", version: 3, deadline: 120_000 });
    expect(stop).toHaveBeenCalledTimes(1);
    cutoff.dispose();
  });

  it("accounts for Windows whole-second os.uptime() rounding so a 500ms permit is not killed early", () => {
    let mono = 10_000;
    let boot = 10_000;
    const stop = vi.fn();
    const cutoff = new PlaybackCutoff(() => mono, stop, () => boot, 1_000);

    cutoff.update({ view: "cinema", role: "viewer", partition: "p1", version: 1, deadline: 10_500 });
    // 100ms later, whole-second boot clock jumps from 10_000 to 11_000
    mono = 10_100;
    boot = 11_000;
    expect(cutoff.allowed()).toBe(true);
    expect(stop).toHaveBeenCalledTimes(0);

    // After real deadline passes, cutoff triggers
    mono = 10_500;
    expect(cutoff.allowed()).toBe(false);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("allows legitimate settings config origins while blocking arbitrary origins and schemes", () => {
    expect(mayOpenExternal("https://cloud.189.cn/", false)).toBe(true);
    expect(mayOpenExternal("https://www.123pan.com/", false)).toBe(true);
    expect(mayOpenExternal("https://pan.quark.cn/", false)).toBe(true);
    expect(mayOpenExternal("https://drive.uc.cn/", false)).toBe(true);
    expect(mayOpenExternal("https://www.guangyapan.com/", false)).toBe(true);
    expect(mayOpenExternal("https://www.themoviedb.org/settings/api", false)).toBe(true);
    expect(mayOpenExternal("https://subdl.com/panel/api", false)).toBe(true);
    expect(mayOpenExternal("https://assrt.net", false)).toBe(true);
    expect(mayOpenExternal("https://secure.assrt.net/user/register.xml", false)).toBe(true);
    expect(mayOpenExternal("https://prowlarr.com/", false)).toBe(true);
    expect(mayOpenExternal("https://login.tailscale.com/admin/machines", false)).toBe(true);
    expect(mayOpenExternal("https://platform.deepseek.com/api_keys", false)).toBe(true);
    expect(mayOpenExternal("https://evil.example/phish", false)).toBe(false);
    expect(mayOpenExternal("javascript:alert(1)", true)).toBe(false);
  });
});
