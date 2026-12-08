import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ACQUIRE_TICKET_TTL_MS, MAX_GROUP_DEVICES, MediarySyncHttpClient, PRESENCE_MAX_FUTURE_SKEW_MS, PRESENCE_ONLINE_WINDOW_MS, PRESENCE_RECENT_WINDOW_MS,
  SyncCryptoError, SyncDeviceEvictedError, SyncDeviceLimitError, SyncHttpError, SyncPaymentRequiredError, SyncVaultResetError,
  acquireTicketLogicalKey, advanceHlcLocal, bytesToBase64Url, canonicalJsonStringify, casLeaseRecord, classifyDevicePresence,
  deriveDeviceSlot, deriveEntityKey, deriveVaultKeys, generateClaimNonce, hashSyncEnvelope, isTicketClaimLive,
  mergeSyncEnvelope, openSyncRecord, parseAcquireTicket, planOrder, rankExecutors, runSyncCycle, sealSyncRecord, sha256Hex,
  type AcquireTicketPayload, type CasLeaseOutcome, type DevicePayload, type DevicePresence, type LocalSyncRecord,
  type RosterDevice, type SyncChange, type SyncChangesPage, type SyncCheckpoint, type SyncCollection,
  type SyncEnvelope, type SyncStoredRecord, type SyncStorageAdapter, type SyncWrite, type VaultKeys,
} from "../src/sync/index.js";

const properties = { seed: 0x35ca5, numRuns: 125 };
const serverUrl = "https://sync.example.test";
const group = "test-incarnation";
const drive = "quark:123";
const titleKey = "movie:42";
const logicalKey = acquireTicketLogicalKey(drive, titleKey);
let keys: VaultKeys;
beforeAll(async () => { keys = await deriveVaultKeys(Uint8Array.from({ length: 32 }, (_, i) => i)); });

function envelope<T>(payload: T, logicalKey: string, at: number, deviceId: string): SyncEnvelope<T> {
  return { payload, logicalKey, hlc: advanceHlcLocal(null, at, deviceId), deviceId, deleted: false };
}
const device = (extra: Partial<DevicePayload> = {}): DevicePayload => ({
  v: 1, deviceId: "alice", label: "Alice", platformKind: "desktop", role: "primary", acquireTargets: [],
  routingProtocol: 1, joinedAt: 1, ...extra,
});
const deviceVersion = (payload: DevicePayload, at: number, author: string) => envelope(payload, payload.deviceId, at, author);
async function store(coll: SyncCollection, value: SyncEnvelope, rev = 1, seq = 1): Promise<SyncChange> {
  const ek = await deriveEntityKey(keys.kId, coll, value.logicalKey);
  const ct = await sealSyncRecord(keys, { ...value, coll, ek, targetRev: rev });
  return { coll, ek, seq, rev, ct, hlc: value.hlc, device: value.deviceId, deleted: value.deleted };
}
async function cycleWire(value: SyncEnvelope<DevicePayload>): Promise<SyncEnvelope<DevicePayload>> {
  const { coll: _coll, v: _version, ...opened } = await openSyncRecord<DevicePayload>(keys, await store("device", value));
  return opened;
}
const compare = (a: string | number, b: string | number) => a < b ? -1 : a > b ? 1 : 0;
const sameJson = (a: unknown, b: unknown) => expect(canonicalJsonStringify(a)).toBe(canonicalJsonStringify(b));
const json = (body: unknown, status = 200, headers?: Record<string, string>) => Response.json(body, { status, headers: headers ?? {} });

