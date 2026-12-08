import fc from "fast-check";
import { expect, it } from "vitest";
import { sanitizeSyncLabelForPrompt } from "./sync-telemetry";

it("removes literal delimiters and line breaks from synced labels and titles", () => {
  const separators = ['"', "“", "”", "「", "」", "『", "』", "【", "】", "《", "》", "\r", "\n", "\u2028", "\u2029"];
  fc.assert(fc.property(fc.array(fc.constantFrom(...separators)), input => {
    expect(sanitizeSyncLabelForPrompt(input.join(""), "同步组设备")).toBe("同步组设备");
    expect(sanitizeSyncLabelForPrompt(`主机${input.join("")}`, "同步组设备")).toBe("主机");
  }));
  expect(sanitizeSyncLabelForPrompt('客厅“电脑”\n和「电影」', "同步组设备")).toBe("客厅电脑 和电影");
});
