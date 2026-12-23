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

it("distinguishes temporary lock from confirmed eviction in telemetry", async () => {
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
  const temporary = await loadCueSyncTelemetrySection("acct");
  expect(temporary).not.toContain("本机已被移出同步组");
  expect(temporary).toContain("重新确认");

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
    notice: { kind: "evicted", byLabel: null, at: "2026-01-01T00:00:00.000Z", quarantined: true },
  });
  const evicted = await loadCueSyncTelemetrySection("acct");
  expect(evicted).toContain("本机已被移出同步组");
});