describe("P1: sticky device join", () => {
  const version = fc.record({
    at: fc.integer({ min: 20, max: 23 }), author: fc.constantFrom("alice", "other"), label: fc.string({ maxLength: 8 }),
    platformKind: fc.constantFrom("server", "desktop", "mobile"), role: fc.constantFrom("primary", "follower"),
    joinedAt: fc.integer({ min: 0, max: 100 }), evictedAt: fc.constantFrom(undefined, null, 1, 2, 3, 4, 3.5),
    evictedBy: fc.constantFrom(undefined, null, "", "admin-a", "admin-z"),
  }).map(({ at, author, evictedAt, evictedBy, ...fields }) => deviceVersion(device({ ...fields,
    ...(evictedAt === undefined ? {} : { evictedAt }), ...(evictedBy === undefined ? {} : { evictedBy }),
  }), at, author));
  const join = (a: SyncEnvelope<DevicePayload>, b: SyncEnvelope<DevicePayload>) => mergeSyncEnvelope("device", a, b);

  it("is commutative, associative and idempotent before and after encrypted witness transport", async () => {
    await fc.assert(fc.asyncProperty(version, version, version, async (a, b, c) => {
      const ab = join(a, b);
      const abc = join(ab, c);
      sameJson(join(b, a), ab);
      sameJson(join(a, join(b, c)), abc);
      sameJson(join(a, a), a);
      sameJson(join(abc, abc), abc);
      const transported = await cycleWire(ab);
      sameJson(transported, ab);
      sameJson(join(transported, c), abc);
      const latest = [a, b, c].sort((x, y) => compare(y.hlc, x.hlc) || compare(y.deviceId, x.deviceId) ||
        compare(canonicalJsonStringify(y.payload), canonicalJsonStringify(x.payload)))[0]!.payload!;
      const evictions = [a, b, c].map(x => x.payload!).filter(x => Number.isSafeInteger(x.evictedAt));
      evictions.sort((a, b) => compare(a.evictedAt!, b.evictedAt!) || compare(a.evictedBy ?? "", b.evictedBy ?? ""));
      const withoutEviction = ({ evictedAt: _at, evictedBy: _by, ...profile }: DevicePayload) => profile;
      sameJson(withoutEviction(abc.payload!), withoutEviction(latest));
      expect(abc.payload?.evictedAt).toBe(evictions.length ? evictions[0]!.evictedAt : latest.evictedAt);
      if (evictions.length) expect(abc.payload?.evictedBy ?? "").toBe(evictions[0]!.evictedBy ?? "");
    }), properties);
  });

  it("never loses the earliest eviction to later self-writes, ties in attribution, or tombstones", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 500 }), fc.array(version, { minLength: 1, maxLength: 6 }), async (at, updates) => {
      const oldest = deviceVersion(device({ evictedAt: at, evictedBy: "admin-a" }), 1, "other");
      const tied = deviceVersion(device({ evictedAt: at, evictedBy: "admin-z" }), 2, "other");
      let current = join(oldest, tied);
      for (const [i, update] of updates.entries()) {
        const live = deviceVersion(device({ label: update.payload!.label, evictedAt: null }), 100 + i, "alice");
        current = await cycleWire(join(current, live));
        expect(current.payload).toMatchObject({ evictedAt: at, evictedBy: "admin-a", label: live.payload!.label });
      }
      for (const invalid of [{ ...current, deleted: true }, { ...current, payload: null }]) {
        expect(() => join(current, invalid)).toThrow(SyncCryptoError);
        expect(() => join(invalid, invalid)).toThrow("Device records cannot be tombstoned");
      }
    }), properties);
  });

  it("rejects wire tombstones and tombstones embedded in evidence", async () => {
    const valid = deviceVersion(device(), 1, "alice");
    const tombstone = { ...valid, deleted: true, payload: null };
    const ek = await deriveEntityKey(keys.kId, "device", valid.logicalKey);
    await expect(openSyncRecord(keys, { coll: "device", ek, rev: 1, deleted: true, ct: "" }))
      .rejects.toThrow("Device records cannot be tombstoned");
    await expect(store("device", { ...valid, payload: null })).rejects.toThrow("Device records cannot be tombstoned");
    const poisoned = { ...valid, mergeState: [valid, tombstone] };
    await expect(store("device", poisoned)).rejects.toThrow("Device records cannot be tombstoned");
    expect(() => join(poisoned, valid)).toThrow("Device records cannot be tombstoned");
  });
});

class BlindCasRelay {
  now = 1_000_000;
  incarnation = group;
  record: SyncStoredRecord | null = null;
  statuses = 0;
  writes = 0;
  delay = 0;
  readonly client = new MediarySyncHttpClient(serverUrl, keys, async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/status")) {
      this.statuses++;
      return json({ exists: true, serverTime: this.now, incarnation: this.incarnation });
    }
    const ek = await deriveEntityKey(keys.kId, "lease", logicalKey);
    expect(request.url).toBe(`${serverUrl}/v1/vaults/${keys.vaultId}/records/lease/${ek}`);
    expect(request.method).toBe("PUT");
    const body: SyncWrite & { expectedIncarnation?: string } = await request.json();
    this.writes++;
    const metadata = { serverTime: this.now + this.delay, incarnation: this.incarnation };
    if (body.expectedIncarnation !== this.incarnation) return json({ error: "vault_reset" }, 409);
    const rev = this.record?.rev ?? 0;
    if (body.expectedRev !== rev) return json({ ok: false, conflict: this.record, ...metadata }, 409);
    const { ct, deleted, device, hlc } = body;
    this.record = { rev: rev + 1, seq: rev + 1, ct, deleted, device, hlc };
    return json({ ok: true, rev: rev + 1, seq: rev + 1, ...metadata });
  });
  async current() {
    const record = this.record!;
    const ek = await deriveEntityKey(keys.kId, "lease", logicalKey);
    const envelope = await openSyncRecord<AcquireTicketPayload>(keys, { ...record, coll: "lease", ek });
    const ticket = parseAcquireTicket(envelope);
    expect(ticket).not.toBeNull();
    return { ticket: ticket!, rev: record.rev, hlc: envelope.hlc };
  }
}

