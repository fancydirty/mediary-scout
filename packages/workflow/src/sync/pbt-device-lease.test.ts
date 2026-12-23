import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { bytesToBase64Url } from "./key.js";
import {
  checkDeviceLease, startLeaseClock, verifyDeviceLease, type DeviceLeaseClaims, type LeaseBinding,
  type LeaseAnchor, type LeaseClock, type SignedDeviceLease, type VerifiedDeviceLease,
} from "./device-lease.js";
import { evaluateSyncAccess, type SyncAccessInput } from "./access.js";
import { cinemaExecutorsV2 } from "./cinema.js";
import { planOrder, type RosterDevice } from "./routing.js";

const hour = 3_600_000, day = 24 * hour, zero = 1_800_000_000_000;
const binding = { aud: "sync-test", account: "example", device: "screen-A", role: "viewer",
  generation: "v2", epoch: 4, session: "s1" } as const satisfies LeaseBinding;
const claims = { ...binding, v: 1, kid: "lab", iat: zero, exp: zero + day, passEnd: zero + 30 * day,
  sessionEnd: zero + day, challenge: "one" } as const satisfies DeviceLeaseClaims;
let pair: CryptoKeyPair;
let pins: Record<string, string>;
let signed: SignedDeviceLease;
let valid: VerifiedDeviceLease;
const sample = { boot: 4, clock: "continuous", includesSleep: true, elapsed: 1000, wall: zero };
const anchor = { boot: 4, clock: "continuous", start: 900, last: 980, floor: zero };
async function sign(body: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, bytes));
  return { payload: bytesToBase64Url(bytes), signature: bytesToBase64Url(signature) };
}
const verify = (lease: SignedDeviceLease, expected: LeaseBinding = binding, challenge = "one") =>
  verifyDeviceLease(lease, pins, expected, challenge);

beforeAll(async () => {
  pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]) as CryptoKeyPair;
  pins = { lab: bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))) };
  signed = await sign(claims);
  const result = await verify(signed);
  if (!result) throw new Error("Valid fixture failed verification");
  valid = result;
});

// One case per assertion in the 28-case Phase 5 WebCrypto model.
describe("28 offline contract cases", () => {
  it("accepts a pinned Ed25519 signature", () => expect(valid).toEqual(claims));
  it("rejects a stale response challenge", async () => expect(await verify(signed, binding, "two")).toBeNull());
  it.each(["aud", "account", "device", "role", "generation", "epoch", "session"] as const)(
    "binds %s", async field => {
      const other = { ...binding, [field]: field === "epoch" ? 5 : field === "role" ? "host" : "other" };
      expect(await verify(signed, other)).toBeNull();
    });
  it.each([
    { exp: zero + day + 1 }, { passEnd: zero + hour }, { sessionEnd: zero + hour },
    { exp: zero }, { exp: "later" }, { kid: "retired" },
  ])("rejects signed but invalid %j", async patch => expect(await verify(await sign({ ...claims, ...patch }))).toBeNull());
  it("rejects modified payload bytes", async () => {
    const changed = await sign({ ...claims, passEnd: zero + 31 * day });
    expect(await verify({ ...signed, payload: changed.payload })).toBeNull();
  });
  it.each([
    ["last valid millisecond", { elapsed: 899 + day }, "allow"],
    ["wall rollback at the cutoff", { elapsed: 900 + day, wall: zero - 99 * day }, "lock"],
    ["sleep through expiry", { elapsed: 900 + day * 2 }, "lock"],
    ["reboot", { boot: 5 }, "recheck"],
    ["different timebase", { clock: "other" }, "recheck"],
    ["monotonic rollback", { elapsed: 979 }, "recheck"],
    ["suspend-unaware clock", { includesSleep: false }, "recheck"],
    ["online denial", { denied: true }, "lock"],
    ["known eviction", { revoked: true }, "lock"],
  ] as const)("%s", (_, patch, expected) => {
    expect(checkDeviceLease(valid, anchor, { ...sample, ...patch }).status).toBe(expected);
  });
  it("locks at an earlier pass end", async () => {
    const lease = await verify(await sign({ ...claims, passEnd: zero + hour, exp: zero + hour }));
    expect(checkDeviceLease(lease, anchor, { ...sample, elapsed: 900 + hour }).status).toBe("lock");
  });
  it("has no offline restart without an anchor", () => expect(checkDeviceLease(valid, null, sample).status).toBe("recheck"));
  it("preserves the time high water", () =>
    expect(checkDeviceLease(valid, { ...anchor, floor: zero + day }, sample).status).toBe("lock"));
});

it("fails closed on malformed bytes, omitted fields, wrong algorithm, pin or key version", async () => {
  for (const field of Object.keys(claims)) expect(await verify(await sign({ ...claims, [field]: undefined }))).toBeNull();
  for (const patch of [{ v: 2 }, { kid: "__proto__" }, { exp: zero - 10 }, { exp: zero + 0.5 }, { iat: -1 },
    { exp: zero + day + 1, sessionEnd: zero + day + 1 }]) {
    expect(await verify(await sign({ ...claims, ...patch }))).toBeNull();
  }
  expect(await verify({ ...signed, signature: "bad" })).toBeNull();
  expect(await verify({ ...signed, payload: "**" })).toBeNull();
  expect(await verifyDeviceLease(signed, { lab: bytesToBase64Url(new Uint8Array(32)) }, binding, "one")).toBeNull();
  expect(await verifyDeviceLease(signed, {}, binding, "one")).toBeNull();
});

