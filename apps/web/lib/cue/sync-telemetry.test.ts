import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { loadCueSyncTelemetrySection, sanitizeSyncLabelForPrompt } from "./sync-telemetry";

const mocks = vi.hoisted(() => ({ status: vi.fn() }));
vi.mock("../sync", () => ({ getSyncStatusSnapshot: mocks.status }));

it("removes literal delimiters and line breaks from synced labels and titles", () => {
  const separators = ['"', "“", "”", "「", "」", "『", "』", "【", "】", "《", "》", "\r", "\n", "\u2028", "\u2029"];
  fc.assert(fc.property(fc.array(fc.constantFrom(...separators)), input => {
    expect(sanitizeSyncLabelForPrompt(input.join(""), "同步组设备")).toBe("同步组设备");
    expect(sanitizeSyncLabelForPrompt(`主机${input.join("")}`, "同步组设备")).toBe("主机");
  }));
  expect(sanitizeSyncLabelForPrompt('客厅“电脑”\n和「电影」', "同步组设备")).toBe("客厅电脑 和电影");
});

it("reports quarantined telemetry when cinemaRole is quarantined without legacy notice", async () => {
  mocks.status.mockResolvedValueOnce({
    enabled: false,
    cinemaRole: "quarantined",
    deviceId: "dev1",
    deviceLabel: "观影机",
    role: "follower",
    vaultId: null,
    cursor: 0,
    lastSyncAt: null,
    lastSyncResult: null,
    patrolLease: { holderDeviceId: null, holderIsSelf: false, expiresAtMs: null, active: false },
    drives: [],
  });
  const section = await loadCueSyncTelemetrySection("acct");
  expect(section).toContain("本机已被移出同步组");
});