const cleared = { holderDeviceId: null, claimNonce: null, expiresAt: null } as const;
const queuedTicket = (requestId: string, requestedAt: number): AcquireTicketPayload => ({
  kind: "acquire", v: 1, requestId, op: "track_movie", driveKey: drive, titleKey, requestedBy: "requester",
  target: { mediaType: "movie", tmdbId: 42, title: "Example", candidateId: "candidate" },
  requestedAt, targetDeviceId: null, state: "queued", attempt: 0, ...cleared,
});
const claimedTicket = (prior: AcquireTicketPayload, holderDeviceId: string, claimNonce: string, serverTime: number): AcquireTicketPayload => ({
  ...prior, holderDeviceId, claimNonce, expiresAt: serverTime + ACQUIRE_TICKET_TTL_MS, state: "claimed", attempt: prior.attempt + 1,
});

describe("P2: revision-bound acquisition tickets", () => {
  it("admits one live claim per server instant, even with skew, expiry takeovers and same-device ABA", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: -900_000, max: 900_000 }), { minLength: 2, maxLength: 5 }),
      fc.integer({ min: 1, max: 300 }), async (skews, delay) => {
        const relay = new BlindCasRelay();
        relay.delay = delay;
        const client = relay.client;
        const config = { client, keys, logicalKey, expectedIncarnation: group };
        const write = (deviceId: string, expectedRev: number, payload: AcquireTicketPayload, skew = 0, prevHlc?: string) =>
          casLeaseRecord({ ...config, deviceId, expectedRev, next: { payload }, serverTimeHint: relay.now,
            now: () => relay.now + skew, ...(prevHlc === undefined ? {} : { prevHlc }) });
        const start = queuedTicket("request-one", relay.now);
        expect(await casLeaseRecord({ ...config, deviceId: start.requestedBy, expectedRev: 0, next: { payload: start } }))
          .toMatchObject({ ok: true, rev: 1, incarnation: group });
        expect(relay.statuses).toBe(1);

        const grants: AcquireTicketPayload[] = [];
        const assertLive = (at: number, count: number) => {
          const live = new Set(grants.filter(t => isTicketClaimLive(t, at)).map(t => t.claimNonce));
          expect(live.size).toBe(count);
        };
        const race = async (prior: Awaited<ReturnType<BlindCasRelay["current"]>>) => {
          const candidates = skews.map((skew, i) => ({ skew, ticket: claimedTicket(prior.ticket, `peer-${i}`, `nonce-${prior.rev}-${i}`, relay.now) }));
          const outcomes = await Promise.all(candidates.map(({ skew, ticket }) => write(ticket.holderDeviceId!, prior.rev, ticket, skew, prior.hlc)));
          expect(outcomes.filter(outcome => outcome.ok)).toHaveLength(1);
          const winning = outcomes.findIndex(outcome => outcome.ok);
          const winner = candidates[winning]!;
          const result = outcomes[winning] as Extract<CasLeaseOutcome, { ok: true }>;
          expect(result.requestStartedAt).toBe(relay.now + winner.skew);
          expect(result.hlc).toBe(advanceHlcLocal(prior.hlc, relay.now, winner.ticket.holderDeviceId!));
          expect(result.requestStartedAt + Math.max(0, winner.ticket.expiresAt! - result.serverTime))
            .toBe(winner.ticket.expiresAt! + winner.skew - delay);
          for (const outcome of outcomes) {
            if (!outcome.ok) {
              expect(outcome.current?.rev).toBe(result.rev);
              expect(parseAcquireTicket(outcome.current!.envelope)).toEqual(winner.ticket);
            }
          }
          expect(relay.statuses).toBe(1); // All contenders used the known server-time sample.
          grants.push(winner.ticket);
          assertLive(relay.now, 1);
          return await relay.current();
        };

        const first = await race(await relay.current());
        assertLive(first.ticket.expiresAt! - 1, 1);
        relay.now = first.ticket.expiresAt!; // First holder was offline through its deadline.
        assertLive(relay.now, 0);
        const second = await race(first);
        relay.now = second.ticket.expiresAt!;
        assertLive(relay.now, 0);
        const holder = second.ticket.holderDeviceId!;
        const sameDevice = claimedTicket(second.ticket, holder, "new-nonce-after-restart", relay.now);
        expect(await write(holder, second.rev, sameDevice)).toMatchObject({ ok: true, rev: second.rev + 1 });
        grants.push(sameDevice);
        assertLive(relay.now, 1);

        // A stale CAS fails on the old revision. A caller that has re-read the current
        // revision must also match the request and nonce: the blind server cannot see either.
        const done = (ticket: AcquireTicketPayload): AcquireTicketPayload => ({ ...ticket, ...cleared, state: "done",
          outcome: { code: "completed", message: "finished", at: relay.now } });
        const transition = async (permit: AcquireTicketPayload, complete: boolean) => {
          const current = await relay.current();
          const ticket = current.ticket;
          if (!isTicketClaimLive(ticket, relay.now) || ticket.requestId !== permit.requestId ||
              ticket.holderDeviceId !== permit.holderDeviceId || ticket.claimNonce !== permit.claimNonce) return null;
          return write(holder, current.rev, complete ? done(ticket) : { ...ticket, expiresAt: relay.now + ACQUIRE_TICKET_TTL_MS }, 0, current.hlc);
        };
        const staleRenew = { ...second.ticket, expiresAt: relay.now + ACQUIRE_TICKET_TTL_MS };
        expect(await write(holder, second.rev, staleRenew)).toMatchObject({ ok: false });
        expect(await write(holder, second.rev, done(second.ticket))).toMatchObject({ ok: false });
        const writes = relay.writes;
        expect(await transition(second.ticket, false)).toBeNull();
        expect(await transition(second.ticket, true)).toBeNull();
        expect(relay.writes).toBe(writes);
        relay.now++;
        expect(await transition(sameDevice, false)).toMatchObject({ ok: true });
        const completed = await transition(sameDevice, true);
        expect(completed).toMatchObject({ ok: true });
        const terminal = await relay.current();
        expect(terminal.ticket).toMatchObject({ state: "done", requestId: start.requestId, ...cleared });
        expect(isTicketClaimLive(terminal.ticket, relay.now)).toBe(false);
        expect(await transition(sameDevice, true)).toBeNull();
        const next = queuedTicket("request-two", relay.now);
        expect(await write(next.requestedBy, terminal.rev, next)).toMatchObject({ ok: true });
        expect(await transition(sameDevice, true)).toBeNull();
        expect((await relay.current()).ticket).toEqual(next);
        const deleted = await casLeaseRecord({ ...config, deviceId: "requester", expectedRev: terminal.rev + 1,
          serverTimeHint: relay.now, next: { deleted: true } });
        expect(deleted.ok).toBe(true);
        expect(await write("requester", terminal.rev, next)).toMatchObject({ ok: false, current: { envelope: { deleted: true, payload: null } } });
      }), properties);
  });

  it("rejects malformed ownership and claim fields in every ticket state", () => {
    const queued = queuedTicket("id", 100);
    const claimed = claimedTicket(queued, "holder", "nonce", 100);
    const parse = (payload: unknown, author = "holder", deleted = false) =>
      parseAcquireTicket({ ...envelope(payload, logicalKey, 100, author), deleted });
    expect(parse(claimed)).toEqual(claimed);
    expect(parse(claimed, "different")).toBeNull();
    expect(parse(claimed, "holder", true)).toBeNull();
    for (const fields of [{ claimNonce: "" }, { claimNonce: null }, { holderDeviceId: "" }, { expiresAt: 1.5 },
      { expiresAt: Number.MAX_SAFE_INTEGER + 1 }, { kind: "patrol" }, { v: 2 }, { state: "unknown" }]) {
      expect(parse({ ...claimed, ...fields })).toBeNull();
    }
    for (const state of ["queued", "done", "failed", "cancelled"] as const) {
      expect(parse({ ...queued, state })).toMatchObject({ state });
      for (const fields of [{ holderDeviceId: "holder" }, { claimNonce: "nonce" }, { expiresAt: 1 }, { expiresAt: undefined }]) {
        expect(parse({ ...queued, state, ...fields })).toBeNull();
      }
    }
    expect(generateClaimNonce()).toMatch(/^[0-9a-f-]{36}$/);
    expect(generateClaimNonce()).not.toBe(generateClaimNonce());
  });

  it("validates every acquisition field, including optional target and outcome data", () => {
    const ticket = { ...queuedTicket("id", 100), note: "note", outcome: { code: "completed", message: "", at: 101, workflowRunId: null },
      target: { ...queuedTicket("id", 100).target, seasonNumber: 0, seasonNumbers: [0, 1], episodeTags: ["MOVIE"], replaceMessageId: "m1" } };
    const parse = (payload: unknown) => parseAcquireTicket(envelope(payload, logicalKey, 100, "author"));
    expect(parse(ticket)).toEqual(ticket);
    for (const change of [{ requestId: "" }, { op: "other" }, { driveKey: 1 }, { titleKey: "" }, { requestedBy: undefined },
      { requestedAt: NaN }, { requestedAt: Number.MAX_SAFE_INTEGER + 1 }, { targetDeviceId: "" }, { targetDeviceId: undefined },
      { attempt: -1 }, { attempt: 1.1 }, { note: null }, { target: null }, { outcome: null }]) {
      expect(parse({ ...ticket, ...change })).toBeNull();
    }
    for (const change of [{ mediaType: "book" }, { tmdbId: 0 }, { tmdbId: 1.5 }, { tmdbId: Number.MAX_SAFE_INTEGER + 1 },
      { candidateId: false }, { title: "" }, { seasonNumber: -1 }, { seasonNumbers: [0, "2"] }, { seasonNumbers: [1, -1] },
      { replaceMessageId: true }, { episodeTags: [null] }]) {
      expect(parse({ ...ticket, target: { ...ticket.target, ...change } })).toBeNull();
    }
    for (const change of [{ code: "bad" }, { message: null }, { at: 1.5 }, { workflowRunId: 1 }]) {
      expect(parse({ ...ticket, outcome: { ...ticket.outcome, ...change } })).toBeNull();
    }
  });

  it.each([
    [409, "conflict", SyncVaultResetError], [409, null, SyncVaultResetError], [403, "vault_reset", SyncVaultResetError],
    [403, "device_evicted", SyncDeviceEvictedError], [403, "device_limit_reached", SyncDeviceLimitError],
    [402, "payment_required", SyncPaymentRequiredError], [409, "busy", SyncHttpError],
    [403, "device_unregistered", SyncHttpError],
  ] as const)("maps lease HTTP %s (%s) to the correct error", async (status, code, Type) => {
    const client = new MediarySyncHttpClient(serverUrl, keys, async () => json(code ? { error: code } : {}, status));
    const result = casLeaseRecord({ client, keys, logicalKey, deviceId: "author", expectedRev: 0, serverTimeHint: 5,
      next: { payload: queuedTicket("id", 5) } });
    await expect(result).rejects.toBeInstanceOf(Type);
    if (Type === SyncHttpError) await expect(result).rejects.toMatchObject({ status, code });
  });

  it("fails closed if an incarnation changed before status or before the write", async () => {
    const relay = new BlindCasRelay();
    const start = queuedTicket("id", relay.now);
    const config = { client: relay.client, keys, deviceId: "requester", logicalKey, expectedRev: 0, next: { payload: start }, expectedIncarnation: group };
    relay.incarnation = "recreated";
    await expect(casLeaseRecord(config)).rejects.toBeInstanceOf(SyncVaultResetError);
    expect(relay.writes).toBe(0);
    await expect(casLeaseRecord({ ...config, serverTimeHint: relay.now })).rejects.toBeInstanceOf(SyncVaultResetError);
    expect(relay.statuses).toBe(1);
    expect(relay.writes).toBe(1);
  });
});

