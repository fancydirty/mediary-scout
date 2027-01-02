import { afterEach, describe, expect, it } from "vitest";
import {
  EnvelopeReplicaAdapter, MAX_GROUP_DEVICES, MediarySyncV2Client, advanceHlcLocal, cinemaRecord, cinemaRequest, cinemaRequestKey,
  deriveBlobId, installationNonce, runSyncCycle, SYNC_READ_PAGE_LIMIT,
  type DeviceGrant, type MobileAcquireOrderInput,
} from "../src/sync/index.js";
import { MemoryMailbox } from "../src/mobile-testing/mailbox.js";
import { createMemoryReplicaStore } from "../src/mobile-testing/index.js";
import { address, cinemaFixture, fixtureCode, type CinemaFixture } from "./fixtures/cinema.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setupCinema(surface: "desktop" | "nas" = "desktop") {
  const f = await cinemaFixture();
  cleanups.push(() => f.close());
  const host = await f.app(surface);
  const owner = await host.login();
  f.pay();
  const session = await host.client.start(owner, { sharingVersion: 1, library: "local" });
  if ("existing" in session) throw new Error("Expected fresh cinema");
  await host.client.ready(session);
  return { f, host, owner, session };
}

type FixtureApp = Awaited<ReturnType<CinemaFixture["app"]>>;

async function fillSeats(f: CinemaFixture, host: { client: FixtureApp["client"]; session: DeviceGrant }) {
  const viewers: { app: FixtureApp; grant: DeviceGrant }[] = [];
  while (f.devices.size < MAX_GROUP_DEVICES) {
    const app = await f.app("mobile");
    const ticket = await host.client.quickLogin(host.session);
    const grant = await app.client.redeem(ticket.ticket);
    viewers.push({ app, grant });
  }
  expect(f.devices.size).toBe(MAX_GROUP_DEVICES);
  return viewers;
}

const sampleOrder: MobileAcquireOrderInput = {
  op: "track_movie",
  driveKey: "115:u1",
  mediaType: "movie",
  tmdbId: 603,
  title: "The Matrix",
};