it("counts transport delay and conservatively invalidates an unusable or rolled-back clock", () => {
  const a = startLeaseClock({ ...sample, elapsed: 100 }, zero - 10);
  expect(checkDeviceLease(valid, a, { ...sample, elapsed: day + 100 }).status).toBe("lock");
  expect(startLeaseClock({ ...sample, includesSleep: false })).toBeNull();
  expect(startLeaseClock({ ...sample, elapsed: NaN })).toBeNull();
  for (const change of [{ elapsed: -10 }, { elapsed: Infinity }, { elapsed: 1.2 }, { trusted: false }]) {
    expect(checkDeviceLease(valid, a, { ...sample, ...change }).status).toBe("recheck");
  }
  expect(checkDeviceLease(null, null, { ...sample, revoked: true }).status).toBe("lock");
});

it("never grants more time across wall changes, sleep, clock loss, revocation and time high-water changes", () => {
  const reading = fc.record({ delta: fc.integer({ min: -3000, max: 2 * hour }), wall: fc.integer(),
    jump: fc.integer({ min: 0, max: 100 }), boot: fc.integer({ min: 4, max: 5 }),
    clock: fc.constantFrom("continuous", "other"), denied: fc.boolean(), revoked: fc.boolean(), includesSleep: fc.boolean() });
  fc.assert(fc.property(fc.integer({ min: 0, max: day + hour }), fc.array(reading, { minLength: 40, maxLength: 100 }),
    (prior, samples) => {
      let current: LeaseAnchor = { ...anchor, floor: zero + prior };
      let elapsed = current.last;
      for (const step of samples) {
        elapsed += step.delta;
        const r: LeaseClock = step.jump < 88 ? { ...sample, wall: step.wall, elapsed } : { ...step, elapsed };
        const result = checkDeviceLease(valid, current, r);
        const high = Math.max(current.floor, zero + elapsed - anchor.start);
        if (r.revoked || r.denied) expect(result.status).toBe("lock");
        else if (r.boot !== 4 || r.clock !== "continuous" || !r.includesSleep || elapsed < current.last) {
          expect(result.status).toBe("recheck");
        } else {
          expect(result.status).toBe(high >= zero + day ? "lock" : "allow");
          expect(result.anchor).toEqual({ ...current, floor: high, last: elapsed });
          current = result.anchor!;
        }
      }
    }), { seed: 5122303, numRuns: 120 });
});