function* permutations<T>(values: readonly T[]): Generator<T[]> {
  if (!values.length) yield [];
  for (const [i, value] of values.entries()) {
    for (const rest of permutations(values.filter((_, j) => i !== j))) yield [value, ...rest];
  }
}

describe("P3: deterministic order routing", () => {
  it("has the same ranking and plan across all permutations, with no self, mobile, follower or eviction bias", () => {
    const rosterEntry = fc.record({ platformKind: fc.constantFrom("server", "desktop", "mobile"),
      role: fc.constantFrom("primary", "follower"), evictedAt: fc.constantFrom(null, 100), online: fc.boolean(),
      holdsPatrol: fc.boolean(), acquireTargets: fc.constantFrom([], [{ driveKey: drive, channels: [] }],
        [{ driveKey: drive, channels: ["search"] }], [{ driveKey: "uc:other", channels: ["search"] }]),
    });
    fc.assert(fc.property(fc.array(rosterEntry, { minLength: 1, maxLength: MAX_GROUP_DEVICES }), rows => {
      const roster: RosterDevice[] = rows.map((row, i) => ({ ...device(row), deviceId: `peer-${i}`, slot: `slot-${i}`,
        online: row.online, presence: row.online ? "online" : "offline", lastSeenAt: null, holdsPatrol: row.holdsPatrol }));
      const primaries = roster.filter(d => d.evictedAt === null && d.platformKind !== "mobile" && d.role === "primary");
      const eligible = primaries.filter(d => d.acquireTargets.some(t => t.driveKey === drive && t.channels.length > 0));
      const ordering = (d: RosterDevice) => `${d.online ? 0 : 1}${d.holdsPatrol ? 0 : 1}${d.platformKind === "server" ? 0 : 1}${d.slot}`;
      const expected = eligible.sort((a, b) => compare(ordering(a), ordering(b)));
      for (const shuffled of permutations(roster)) {
        expect(rankExecutors(drive, shuffled)).toEqual(expected);
        for (const self of shuffled) {
          const winner = expected[0];
          const plan = planOrder(self.deviceId, drive, shuffled);
          if (!winner) expect(plan).toEqual({ kind: "no_capable_device", reason: !primaries.length ? "no_primary" :
            primaries.some(d => d.acquireTargets.length > 0) ? "drive_not_on_primary" : "no_connector_in_group" });
          else if (!winner.online) expect(plan).toEqual({ kind: "queue", waitingFor: expected });
          else expect(plan).toEqual(winner.deviceId === self.deviceId ? { kind: "claim_self", executor: winner } : { kind: "dispatch", to: winner });
        }
      }
    }), properties);
  });

  it("classifies presence at the exact tier boundaries", () => {
    const lastSeen = 1_000;
    expect(classifyDevicePresence(null, lastSeen)).toBe("unknown");
    expect(classifyDevicePresence(undefined, lastSeen)).toBe("unknown");
    expect(classifyDevicePresence(lastSeen, lastSeen + PRESENCE_ONLINE_WINDOW_MS)).toBe("online");
    expect(classifyDevicePresence(lastSeen, lastSeen + PRESENCE_ONLINE_WINDOW_MS + 1)).toBe("recent");
    expect(classifyDevicePresence(lastSeen, lastSeen + PRESENCE_RECENT_WINDOW_MS)).toBe("recent");
    expect(classifyDevicePresence(lastSeen, lastSeen + PRESENCE_RECENT_WINDOW_MS + 1)).toBe("offline");
    expect(classifyDevicePresence(lastSeen, lastSeen - PRESENCE_MAX_FUTURE_SKEW_MS)).toBe("online");
    for (const n of [NaN, Infinity, -Infinity]) {
      expect(classifyDevicePresence(n, lastSeen)).toBe("unknown");
      expect(classifyDevicePresence(lastSeen, n)).toBe("unknown");
    }
    fc.assert(fc.property(fc.integer(), fc.integer({ min: PRESENCE_MAX_FUTURE_SKEW_MS + 1, max: 1_000_000_000 }), (now, skew) => {
      expect(classifyDevicePresence(now + skew, now)).toBe("unknown");
    }), properties);
  });
});

