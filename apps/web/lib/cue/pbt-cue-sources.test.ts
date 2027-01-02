import fc from "fast-check";
import { expect, it } from "vitest";
import type { ConnectorChannel } from "@media-track/workflow";
import { sourceSetupForDrive, sourceSetupForDrives } from "./source-setup";

const channels = [
  ["pan115", "115", true], ["pan123", "123", true], ["guangya", "guangya", true],
  ["quark", "quark", false], ["uc", "uc", false], ["tianyi", "tianyi", false],
] as const;
const source = (media: ConnectorChannel[], enabled = true) => ({
  enabled, manifest: { protocol: "mediary-connector" as const, protocolVersion: 1 as const, version: "1.0.0",
    name: "Local", capabilities: { media, subtitles: "text-v1" as const } },
});

it("only reports a usable path when the actual drive can use it, regardless of source order", () => {
  fc.assert(fc.property(fc.shuffledSubarray([...channels]), fc.boolean(), (selected, magnetic) => {
    const items = [source([]), ...selected.map(([, channel]) => source([channel]))];
    expect(sourceSetupForDrive("pikpak", items, magnetic)).toBe(magnetic ? "ready" : "configure");
    expect(sourceSetupForDrive("pikpak", [...items, source(["magnet"])], false)).toBe("ready");
    for (const [provider, channel, supportsMagnet] of channels) {
      const ready = selected.some(([, c]) => c === channel) || (supportsMagnet && magnetic);
      expect(sourceSetupForDrive(provider, items, magnetic)).toBe(ready ? "ready" : "configure");
      expect(sourceSetupForDrive(provider, [...items].reverse().concat(source(magnetic ? ["magnet"] : [])), false))
        .toBe(ready ? "ready" : "configure");
    }
  }), { numRuns: 45 });
});

it("respects disabled or broken routes and exposes uncovered drives in a partially configured library", () => {
  const q = source(["quark"]);
  const stale = { ...q, lastHealth: { observedAt: "2026-12-17", status: "fault" as const } };
  // Positive but incomplete searches should retain their warning, not trigger a new installation.
  const usablePartial = { ...q, lastHealth: { observedAt: "2026-12-17", status: "degraded" as const,
    outcome: "partial" as const, matched: ["quark" as const] } };
  expect(sourceSetupForDrive("quark", [usablePartial], false)).toBe("ready");
  expect(sourceSetupForDrive("quark", [{ ...usablePartial, lastProbe: stale.lastHealth }], false)).toBe("repair");
  expect(sourceSetupForDrives([], [q], true)).toBe("connect_drive");
  expect(sourceSetupForDrive("quark", [source(["magnet"], false)], false)).toBe("disabled");
  expect(sourceSetupForDrives(["pan115", "quark"], [], true)).toBe("configure");
  expect(sourceSetupForDrives(["pan115", "quark"], [source(["quark"], false)], true)).toBe("disabled");
  expect(sourceSetupForDrives(["pan115", "quark"], [stale], true)).toBe("repair");
  expect(sourceSetupForDrives(["pan115", "quark"], [stale, q], true)).toBe("ready");
  expect(sourceSetupForDrive("quark", [{ ...q, lastProbe: stale.lastHealth }], false)).toBe("repair");
  expect(sourceSetupForDrive("quark", [{ ...q, lastHealth: { observedAt: "2026-12-17", status: "ok", outcome: "empty" } }], false)).toBe("ready");
});
