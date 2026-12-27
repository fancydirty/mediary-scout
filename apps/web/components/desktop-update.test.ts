import { describe, expect, it } from "vitest";
import { resolveDesktopUpdateView } from "./desktop-update";

const tag = "v2026.12.25";
const exeUrl = `https://github.com/fancydirty/mediary-scout/releases/download/${tag}/Mediary.Scout.Setup.2026.1225.0.exe`;
const dmgUrl = `https://github.com/fancydirty/mediary-scout/releases/download/${tag}/Mediary.Scout-2026.1225.0-arm64.dmg`;

describe("resolveDesktopUpdateView guards", () => {
  it("never shows ready for unsigned Windows or failed signature states even if input state claims ready", () => {
    const forgedWin = resolveDesktopUpdateView({
      state: { status: "ready", tag, canRestartToUpdate: true, download: { file: "exe", url: exeUrl } },
      status: "available",
      tag,
      download: { url: exeUrl, file: "exe" },
      restartSupported: false,
    });
    expect(forgedWin.ready).toBe(false);

    const winManual = resolveDesktopUpdateView({
      state: { status: "manual", reason: "unsigned", tag, canRestartToUpdate: false, download: { file: "exe", url: exeUrl } },
      status: "available",
      tag,
      download: { url: exeUrl, file: "exe" },
      restartSupported: false,
    });
    expect(winManual.ready).toBe(false);
    expect(winManual.asset).toEqual({ file: "exe", url: exeUrl });

    const badSig = resolveDesktopUpdateView({
      state: { status: "manual", reason: "verification", tag, canRestartToUpdate: false },
      status: "available",
      tag,
      download: { url: dmgUrl, file: "dmg" },
      restartSupported: true,
    });
    expect(badSig.ready).toBe(false);
    expect(badSig.asset).toBeNull();
    expect(badSig.showFallbackLink).toBe(false);
    expect(badSig.message).toContain("拦截自动更新");
  });
});