describe("mobile-testing sync transport & mailbox protocol fidelity", () => {
  it("filters private rows before paging and consumes a signed continuation exactly once", async () => {
    const { f, host, session } = await setupCinema();
    const phone = await f.app("mobile");
    const viewer = await phone.client.redeem((await host.client.quickLogin(session)).ticket);
    const sent: Request[] = [];
    const data = new MediarySyncV2Client({ installation: phone.installation, surface: "mobile", audience: "sync-test",
      publicKeys: f.publicKeys, transport: (url, init) => {
        sent.push(new Request(url, init));
        return f.transport(url, init);
      } }).data(viewer);
    const hidden = ["memory", "dead_link", "rejected", "source", "msg", "connector", "connector_secret",
      "muse_msg", "muse_thread", "user_memory"] as const;
    const visible = ["title", "season", "episode", "copy", "drive", "subtitle", "progress", "setting",
      "device", "lease", "workspace", "muse_space"] as const;
    for (const coll of [...hidden, ...visible, ...hidden]) {
      f.box.cas({ coll, ek: installationNonce(), device: session.slot, deleted: false, expectedRev: 0, ct: "AA",
        hlc: advanceHlcLocal(null, f.clock.now, session.slot) });
    }
    const first = await data.changes(0, 6);
    expect(first).toMatchObject({ nextSeq: 16, hasMore: true });
    expect(first.nextChallenge?.split(".")[1]).toBe(sent[1]!.headers.get("X-Mediary-Next-Nonce"));
    const last = await data.changes(first.nextSeq, 500);
    expect(last).toMatchObject({ nextSeq: 22, hasMore: false });
    expect(last).not.toHaveProperty("nextChallenge");
    expect([...first.changes, ...last.changes].map(row => row.coll)).toEqual(visible);
    expect(sent.map(r => new URL(r.url).pathname)).toEqual(["/v2/devices/challenge", "/v2/changes", "/v2/changes"]);
    expect(sent[2]!.headers.get("X-Mediary-Challenge")).toBe(first.nextChallenge);
    expect(sent[2]!.headers.get("X-Mediary-Next-Nonce")).not.toBe(sent[1]!.headers.get("X-Mediary-Next-Nonce"));
    expect((await f.transport(sent[2]!)).status).toBe(401);
    expect(await data.changes(last.nextSeq)).toMatchObject({ changes: [], nextSeq: 32 });
    expect((await host.client.data(session).changes()).changes).toHaveLength(32);
    expect(() => data.changes(0, 501)).toThrow(RangeError);
    expect(() => data.pushBatch(Array(201).fill({}))).toThrow(RangeError);
  });

  it("returns the longest 2 MiB prefix even if a full 500-row page was requested", async () => {
    const { f, host, session } = await setupCinema();
    for (let i = 0; i < 9; i++) f.box.cas({ coll: "title", ek: installationNonce(), device: session.slot,
      hlc: advanceHlcLocal(null, f.clock.now, session.slot), deleted: false, expectedRev: 0, ct: "A".repeat(262_144) });
    const data = host.client.data(session);
    const page = await data.changes();
    expect(page).toMatchObject({ nextSeq: 8, hasMore: true });
    expect(page.changes).toHaveLength(8);
    expect(await data.changes(page.nextSeq)).toMatchObject({ nextSeq: 9, changes: [{ seq: 9 }], hasMore: false });
  });

  it.each(["missing", "wrong-nonce", "old", "401", "409", "offline"] as const)(
    "obtains a fresh challenge after a continuation problem (%s)", async fault => {
      const { f, host, session } = await setupCinema();
      for (let i = 0; i < 2; i++) f.box.cas({ coll: "title", ek: installationNonce(), device: session.slot,
        hlc: advanceHlcLocal(null, f.clock.now, session.slot), deleted: false, expectedRev: 0, ct: "AA" });
      let calls = 0;
      const data = new MediarySyncV2Client({ installation: host.installation, surface: "desktop", audience: "sync-test",
        publicKeys: f.publicKeys, transport: async (url, init) => {
          if (!String(url).includes("/changes?")) return f.transport(url, init);
          calls++;
          if (calls === 2 && fault === "offline") throw new Error("offline");
          if (calls === 2 && (fault === "401" || fault === "409")) return Response.json(
            { error: fault === "401" ? "unauthorized" : "assignment_changed" }, { status: Number(fault) });
          const res = await f.transport(url, init);
          if (calls !== 1 || (fault !== "missing" && fault !== "wrong-nonce")) return res;
          const page = await res.json();
          if (fault === "missing") delete page.nextChallenge;
          else page.nextChallenge = "fixture." + installationNonce();
          return Response.json(page);
        } }).data(session);
      const first = await data.changes(0, 1);
      if (fault === "old") f.advance(60_000);
      if (fault === "offline") await expect(data.changes(1, 1)).rejects.toThrow("offline");
      if (fault === "401" || fault === "409") await expect(data.changes(1, 1)).rejects.toMatchObject({ status: Number(fault) });
      const before = f.routes.length;
      expect(await data.changes(first.nextSeq, 1)).toMatchObject({ hasMore: false, nextSeq: 2 });
      expect(f.routes.slice(before)).toEqual(["POST /v2/devices/challenge", "GET /v2/changes"]);
    });

  it("rejects empty 204 or null JSON changes responses with malformed cinema response error", async () => {
    const { f, host, session } = await setupCinema();
    for (const emptyReply of [() => new Response(null, { status: 204 }), () => Response.json(null)]) {
      const data = new MediarySyncV2Client({
        installation: host.installation, surface: "desktop", audience: "sync-test",
        publicKeys: f.publicKeys, transport: async (url, init) =>
          String(url).includes("/changes?") ? emptyReply() : f.transport(url, init),
      }).data(session);
      await expect(data.changes()).rejects.toThrow("Invalid cinema response");
    }
  });

  it("binds continuation challenges in the in-process transport to account, device slot and /v2/changes", async () => {
    const { f, host, session } = await setupCinema();
    for (let i = 0; i < 2; i++) f.box.cas({ coll: "title", ek: installationNonce(), device: session.slot,
      hlc: advanceHlcLocal(null, f.clock.now, session.slot), deleted: false, expectedRev: 0, ct: "AA" });
    const phone = await f.app("mobile");
    const viewer = await phone.client.redeem((await host.client.quickLogin(session)).ticket);
    const sendRaw = async (path: string, grant: DeviceGrant, inst: FixtureApp["installation"], challenge: string) => {
      const headers = new Headers({
        "X-Mediary-Client-Proof": inst.clientProof,
        "X-Mediary-Challenge": challenge,
        Authorization: "Bearer " + grant.deviceSessionToken,
        "X-Mediary-Account": grant.accountId,
        "X-Mediary-Device": grant.slot,
        "X-Mediary-Incarnation": grant.incarnation,
        "X-Mediary-Host-Epoch": String(grant.hostEpoch),
        "X-Mediary-Digest": await (await import("../src/sync/index.js")).sha256Hex(""),
      });
      const { cinemaProofFields, resolveSyncOrigin, signInstallation } = await import("../src/sync/index.js");
      const origin = resolveSyncOrigin("sync-test");
      headers.set("X-Mediary-Signature", await signInstallation(inst, origin, ...await cinemaProofFields("GET", path, headers)));
      return f.transport(origin + path, { headers, redirect: "error", credentials: "omit" });
    };
    const nonce = installationNonce();
    const first = await new MediarySyncV2Client({
      installation: host.installation, surface: "desktop", audience: "sync-test",
      publicKeys: f.publicKeys, transport: (url, init) => {
        const headers = new Headers(init?.headers);
        if (String(url).includes("/changes?")) headers.set("X-Mediary-Next-Nonce", nonce);
        return f.transport(url, { ...init, headers });
      },
    }).data(session).changes(0, 1);
    const continuation = first.nextChallenge!;
    expect((await sendRaw("/v2/status", session, host.installation, continuation)).status).toBe(401);
    expect((await sendRaw("/v2/changes?since=1&limit=1", viewer, host.installation, continuation)).status).toBe(401);
    expect((await sendRaw("/v2/changes?since=1&limit=1", session, host.installation, continuation)).status).toBe(200);
  });

  it("isolates cached challenges by data client and spends them before concurrent calls can race", async () => {
    const { f, host, session } = await setupCinema();
    for (let i = 0; i < 2; i++) f.box.cas({ coll: "title", ek: installationNonce(), device: session.slot,
      hlc: advanceHlcLocal(null, f.clock.now, session.slot), deleted: false, expectedRev: 0, ct: "AA" });
    const data = host.client.data(session);
    await data.changes(0, 1);
    const start = f.routes.length;
    await data.status();
    await host.client.data(session).changes(1, 1);
    const both = await Promise.all([data.changes(1, 1), data.changes(1, 1)]);
    expect(both.map(p => p.nextSeq)).toEqual([2, 2]);
    expect(f.routes.slice(start).filter(path => path === "POST /v2/devices/challenge")).toHaveLength(3);
  });

  it("measures an encrypted 4,584-row pull with legacy paging, large pages and mobile filtering", async () => {
    const { f, host, session } = await setupCinema("nas");
    const phone = await f.app("mobile");
    const viewer = await phone.client.redeem((await host.client.quickLogin(session)).ticket);
    const total = 4584, rtt = Number(process.env.MEDIARY_TEST_PULL_RTT_MS ?? 0);
    for (let start = 0; start < total; start += 64) {
      const slice = await Promise.all(Array.from({ length: Math.min(64, total - start) }, (_, offset) => {
        const i = start + offset;
        return cinemaRecord(session.keys, i < 4500 && i % 5 === 0 ? "memory" : "title", {
          logicalKey: "movie:" + i, deviceId: session.slot, hlc: advanceHlcLocal(null, f.clock.now + i, session.slot),
          payload: { id: i, title: "模拟影片", text: "x".repeat(347) }, deleted: false,
        });
      }));
      for (const row of slice) f.box.cas(row);
    }
    expect(f.box.records.size).toBe(total);
    // Hold crypto and storage constant here. Model the previous wire contract
    // with an unfiltered seat and no continuation negotiation.
    const measure = async (mode: "legacy" | "full" | "mobile") => {
      const mobile = mode === "mobile", legacy = mode === "legacy";
      const grant = mobile ? viewer : session;
      const client = new MediarySyncV2Client({ surface: mobile ? "mobile" : "nas", installation: (mobile ? phone : host).installation,
        audience: "sync-test", publicKeys: f.publicKeys, transport: async (url, init) => {
          const headers = new Headers(init?.headers);
          if (legacy) headers.delete("X-Mediary-Next-Nonce");
          if (rtt) await new Promise(resolve => setTimeout(resolve, rtt));
          return f.transport(url, { ...init, headers });
        } }).data(grant);
      const adapter = new EnvelopeReplicaAdapter({ store: createMemoryReplicaStore(), deviceId: grant.slot });
      const start = f.routes.length, at = performance.now();
      const result = await runSyncCycle({ client, keys: grant.keys, adapter, deviceId: grant.slot, pageSize: legacy ? 16 : SYNC_READ_PAGE_LIMIT });
      const elapsed = Math.round(performance.now() - at);
      const routes = f.routes.slice(start);
      const changes = routes.filter(path => path === "GET /v2/changes").length;
      const challenges = routes.filter(path => path === "POST /v2/devices/challenge").length;
      expect(result).toMatchObject({ cursor: total, pulled: mobile ? 3684 : total, pushed: 0, remainingConflicts: 0, skippedOversized: 0 });
      expect((await adapter.loadCheckpoint()).cursor).toBe(total);
      expect((await adapter.getLocalRecord("memory", "movie:0")) === null).toBe(mobile);
      expect((await adapter.getLocalRecord("title", "movie:4583"))?.envelope.payload?.id).toBe(4583);
      expect(routes.length).toBe(changes + challenges);
      if (rtt) console.info({ mode, rtt, changes, challenges, elapsed });
      return { changes, challenges };
    };
    expect(await measure("legacy")).toEqual({ changes: 287, challenges: 287 });
    expect(await measure("full")).toEqual({ changes: 10, challenges: 1 });
    expect(await measure("mobile")).toEqual({ changes: 8, challenges: 1 });
  }, 300_000);

  it.each(["mobile", "desktop"] as const)("gives a %s scanner the same sliding control session as an email login, without merge consent", async kind => {
    const { f, host, session } = await setupCinema("nas");
    const { client } = await f.app(kind);
    const { ticket } = await host.client.quickLogin(session);
    const grant = await client.redeem(ticket);
    const day = 86_400_000;
    expect(grant.account).toMatchObject({ email: address, surface: kind, accountState: "active",
      sessionExpiresAt: f.clock.now + 30 * day, sessionToken: expect.stringMatching(/^ms2_[\w-]{43}$/),
      rights: { mayBill: kind === "desktop", mayRequestOwnDeletion: true },
      cinema: { accountId: grant.accountId, incarnation: grant.incarnation, ownerSlot: session.slot } });
    expect(f.devices.get(grant.slot)?.ownerVerified).toBe(true);
    const title = await cinemaRecord(grant.keys, "title", { logicalKey: "movie:77", deviceId: grant.slot,
      hlc: advanceHlcLocal(null, f.clock.now, grant.slot), deleted: false, payload: { title: "Unconfirmed" } });
    await expect(client.data(grant).pushBatch([title])).rejects.toMatchObject({ status: 403 });
    await expect(client.data(grant).putBlob(installationNonce(), Uint8Array.of(1))).rejects.toMatchObject({ status: 403 });
    await expect(client.quickLogin(grant)).rejects.toMatchObject({ status: 403 });
    await expect(client.remove(grant, session.slot)).rejects.toMatchObject({ status: 403 });
    const other = await f.app(kind), email = await other.login();
    f.advance(day);
    for (const [app, account] of [[client, grant.account!], [other.client, email]] as const) {
      await expect(app.me(account)).resolves.toMatchObject({ email: address, surface: kind,
        rights: grant.account!.rights, sessionExpiresAt: f.clock.now + 30 * day });
    }
    await client.logout(grant.account!);
    await expect(client.me(grant.account!)).rejects.toMatchObject({ status: 401 });
    expect(f.devices.has(grant.slot)).toBe(false);
  });

  it.each(["mobile", "nas", "desktop"] as const)("ignores malformed trial metadata and keeps %s compatible with old control replies", async surface => {
    const f = await cinemaFixture();
    cleanups.push(f.close);
    const { installation } = await f.app(surface);
    let field: unknown = f.clock.now + 86_400_000;
    const client = new MediarySyncV2Client({ installation, surface, audience: "sync-test", publicKeys: f.publicKeys,
      transport: async (url, init) => {
        const response = await f.transport(url, init);
        if (!response.ok || !/\/(otp\/verify|me)$/.test(String(url))) return response;
        return Response.json({ ...await response.json(), trialEndsAt: field });
      } });
    const sent = await client.sendOtp("login", address);
    const account = await client.verifyOtp("login", sent, fixtureCode(f));
    expect(account.trialEndsAt).toBe(surface === "mobile" ? undefined : field);
    for (field of [undefined, null, "7", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const me = await client.me(account);
      expect(me).not.toHaveProperty("trialEndsAt");
      expect(me.sessionToken).toBe(account.sessionToken);
    }
  });

  it("rejects a malformed or mismatched control account even when the device lease is valid", async () => {
    const { f, host, session } = await setupCinema();
    const phone = await f.app("mobile");
    const grant = await phone.client.redeem((await host.client.quickLogin(session)).ticket);
    const account = grant.account!;
    let supplied: unknown;
    const client = new MediarySyncV2Client({ installation: phone.installation, surface: "mobile", audience: "sync-test",
      publicKeys: f.publicKeys, transport: async (url, init) => {
        const response = await f.transport(url, init);
        if (!String(url).endsWith("/devices/refresh")) return response;
        const wire = await response.json() as DeviceGrant;
        return Response.json({ ...wire, account: supplied });
      } });
    for (const patch of [
      { surface: "desktop" }, { sessionToken: "" }, { sessionToken: grant.deviceSessionToken }, { email: "" },
      { accountState: "unknown" }, { accountState: null }, { serverTime: -1 }, { serverTime: 1.5 },
      { sessionExpiresAt: f.clock.now }, { sessionExpiresAt: "later" }, { sessionExpiresAt: f.clock.now + 31 * 86_400_000 },
      { passEnd: f.state.passEnd + 1 }, { revision: -1 }, { actionChallenge: "" }, { purgeAt: 1 },
      { rights: undefined }, { rights: { mayRequestOwnDeletion: true, mayBill: "false" } },
      { rights: { mayRequestOwnDeletion: false, mayBill: false } }, { cinema: null },
      ...[{ accountId: "other" }, { incarnation: "other" }, { hostEpoch: 100 }, { ownerSlot: "other" }, { ready: false }]
        .map(change => ({ cinema: { ...account.cinema, ...change } })),
    ]) {
      supplied = { ...account, ...patch };
      await expect(client.refresh(grant)).rejects.toThrow("Invalid cinema response");
    }
    supplied = null;
    await expect(client.refresh(grant)).rejects.toThrow("Invalid cinema response");
    supplied = undefined;
    expect(await client.refresh(grant)).not.toHaveProperty("account");
  });

  it("rotates both QR bearers on a same-install retry and cannot recover a removed seat", async () => {
    const { f, host, owner, session } = await setupCinema();
    const { client } = await f.app("mobile");
    const { ticket } = await host.client.quickLogin(session);
    const first = await client.redeem(ticket);
    f.advance(2_000);
    const second = await client.redeem(ticket);
    expect(second.slot).toBe(first.slot);
    expect(first.deviceSessionToken !== second.deviceSessionToken).toBe(true);
    expect(first.account!.sessionToken !== second.account!.sessionToken).toBe(true);
    await expect(client.me(first.account!)).rejects.toMatchObject({ status: 401 });
    await expect(client.data(first).status()).rejects.toMatchObject({ status: 401 });
    await expect(client.me(second.account!)).resolves.toMatchObject({ email: address });
    await host.client.remove(owner, second.slot);
    await expect(client.me(second.account!)).rejects.toMatchObject({ status: 401 });
    await expect(client.redeem(ticket)).rejects.toMatchObject({ status: 410 });
  });

  it("#1 allows replaceHost and NAS switch handover at 5/5 seats without evicting the old host on failure", async () => {
    // Case A: desktop host at full capacity; non-replace switch fails and leaves old host untouched.
    const desk = await setupCinema("desktop");
    await fillSeats(desk.f, { client: desk.host.client, session: desk.session });
    const newcomer = await desk.f.app("desktop");
    const newcomerAccount = await newcomer.login();
    const staleIntent = await newcomer.client.verifyOtp(
      "switch_host",
      await newcomer.client.sendOtp("switch_host", newcomerAccount),
      fixtureCode(desk.f),
      newcomerAccount,
    );
    await expect(newcomer.client.switchHost(newcomerAccount, staleIntent, desk.session, { prepared: true }))
      .rejects.toMatchObject({ status: 409, code: "device_limit_reached" });
    expect(desk.f.devices.size).toBe(MAX_GROUP_DEVICES);
    expect(desk.f.devices.get(desk.session.slot)?.role).toBe("host");

    // Failed stale switch must also leave old host untouched when replaceHost is true.
    const intent2 = await newcomer.client.verifyOtp(
      "switch_host",
      await newcomer.client.sendOtp("switch_host", newcomerAccount),
      fixtureCode(desk.f),
      newcomerAccount,
    );
    await expect(
      newcomer.client.switchHost(
        newcomerAccount,
        intent2,
        { ...desk.session, hostEpoch: desk.session.hostEpoch + 1 },
        { prepared: true, replaceHost: true },
      ),
    ).rejects.toMatchObject({ status: 409, code: "assignment_changed" });
    expect(desk.f.devices.size).toBe(MAX_GROUP_DEVICES);
    expect(desk.f.devices.get(desk.session.slot)?.role).toBe("host");

    // Valid replaceHost at 5/5 frees the old desktop host seat atomically.
    const promoted = await newcomer.client.switchHost(newcomerAccount, intent2, desk.session, { prepared: true, replaceHost: true });
    expect(promoted.role).toBe("host");
    expect(desk.f.devices.size).toBe(MAX_GROUP_DEVICES);
    expect(desk.f.devices.has(desk.session.slot)).toBe(false);
    expect(desk.f.devices.get(promoted.slot)?.role).toBe("host");

    // Case B: NAS host at full capacity; handover frees old NAS slot even without replaceHost.
    const nas = await setupCinema("nas");
    await fillSeats(nas.f, { client: nas.host.client, session: nas.session });
    const nasNext = await nas.f.app("nas");
    const nasAccount = await nasNext.login();
    const nasIntent = await nasNext.client.verifyOtp(
      "switch_host",
      await nasNext.client.sendOtp("switch_host", nasAccount),
      fixtureCode(nas.f),
      nasAccount,
    );
    const nasPromoted = await nasNext.client.switchHost(nasAccount, nasIntent, nas.session, { prepared: true });
    expect(nasPromoted.role).toBe("host");
    expect(nas.f.devices.size).toBe(MAX_GROUP_DEVICES);
    expect(nas.f.devices.has(nas.session.slot)).toBe(false);
    expect(nas.f.devices.get(nasPromoted.slot)?.role).toBe("host");
  });

  it("#2 stores OTP expiresAt (10 min) and rejects expired challenges with 410 otp_expired", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    const client = (await f.app("desktop")).client;
    const sent = await client.sendOtp("login", address);
    expect(sent.expiresAt).toBe(f.clock.now + 10 * 60_000);
    f.advance(10 * 60_000);
    await expect(client.verifyOtp("login", sent, fixtureCode(f)))
      .rejects.toMatchObject({ status: 410, code: "otp_expired" });

    // Even after a later request, retrying the deleted expired challenge still fails.
    await expect(client.verifyOtp("login", sent, fixtureCode(f)))
      .rejects.toMatchObject({ status: 400, code: "invalid_code" });

    // Just before 10 min still succeeds.
    const fresh = await client.sendOtp("login", address);
    f.advance(10 * 60_000 - 1);
    const account = await client.verifyOtp("login", fresh, fixtureCode(f));
    expect(account.email).toBe(address);
  });

  it("#3 preserves since cursor when since exceeds mailbox head on an empty changes page", async () => {
    const box = new MemoryMailbox();
    expect(box.page(new URLSearchParams({ since: "42", limit: "10" }))).toEqual({
      changes: [],
      nextSeq: 42,
      hasMore: false,
    });

    const { host, session } = await setupCinema();
    const row = await cinemaRecord(session.keys, "title", {
      logicalKey: "movie:1",
      deviceId: session.slot,
      hlc: advanceHlcLocal(null, Date.now(), session.slot),
      deleted: false,
      payload: { ok: true },
    });
    expect((await host.client.data(session).pushBatch([row])).results[0]).toMatchObject({ ok: true, seq: 1 });
    const page = await host.client.data(session).changes(99, 10);
    expect(page).toMatchObject({ changes: [], nextSeq: 99, hasMore: false });
  });

  it("#4 reissues a grant when the original host retries start after a lost response, returning existing only to other installations", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    const host = await f.app("desktop");
    const owner = await host.login();
    f.pay();
    const first = await host.client.start(owner, { sharingVersion: 1, library: "local" });
    if ("existing" in first) throw new Error("Expected initial grant");
    expect(first.ready).toBe(false);

    // Retry from the same installation reissues a usable grant.
    const retried = await host.client.start(owner, { sharingVersion: 1, library: "local" });
    if ("existing" in retried) throw new Error("Expected reissued grant for original host");
    expect(retried.slot).toBe(first.slot);
    expect(retried.incarnation).toBe(first.incarnation);
    await expect(host.client.ready(retried)).resolves.toMatchObject({ readyAt: f.clock.now });

    // Another installation of the same owner receives existing: true.
    const other = await f.app("desktop");
    const otherOwner = await other.login();
    const existing = await other.client.start(otherOwner, { sharingVersion: 1, library: "local" });
    expect(existing).toMatchObject({ existing: true, ownerSlot: first.slot, ready: true });
  });

  it("#5 rejects removing the active host slot with 409 release_host_first without creating a dangling ownerSlot", async () => {
    const { f, host, owner, session } = await setupCinema();
    const [viewer] = await fillSeats(f, { client: host.client, session });
    await expect(host.client.remove(owner, session.slot))
      .rejects.toMatchObject({ status: 409, code: "release_host_first" });
    await expect(host.client.remove(session, session.slot))
      .rejects.toMatchObject({ status: 409, code: "release_host_first" });
    expect(f.devices.has(session.slot)).toBe(true);
    expect(f.devices.get(session.slot)?.role).toBe("host");

    // Removing a non-host seat still succeeds.
    await expect(host.client.remove(owner, viewer!.grant.slot)).resolves.toEqual({ evicted: true });
    expect(f.devices.has(viewer!.grant.slot)).toBe(false);
  });

  it("#6 enforces coll=lease, sender ownership, and expectedRev=0 on data().request()", async () => {
    const { f, host, session } = await setupCinema();
    const [viewer] = await fillSeats(f, { client: host.client, session });
    const viewerData = viewer!.app.client.data(viewer!.grant);
    const now = f.clock.now;

    // Cannot write arbitrary collections via /v2/requests.
    const wrongColl = await cinemaRecord(viewer!.grant.keys, "title", {
      logicalKey: "movie:603",
      deviceId: viewer!.grant.slot,
      hlc: advanceHlcLocal(null, now, viewer!.grant.slot),
      deleted: false,
      payload: { forged: true },
    });
    await expect(viewerData.request(wrongColl)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    const hostWrongColl = await cinemaRecord(session.keys, "title", {
      logicalKey: "movie:603",
      deviceId: session.slot,
      hlc: advanceHlcLocal(null, now, session.slot),
      deleted: false,
      payload: { forged: true },
    });
    await expect(host.client.data(session).request(hostWrongColl)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(f.box.records.size).toBe(0);

    // Cannot spoof another device's slot inside the decrypted request.
    const spoofedId = installationNonce();
    const spoofed = await cinemaRecord(viewer!.grant.keys, "lease", {
      logicalKey: cinemaRequestKey(session.slot, spoofedId),
      deviceId: viewer!.grant.slot,
      hlc: advanceHlcLocal(null, now, viewer!.grant.slot),
      deleted: false,
      payload: { v: 1, kind: "request", requestId: spoofedId, requestedBy: session.slot, hostEpoch: session.hostEpoch, order: sampleOrder },
    });
    await expect(viewerData.request(spoofed)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(f.box.records.size).toBe(0);

    // Cannot submit non-zero expectedRev or deleted tombstone.
    const badRev = await cinemaRecord(viewer!.grant.keys, "lease", {
      logicalKey: cinemaRequestKey(viewer!.grant.slot, installationNonce()),
      deviceId: viewer!.grant.slot,
      hlc: advanceHlcLocal(null, now, viewer!.grant.slot),
      deleted: false,
      payload: { v: 1, kind: "request", requestId: installationNonce(), requestedBy: viewer!.grant.slot, hostEpoch: session.hostEpoch, order: sampleOrder },
    }, 1);
    await expect(viewerData.request(badRev)).rejects.toMatchObject({ status: 400, code: "bad_request" });
    const tombstoned = await cinemaRecord(viewer!.grant.keys, "lease", {
      logicalKey: cinemaRequestKey(viewer!.grant.slot, installationNonce()),
      deviceId: viewer!.grant.slot,
      hlc: advanceHlcLocal(null, now, viewer!.grant.slot),
      deleted: true,
      payload: null,
    });
    await expect(viewerData.request(tombstoned)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(f.box.records.size).toBe(0);

    // Legitimate request from viewer succeeds, and retry with same requestId returns 409 conflict.
    const valid = await cinemaRequest(viewer!.grant, sampleOrder, now);
    await expect(viewerData.request(valid)).resolves.toMatchObject({ ok: true, rev: 1, seq: 1 });
    await expect(viewerData.request(valid)).resolves.toMatchObject({ ok: false, conflict: { rev: 1, device: viewer!.grant.slot, deleted: false } });
  });

  it("#7 clears passEnd on delete_account while keeping passEnd on wipe_cinema", async () => {
    // wipe_cinema preserves passEnd.
    const wipe = await setupCinema();
    const paidUntil = wipe.f.state.passEnd;
    const wipeIntent = await wipe.host.client.verifyOtp(
      "wipe_cinema",
      await wipe.host.client.sendOtp("wipe_cinema", wipe.owner),
      fixtureCode(wipe.f),
      wipe.owner,
    );
    await wipe.host.client.wipe(wipe.owner, wipeIntent, wipe.session.incarnation, true);
    wipe.f.flush();
    expect(wipe.f.state.passEnd).toBe(paidUntil);
    const afterWipe = await wipe.host.client.me(wipe.owner);
    expect(afterWipe.accountState).toBe("active");
    expect(afterWipe.passEnd).toBe(paidUntil);

    // delete_account clears passEnd so re-login with the same email cannot reuse it.
    const del = await setupCinema();
    const delIntent = await del.host.client.verifyOtp(
      "delete_account",
      await del.host.client.sendOtp("delete_account", del.owner),
      fixtureCode(del.f),
      del.owner,
    );
    await del.host.client.deleteAccount(del.owner, delIntent);
    del.f.flush();
    expect(del.f.state.passEnd).toBe(0);
    const relogin = await del.host.login();
    expect(relogin.accountState).toBe("inactive");
    expect(relogin.passEnd).toBe(0);
    await expect(del.host.client.start(relogin, { sharingVersion: 1, library: "local" }))
      .rejects.toMatchObject({ status: 402, code: "payment_required" });
  });

  it("#8 overwrites blob bytes and returns new size on host duplicate PUT while rejecting viewer overwrite", async () => {
    const { f, host, session } = await setupCinema();
    const [viewer] = await fillSeats(f, { client: host.client, session });
    const hostData = host.client.data(session);
    const viewerData = viewer!.app.client.data(viewer!.grant);
    const blobId = await deriveBlobId(session.keys.kId, "a".repeat(64));

    const firstBytes = new Uint8Array([1, 2, 3, 4]);
    const secondBytes = new Uint8Array([9, 8, 7, 6, 5, 4, 3]);
    expect(await hostData.putBlob(blobId, firstBytes)).toMatchObject({ ok: true, sizeBytes: 4 });
    expect(await hostData.getBlob(blobId)).toEqual(firstBytes);

    expect(await hostData.putBlob(blobId, secondBytes)).toMatchObject({ ok: true, sizeBytes: 7 });
    expect(await hostData.getBlob(blobId)).toEqual(secondBytes);

    await expect(viewerData.putBlob(blobId, new Uint8Array([0]))).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(await hostData.getBlob(blobId)).toEqual(secondBytes);
  });
});