class TestAdapter implements SyncStorageAdapter {
  readonly records = new Map<string, LocalSyncRecord>();
  checkpoint: SyncCheckpoint = { cursor: 0, hlc: null };
  applies = 0;
  dirtyReads = 0;
  receipts = 0;
  async loadCheckpoint() { return this.checkpoint; }
  async getLocalRecord(coll: SyncCollection, key: string) { return this.records.get(`${coll}/${key}`) ?? null; }
  async applyRemoteBatch(batch: Parameters<SyncStorageAdapter["applyRemoteBatch"]>[0]) {
    this.applies++;
    this.checkpoint = batch.checkpoint;
    for (const record of batch.records) this.records.set(`${record.coll}/${record.envelope.logicalKey}`, record);
  }
  async listDirtyRecords() {
    this.dirtyReads++;
    return [...this.records.values()].filter(r => r.localHash !== r.pushedHash);
  }
  async markPushed() { this.receipts++; }
  async seed(coll: SyncCollection, envelope: SyncEnvelope) {
    this.records.set(`${coll}/${envelope.logicalKey}`, { coll, envelope, localHash: await hashSyncEnvelope(envelope), pushedHash: null, remoteRev: 0 });
  }
}

async function groupRelay(deviceId: string, pages: SyncChangesPage[], capacity = 0) {
  const slot = await deriveDeviceSlot(keys.kId, deviceId);
  const groupDevices: DevicePresence[] = Array.from({ length: capacity }, (_, i) => ({
    slot: String(i).repeat(43), createdAt: 1, lastSeenAt: 1000, evictedAt: null,
  }));
  const calls = { claims: 0, pushes: 0, pages: 0 };
  const presence: DevicePresence = { slot, createdAt: 1000, lastSeenAt: 1001, evictedAt: null };
  const client = new MediarySyncHttpClient(serverUrl, keys, async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.endsWith("/changes")) {
      expect(request.headers.get("X-Mediary-Device")).toBe(slot);
      const page = pages[calls.pages++]!;
      return json(page.device === undefined ? page : { devices: groupDevices, ...page });
    }
    if (url.pathname.endsWith(`/devices/${slot}`)) {
      calls.claims++;
      expect(request.method).toBe("PUT");
      expect(await request.json()).toEqual(pages[0]!.exists ? { expectedIncarnation: group } : {});
      if (groupDevices.length >= MAX_GROUP_DEVICES) return json({ error: "device_limit_reached" }, 403);
      groupDevices.push(presence);
      return json({ ok: true, device: presence, liveCount: groupDevices.length, maxDevices: MAX_GROUP_DEVICES, incarnation: group, serverTime: 1001 });
    }
    expect(url.pathname.endsWith("/records:batch")).toBe(true);
    calls.pushes++;
    expect(request.headers.get("X-Mediary-Device")).toBe(slot);
    const { items, expectedIncarnation } = await request.json() as { items: SyncWrite[]; expectedIncarnation?: string };
    if (pages[0]!.exists || calls.claims) expect(expectedIncarnation).toBe(group);
    return json({ serverTime: 1002, incarnation: group, results: items.map((item, i) => ({ ok: true, rev: item.expectedRev + 1, seq: i + 2 })) });
  });
  return { client, calls, slot, groupDevices, presence };
}

