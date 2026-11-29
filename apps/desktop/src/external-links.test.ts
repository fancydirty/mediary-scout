import { describe, expect, it } from "vitest";
import { linkTarget } from "./external-links.js";

describe("linkTarget external player scheme whitelist & security", () => {
  const origin = "http://127.0.0.1:43210";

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
