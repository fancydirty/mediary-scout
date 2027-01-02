import { describe, expect, it, vi } from "vitest";
import { linkTarget, openAllowedExternal } from "./external-links.js";

describe("linkTarget external player scheme whitelist & security", () => {
  const origin = "http://127.0.0.1:43210";

  it("opens only the approved HTTPS PikPak OAuth origins in the system browser", async () => {
    const open = vi.fn();
    for (const host of ["user.mypikpak.com", "mypikpak.com", "pikpak.ai"]) {
      await openAllowedExternal(`https://${host}/drive/auth-center`, false, open, vi.fn());
      for (const bad of [`https://${host}.invalid`, `http://${host}`, `https://u@${host}`, `https://${host}:444`]) {
        await openAllowedExternal(bad, false, open, vi.fn());
      }
    }
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("hands off the exact checkout URL once and reports OS failures without disclosing the ticket", async () => {
    const checkout = "https://sync.mediaryscout.app/checkout?plan=year#t=" + "a".repeat(43);
    const open = vi.fn(async (_target: string) => {});
    const failed = vi.fn();
    for (const target of ["about:blank", checkout.replace(".app/", ".app.invalid/"), checkout.replace("https:", "http:")]) {
      expect(linkTarget(target, origin)).toBe("other");
      await openAllowedExternal(target, false, open, failed);
    }
    expect(linkTarget(checkout, origin)).toBe("external");
    await openAllowedExternal(checkout, false, open, failed);
    expect(open).toHaveBeenCalledExactlyOnceWith(checkout);
    expect(failed).not.toHaveBeenCalled();
    open.mockRejectedValueOnce(new Error(checkout));
    await openAllowedExternal(checkout, false, open, failed);
    expect(failed).toHaveBeenCalledExactlyOnceWith();
  });

  it("classifies same-origin URLs as app and http(s) remote links as external", () => {
    expect(linkTarget("http://127.0.0.1:43210/settings?tab=services", origin)).toBe("app");
    expect(linkTarget("https://github.com/fancydirty/mediary-scout", origin)).toBe("external");
    expect(linkTarget("http://example.com/docs", origin)).toBe("external");
  });

  it("allows whitelisted external media player schemes (iina / infuse / potplayer) as external", () => {
    expect(linkTarget("iina://weblink?url=http%3A%2F%2F127.0.0.1%3A43210%2Femby%2Fstream", origin)).toBe(
      "external",
    );
    expect(linkTarget("infuse://x-callback-url/play?url=http%3A%2F%2F127.0.0.1%3A43210%2Fstream", origin)).toBe(
      "external",
    );
    expect(linkTarget("potplayer://http://127.0.0.1:43210/stream", origin)).toBe("external");
  });

  it("strictly blocks dangerous or non-whitelisted schemes (file / javascript / data / smb / malformed)", () => {
    expect(linkTarget("file:///etc/passwd", origin)).toBe("other");
    expect(linkTarget("javascript:alert(1)", origin)).toBe("other");
    expect(linkTarget("data:text/html,<script>alert(1)</script>", origin)).toBe("other");
    expect(linkTarget("smb://192.168.1.10/share", origin)).toBe("other");
    expect(linkTarget("custom-evil://payload", origin)).toBe("other");
    expect(linkTarget("not a url", origin)).toBe("other");
  });
});