const page = (fields: Partial<SyncChangesPage> = {}): SyncChangesPage => ({
  exists: true, incarnation: group, changes: [], nextSeq: 0, hasMore: false, serverTime: 1000, ...fields,
});

describe("P4: sync group presence and eviction fences", () => {
  it("never applies an evicted slot page or writes after an encrypted eviction; only claims below five live slots", async () => {
    const mode = fc.constantFrom("server_evicted", "locally_evicted", "pulled_eviction", "legacy_encrypted", "unknown_encrypted", "full", "new");
    await fc.assert(fc.asyncProperty(mode, fc.nat({ max: 10_000 }), fc.integer({ min: 0, max: 4 }), async (scenario, id, count) => {
      const deviceId = `device-${id}`;
      const adapter = new TestAdapter();
      await adapter.seed("title", envelope({ title: "Unsent work" }, titleKey, 50, deviceId));
      const eviction = deviceVersion(device({ deviceId, evictedAt: 100, evictedBy: "admin" }), 101, "admin");
      if (scenario === "locally_evicted") await adapter.seed("device", eviction);
      const change = await store("device", eviction);
      let pages: SyncChangesPage[];
      if (scenario === "pulled_eviction") {
        const preceding = await store("title", envelope({ title: "Remote work" }, "movie:1", 50, "admin"));
        pages = [page({ device: "live", changes: [preceding], nextSeq: 1, hasMore: true }),
          page({ device: "live", changes: [{ ...change, seq: 2 }], nextSeq: 2 })];
      } else if (scenario === "server_evicted") {
        pages = [page({ device: "evicted", changes: [change], nextSeq: 1 })];
      } else if (scenario === "legacy_encrypted" || scenario === "unknown_encrypted") {
        pages = [page({ changes: [change], nextSeq: 1, ...(scenario === "unknown_encrypted" ? { device: "unknown" } : {}) })];
      } else {
        pages = [page({ device: "unknown" })];
      }
      const relay = await groupRelay(deviceId, pages, scenario === "full" ? 5 : count);
      const sync = runSyncCycle({ adapter, client: relay.client, keys, deviceId });
      if (scenario === "full") {
        await expect(sync).rejects.toBeInstanceOf(SyncDeviceLimitError);
        expect(relay.calls).toMatchObject({ claims: 1, pushes: 0 });
        expect(relay.groupDevices).toHaveLength(5);
        expect(adapter.applies).toBe(0);
      } else if (scenario === "new") {
        expect(await sync).toMatchObject({ pushed: 1, presence: { supported: true, deviceSlot: relay.slot,
          devices: expect.arrayContaining([relay.presence]), serverTime: 1001 } });
        expect(relay.calls).toMatchObject({ claims: 1, pushes: 1 });
        expect(relay.groupDevices).toHaveLength(count + 1);
      } else {
        await expect(sync).rejects.toBeInstanceOf(SyncDeviceEvictedError);
        expect(relay.calls).toMatchObject({ claims: 0, pushes: 0 });
        expect(adapter.dirtyReads).toBe(0);
        if (scenario === "server_evicted" || scenario === "locally_evicted") expect(adapter.applies).toBe(0);
        if (scenario === "pulled_eviction") expect(adapter.applies).toBe(2);
      }
    }), properties);
  });

  it("degrades for an old Worker, respects opt-out, and binds an incarnation when claiming a new vault", async () => {
    const deviceId = "alice";
    for (const scenario of ["legacy", "disabled", "new"] as const) {
      const adapter = new TestAdapter();
      await adapter.seed("title", envelope({ title: "Unsent work" }, titleKey, 50, deviceId));
      const relay = await groupRelay(deviceId, [page({ exists: false, incarnation: null,
        ...(scenario !== "legacy" ? { device: "unknown" } : {}) })]);
      expect(await runSyncCycle({ adapter, client: relay.client, keys, deviceId, devicePresence: scenario !== "disabled" }))
        .toMatchObject({ pushed: 1, incarnation: group, presence: { supported: scenario !== "legacy", deviceSlot: relay.slot,
          devices: scenario === "new" ? [relay.presence] : [], serverTime: scenario === "new" ? 1001 : 1000 } });
      expect(relay.calls.claims).toBe(scenario === "new" ? 1 : 0);
    }
  });

  it.each([
    ["claim", 410, "device_evicted", SyncDeviceEvictedError],
    ["claim", 409, "vault_reset", SyncVaultResetError],
    ["claim", 402, "payment_required", SyncPaymentRequiredError],
    ["batch", 403, "device_evicted", SyncDeviceEvictedError],
    ["batch", 402, "payment_required", SyncPaymentRequiredError],
    ["blob", 403, "device_evicted", SyncDeviceEvictedError],
    ["blob", 403, "payment_required", SyncPaymentRequiredError],
  ] as const)("maps %s HTTP %s/%s before marking anything pushed", async (stage, status, code, expectedError) => {
    const adapter = new TestAdapter();
    const deviceId = "alice";
    const slot = await deriveDeviceSlot(keys.kId, deviceId);
    const client = new MediarySyncHttpClient(serverUrl, keys, async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/changes")) return json(page({ device: stage === "claim" ? "unknown" : "live" }));
      if (stage === "claim") expect(path.endsWith(`/devices/${slot}`)).toBe(true);
      if (stage === "batch") expect(path.endsWith("/records:batch")).toBe(true);
      if (stage === "blob") {
        expect(path).toContain("/blobs/");
        if (request.method === "HEAD") return new Response(null, { status: 404 });
        expect(request.method).toBe("PUT");
      }
      const headers = { "X-Mediary-Sync-Error": code };
      return json({ error: "wrong-body-code" }, status, headers);
    });
    const bytes = new Uint8Array([1, 2, 3]);
    const adapterWithBlob = Object.assign(adapter, { readBlob: async () => bytes });
    if (stage === "blob") await adapter.seed("subtitle", envelope({ sha256: await sha256Hex(bytes) }, "subtitle", 50, deviceId));
    else await adapter.seed("title", envelope({ title: "Unsent work" }, titleKey, 50, deviceId));
    await expect(runSyncCycle({ adapter: adapterWithBlob, client, keys, deviceId })).rejects.toBeInstanceOf(expectedError);
    expect(adapter.receipts).toBe(0);
  });
});

