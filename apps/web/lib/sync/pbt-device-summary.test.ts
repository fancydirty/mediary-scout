import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { staleSyncSuccess } from "../../components/settings/sync-dialogs";
import { deviceSummary, deviceWarning, newerSummary, type DeviceSource } from "./device-summary";

const now = 1_820_000_000_000;
const week = 7 * 86_400_000;
const seed = 520505;
const roles = ["standalone", "host", "viewer", "standby"] as const;
function sample(overrides: Partial<DeviceSource> = {}): DeviceSource {
  return { enabled: true, surface: "desktop", phase: "mounted", role: "host", scope: "A", revision: 1,
    access: { view: "cinema", role: "host", epoch: 2, until: now + 1000 },
    mayBill: true, mayRequestOwnDeletion: true, online: true, observedAt: now, passEnd: now + week,
    localLabel: "书房电脑", lastSuccessAt: now, serverNow: now, devices: [
      { slot: "slot-b", role: "viewer", kind: "mobile", self: false, lastSeenAt: now },
      { slot: "slot-a", role: "host", kind: "desktop", self: true, lastSeenAt: now },
    ], ...overrides };
}

describe("local cinema device summary", () => {
  it.each(roles)("limits the amber dot to verified %s state, including the millisecond boundaries", role => {
    const boundary = [-1, 0, 1, week - 1, week, week + 1];
    fc.assert(fc.property(fc.integer({ min: -week, max: 2 * week }), fc.boolean(), fc.boolean(), fc.boolean(),
      (remaining, enabled, expired, online) => {
        const s = deviceSummary(sample({ role, enabled, online, passEnd: now + remaining, hostExpired: role === "host" && expired,
          access: expired ? role === "host" ? { view: "solo", scope: "current-host", cloud: false }
            : { view: "locked", cause: "expired" } : role === "standalone" ? { view: "solo", scope: "local", cloud: false }
              : { view: "cinema", role, epoch: 2, until: now + 1000 } }));
        const eligible = role === "host" && enabled;
        const expected = eligible && expired ? "expired" : eligible && online && remaining > 0 && remaining <= week ? "soon" : null;
        expect(deviceWarning(s)).toBe(expected);
      }), { seed, numRuns: 400, examples: boundary.flatMap(ms => [true, false].map(expired => [ms, true, expired, true] as [number, boolean, boolean, boolean])) });
  });

  it("discards stale responses and never leaks a former account, device or roster through a late request", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 10000 }), fc.string({ minLength: 1 }), fc.boolean(), (revision, other, switched) => {
      const before = deviceSummary(sample({ revision }));
      const current = deviceSummary(sample({ revision: revision + 1, scope: switched ? "B" + other : "A" }));
      expect(newerSummary(current, before, before.scope)).toBe(current);
      const incoming = deviceSummary(sample({ revision: revision + 2 }));
      expect(newerSummary(current, incoming, before.scope)).toBe(switched ? current : incoming);
    }), { seed, numRuns: 400 });
  });

  it("retires an open payment receipt when a later summary invalidates the pass or seat", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: week }), fc.integer({ min: 2, max: 10000 }),
      fc.constantFrom("expired", "evicted", "no-pass", "cutoff"), (remaining, revision, reason) => {
        const before = deviceSummary(sample({ passEnd: now + remaining }));
        const patch: Partial<DeviceSource> = reason === "expired" ? { hostExpired: true, access: { view: "solo", scope: "current-host", cloud: false } }
          : reason === "evicted" ? { access: { view: "locked", cause: "removed" } }
          : { passEnd: reason === "no-pass" ? null : now };
        const next = newerSummary(before, deviceSummary(sample({ revision, ...patch })), before.scope);
        expect(staleSyncSuccess("done", before)).toBe(false);
        expect(staleSyncSuccess("done", next)).toBe(true);
        expect(staleSyncSuccess("waiting", next)).toBe(false);
      }), { seed, numRuns: 100 });
  });

  it("counts occupied seats independent of presence and only exposes the minimum local projection", () => {
    fc.assert(fc.property(fc.integer({ min: 180001, max: 86400000 * 3 }), age => {
      const stale = deviceSummary(sample({ observedAt: now - age }));
      expect(stale.used).toBe(2);
      expect(stale.roster[0]?.self).toBe(true);
      expect(stale.roster.every(r => r.presence === "unknown")).toBe(true);
      expect(deviceWarning(stale)).toBeNull();
      expect(stale.canIssue).toBe(false);
      expect(JSON.stringify(stale)).not.toMatch(/slot-|email|sessionToken|masterKey|receipt|order|credential|ticket|providerUid/);
    }), { seed, numRuns: 400 });
    for (const cause of ["wiping", "deleted", "removed"] as const) {
      const locked = deviceSummary(sample({ access: { view: "locked", cause } }));
      expect(locked.roster).toEqual([]);
      expect(locked.canIssue).toBe(false);
      expect(deviceWarning(locked)).toBeNull();
    }
    expect(deviceSummary(sample({ devices: Array.from({ length: 5 }, (_, i) => ({
      slot: String(i), role: i === 0 ? "host" : "viewer", kind: "desktop", self: i === 0, lastSeenAt: now,
    })) })).canIssue).toBe(false);
  });
});