describe("common access decisions", () => {
  const base = { surface: "desktop", role: "viewer", authority: "device", account: true, online: true,
    status: "active", epoch: 4, currentEpoch: 4, now: zero, until: zero + hour, lease: "allow", writeTicket: true } as const;
  const decide = (patch: Partial<SyncAccessInput>) => evaluateSyncAccess({ ...base, ...patch });
  it("keeps billing, deletion and playback independent", () => {
    expect(decide({ surface: "portal", authority: "email" })).toMatchObject({ access: { view: "account" },
      mayRequestOwnDeletion: true, mayBill: true, mayDispatch: false, mayRunCinemaJobs: false });
    expect(decide({ surface: "mobile", authority: "email", status: "expired" })).toMatchObject({
      access: { view: "locked", cause: "expired" }, mayBill: false, mayRequestOwnDeletion: true });
    expect(decide({})).toMatchObject({ access: { view: "cinema", role: "viewer" }, mayBill: false,
      mayRequestOwnDeletion: false, mayDispatch: true, mayWriteLocalDrive: false, mayRunCinemaJobs: false });
  });
  it("keeps solo local writes and only the current host working library on expiry", () => {
    expect(decide({ role: "standalone", authority: "none" })).toMatchObject({
      access: { view: "solo", scope: "local" }, mayWriteLocalDrive: true, mayRunCinemaJobs: false });
    expect(decide({ role: "host", status: "expired" })).toMatchObject({
      access: { view: "solo", scope: "current-host" }, mayDispatch: false, mayRunCinemaJobs: false });
    expect(decide({ role: "host", status: "expired", currentEpoch: 5 }).access.view).toBe("locked");
    expect(decide({ role: "host", status: "recheck", online: false })).toMatchObject({
      access: { view: "solo", scope: "current-host" }, mayWriteLocalDrive: true, mayRunCinemaJobs: false });
    expect(decide({ surface: "mobile", role: "host" }).access.view).toBe("locked");
    expect(decide({ surface: "nas", role: "viewer" }).access.view).toBe("locked");
    expect(decide({ surface: "mobile", exited: true }).access.view).toBe("account");
    expect(decide({ exited: true }).access).toEqual({ view: "solo", scope: "local", cloud: false });
    expect(decide({ role: "host", purgePending: true }).mayWriteLocalDrive).toBe(false);
  });
  it("keeps the current host partition through transport and clock loss, but not an explicit denial", () => {
    fc.assert(fc.property(fc.constantFrom("nas" as const, "desktop" as const),
      fc.integer({ min: anchor.last - anchor.start, max: 3 * day }), fc.boolean(), (surface, elapsed, online) => {
        const reading = { ...sample, elapsed: anchor.start + elapsed };
        const check = checkDeviceLease(valid, anchor, reading);
        const host = { surface, role: "host", online, lease: check.status, now: check.anchor!.floor, until: valid.exp } as const;
        const solo = { access: { view: "solo", scope: "current-host", cloud: false },
          mayWriteLocalDrive: true, mayDispatch: false, mayRunCinemaJobs: false };
        if (!online || elapsed >= day) expect(decide(host)).toMatchObject(solo);
        else expect(decide(host).access.view).toBe("cinema");
        expect(decide({ ...host, status: "recheck" })).toMatchObject(solo);
        expect(decide({ ...host, lease: "recheck" })).toMatchObject(solo);
        for (const flag of ["denied", "revoked"] as const) {
          const denied = checkDeviceLease(valid, anchor, { ...reading, [flag]: true });
          expect(decide({ ...host, lease: denied.status, now: denied.anchor?.floor ?? 0 })).toMatchObject({
            access: { view: "locked" }, mayWriteLocalDrive: false, mayDispatch: false, mayRunCinemaJobs: false });
        }
        for (const status of ["deleted", "wiping", "removed", "needs-host"] as const) {
          expect(decide({ ...host, status }).access).toEqual({ view: "locked", cause: status });
        }
      }), { seed: 520523, numRuns: 64, examples: [["nas", day, true], ["desktop", day - 1, false]] });
  });
  it("runs jobs only under a current host ticket and never upgrades standby", () => {
    expect(decide({ role: "host" }).mayRunCinemaJobs).toBe(true);
    for (const patch of [{ writeTicket: false }, { online: false }, { currentEpoch: 5 }, { status: "removed" },
      { status: "wiping" }, { status: "deleted" }, { lease: "recheck" }, { until: zero }] as const) {
      expect(decide({ role: "host", ...patch }).mayRunCinemaJobs).toBe(false);
    }
    for (const role of ["standby", "viewer"] as const) {
      expect(decide({ role, online: false })).toMatchObject({ access: { view: "cinema", role }, mayRunCinemaJobs: false,
        mayWriteLocalDrive: false, mayDispatch: false });
      expect(decide({ role, until: zero }).access).toEqual({ view: "locked", cause: "recheck" });
    }
    const roster = ["primary", "backup"].map((slot, i): RosterDevice => ({ slot, deviceId: slot, online: !!i, role: "primary",
      v: 1, label: slot, routingProtocol: 1, joinedAt: 1, lastSeenAt: 1, holdsPatrol: false, presence: i ? "online" : "offline",
      platformKind: "desktop", acquireTargets: [{ driveKey: "test", channels: ["test"] }] }));
    expect(cinemaExecutorsV2(roster, "primary").map(d => d.role)).toEqual(["primary", "follower"]);
    expect(cinemaExecutorsV2(roster, null).every(d => d.role === "follower")).toBe(true);
    const tv = { ...roster[0]!, platformKind: "tv" as const, online: true, holdsPatrol: true };
    expect(cinemaExecutorsV2([tv], tv.slot)[0]).toMatchObject({ role: "follower", holdsPatrol: false, acquireTargets: [] });
    expect(planOrder(tv.slot, "test", [tv])).toEqual({ kind: "no_capable_device", reason: "no_primary" });
  });
});

it("uses the v2 slot roster instead of trusting a stale primary or promoting a backup when the host sleeps", async () => {
  const { buildPortableRoster, planOrder } = await import("./index.js");
  const makeProfile = (deviceId: string) => ({ hlc: "001800000000000-0000-12345678", logicalKey: deviceId,
    deleted: false, deviceId, payload: { v: 1, deviceId, label: deviceId, joinedAt: 10, routingProtocol: 1,
      platformKind: "desktop", role: "primary", acquireTargets: [{ driveKey: "115:one", channels: ["share"] }] } });
  const roster = await buildPortableRoster({ cinema: { ownerSlot: "sleeping", hostEpoch: 2 },
    selfDeviceId: "backup", deviceEnvelopes: ["sleeping", "backup", "removed"].map(makeProfile),
    presence: { supported: true, serverTime: zero, devices: [
      { slot: "sleeping", lastSeenAt: zero - day, createdAt: 10, evictedAt: null },
      { slot: "backup", lastSeenAt: zero, createdAt: 10, evictedAt: null },
    ] } });
  expect(roster.usedSlots).toBe(2);
  expect(roster.items.map(item => [item.slot, item.role])).toEqual([["sleeping", "primary"], ["backup", "follower"]]);
  expect(planOrder("backup", "115:one", roster.executors)).toMatchObject({ kind: "queue" });
});