describe("sync group wire contract", () => {
  it("domain-separates device slots and rejects malformed ticket keys", async () => {
    const expected = await crypto.subtle.sign("HMAC", keys.kId, new TextEncoder().encode("slot:alice"));
    const slot = await deriveDeviceSlot(keys.kId, "alice");
    expect(slot).toBe(bytesToBase64Url(new Uint8Array(expected)));
    expect(slot).toHaveLength(43);
    expect(await deriveEntityKey(keys.kId, "device", "alice")).not.toBe(slot);
    expect(logicalKey).toBe("acquire:quark:123:movie:42");
    for (const invalid of ["", " x", "x ", "x\0", "x\ty"]) expect(() => acquireTicketLogicalKey(invalid, titleKey)).toThrow(TypeError);
    for (const invalid of ["", "tv:0", "tv:01", "anime:42", "tv:1\n", "tv:1\0", "movie:-1"]) expect(() => acquireTicketLogicalKey(drive, invalid)).toThrow(TypeError);
  });

  it("scopes the opaque slot header and implements all three device endpoints", async () => {
    const slot = await deriveDeviceSlot(keys.kId, "alice");
    const override = await deriveDeviceSlot(keys.kId, "bob");
    const requests: Request[] = [];
    const client = new MediarySyncHttpClient(serverUrl, keys, async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return json({ ok: true });
    }, { deviceSlot: slot });
    const write: SyncWrite = { expectedRev: 0, deleted: false, hlc: advanceHlcLocal(null, 1000, "alice"), device: "alice", ct: "ciphertext" };
    await client.hello();
    await client.changes(0, 10, { deviceSlot: override });
    await client.changes();
    await client.pushBatch([{ ...write, coll: "lease", ek: "key" }]);
    await client.putRecord("lease", "key", write);
    await client.deleteRecord("lease", "key", write);
    await client.putBlob("key", new Uint8Array([1]));
    await client.getBlob("key");
    await client.headBlob("key");
    await client.deleteBlob("key");
    await client.claimDevice(override, group);
    await client.evictDevice(override);
    await client.listDevices();
    expect(requests.map(r => r.headers.get("X-Mediary-Device"))).toEqual([null, override, ...Array(11).fill(slot)]);
    expect(requests[0]?.headers.has("Authorization")).toBe(false);
    expect(requests.slice(10).map(r => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      `PUT /v1/vaults/${keys.vaultId}/devices/${override}`, `DELETE /v1/vaults/${keys.vaultId}/devices/${override}`,
      `GET /v1/vaults/${keys.vaultId}/devices`,
    ]);
    expect(await requests[10]?.json()).toEqual({ expectedIncarnation: group });
    expect(() => client.changes(0, 10, { deviceSlot: "too-short" })).toThrow(TypeError);
    expect(() => new MediarySyncHttpClient(serverUrl, keys, undefined, { deviceSlot: "too-short" })).toThrow(TypeError);
  });

  it("decodes only known bounded error codes and keeps identifiers out of errors", async () => {
    const bodies = [json({ error: "device_evicted", secret: keys.authToken }, 403),
      json({ error: "device_evicted", secret: "x".repeat(1024) }, 403),
      json({ error: keys.vaultId }, 403),
      json({ error: "device_evicted" }, 403, { "X-Mediary-Sync-Error": "payment_required", "Retry-After": "42" }),
      json({ error: "device_evicted" }, 403, { "X-Mediary-Sync-Error": keys.authToken })];
    const client = new MediarySyncHttpClient(serverUrl, keys, async () => bodies.shift()!);
    for (const code of ["device_evicted", null, null, "payment_required", null]) {
      try {
        await client.status();
        expect.unreachable("expected a safe HTTP error");
      } catch (error) {
        expect(error).toBeInstanceOf(SyncHttpError);
        expect(error).toMatchObject({ code, status: 403, retryAfter: code === "payment_required" ? "42" : null });
        expect(String(error)).toBe("SyncHttpError: Sync server returned HTTP 403");
      }
    }
  });
});
