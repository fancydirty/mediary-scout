import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { maskProviderUid } from "./mask-provider-uid";

describe("网盘账号只显示脱敏标识", () => {
  it("hides short numeric ids, long ids and the Tianyi login suffix", () => {
    for (const id of ["103164004", "1843112717", "aj6Qo5l86EF4O2AM", "17358529532@189.cn"]) {
      const local = id.split("@")[0]!;
      expect(maskProviderUid(id)).toBe(local.slice(0, 2) + "•••" + local.slice(-2));
    }
    expect(maskProviderUid("")).toBe("");
  });

  it("never copies a short account or a mailbox into text, a title or an accessible name", () => {
    fc.assert(fc.property(fc.stringMatching(/^[a-zA-Z0-9_-]{1,60}$/), id => {
      const masked = maskProviderUid(id + "@example.test");
      expect(masked).not.toContain(id);
      expect(masked).not.toContain("@");
      expect(masked).toHaveLength(id.length < 5 ? 3 : 7);
    }), { examples: [["1"], ["1234"], ["00420165"]] });
  });
});
