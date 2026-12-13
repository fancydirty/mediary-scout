import fc from "fast-check";
import { expect, it } from "vitest";
import { devicePath, encodeId, fixture, item, now, vaultId } from "./test-fixture.js";
import { MINUTE } from "./store.js";

async function group() {
  const f = fixture();
  for (const id of [1, 2, 3]) expect((await f.call("PUT", devicePath(id))).status).toBe(200);
  const expectedIncarnation = (await f.store.getVault(vaultId))!.incarnation;
  const lease = item(9, { coll: "lease" });
  expect((await f.call("PUT", "/records/lease/" + lease.ek, { json: { ...lease, initializeCinema: true }, deviceSlot: encodeId(1) })).status).toBe(200);
  const move = (caller: number, to: number, elapsed = 0, rev = 1, incarnation = expectedIncarnation) =>
    f.call("POST", "/handoff", { time: now + elapsed, deviceSlot: encodeId(caller), syncOptions: { requireDeviceHeader: true },
      json: { expectedIncarnation: incarnation, previousSlot: encodeId(1), nextSlot: encodeId(to),
        record: { ...lease, expectedRev: rev, ct: "aG9zdA" } } });
  return { ...f, move };
}

it("updates the encrypted assignment and device administrator together exactly once", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 3 * MINUTE }), async (swap, elapsed) => {
    const f = await group();
    try {
      for (const res of [await f.move(2, 3), await f.move(2, 2, elapsed), await f.move(1, 2, 0, 7),
        await f.move(1, 2, 0, 1, "previous-vault"), await f.move(1, 4)]) {
        expect([403, 409]).toContain(res.status);
      }
      expect(await f.store.getVault(vaultId)).toMatchObject({ owner_slot: encodeId(1), next_seq: 1 });
      const ids = swap ? [3, 2] : [2, 3];
      const responses = await Promise.all(ids.map(id => f.move(1, id)));
      const winners = ids.filter((_, index) => responses[index]!.ok);
      expect(winners).toHaveLength(1);
      expect(await f.store.getVault(vaultId)).toMatchObject({ owner_slot: encodeId(winners[0]!), next_seq: 2 });
      expect(f.snapshot().records).toMatchObject([{ rev: 2, ct: "aG9zdA" }]);
      expect((await f.call("DELETE", "", { deviceSlot: encodeId(1), syncOptions: { requireDeviceHeader: true } })).status).toBe(403);
      expect((await f.call("DELETE", devicePath(1), { deviceSlot: encodeId(winners[0]!) })).status).toBe(200);
    } finally { f.close(); }
  }), { numRuns: 8 });
});

it("lets a live member recover an absent host, fencing stale recovery after another heartbeat", async () => {
  const f = await group();
  try {
    await f.call("GET", "/changes", { time: now + 4 * MINUTE, deviceSlot: encodeId(1) });
    await f.call("GET", "/changes", { time: now + 4 * MINUTE, deviceSlot: encodeId(2) });
    expect((await f.move(2, 2, 4 * MINUTE)).ok).toBe(false);
    await f.call("GET", "/changes", { time: now + 8 * MINUTE, deviceSlot: encodeId(2) });
    expect((await f.move(2, 2, 8 * MINUTE)).ok).toBe(true);
    expect(await f.store.getVault(vaultId)).toMatchObject({ owner_slot: encodeId(2), next_seq: 2 });
  } finally { f.close(); }
});
