import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as accountId,
  GuangYaAuthError,
  GuangYaClient,
  InMemoryWorkflowRepository,
  type ConnectedStorage,
} from "@media-track/workflow";
import { managedSession } from "./v2-access";
import { DRIVE_MODES_KEY, exportDrive, receiveDriveCredential } from "./drive-policy";
import { keepaliveRotatingDriveTokens, parseJwtExpMs } from "../workflow-runtime";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fakeJwt(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ sub: "gy_u1", exp: expSeconds })).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeGuangYaDrive(overrides?: Partial<ConnectedStorage>): ConnectedStorage {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    id: "cs_gy_1",
    accountId,
    provider: "guangya",
    providerUid: "gy_u1",
    label: "光鸭云盘",
    payload: {
      accessToken: fakeJwt(nowSec + 60),
      refreshToken: "rt_old",
      deviceId: "dev_pinned_32hex",
      meta: { credentialEpoch: 3 },
    },
    status: "active",
    rootCid: "",
    moviesCid: "m1",
    tvCid: "t1",
    animeCid: "a1",
    createdAt: "2026-12-26T00:00:00.000Z",
    frozenAt: null,
    frozenReason: null,
    ...overrides,
  };
}

describe("R6.11 GuangYa host token rotation sync push & keepalive", () => {
  it("refreshes expiring GuangYa token, preserves deviceId, bumps credentialEpoch, wakes sync, and propagates to viewer", async () => {
    const repo = new InMemoryWorkflowRepository();
    const wakeProgressSync = vi.fn();
    Object.assign(repo, {
      [managedSession]: {
        attached: true,
        role: "host",
        start: async () => {},
        decision: async () => ({ access: { view: "cinema" } }),
        duringCredentialRotation: async (work: () => Promise<unknown>) => work(),
        holdCredentialHandoff: () => () => {},
        signal: new AbortController().signal,
        wakeProgressSync,
      },
    });
    const drive = makeGuangYaDrive();
    await repo.upsertConnectedStorage(drive);
    const nowMs = Date.now();
    const expMs = parseJwtExpMs(String((drive.payload as Record<string, unknown>).accessToken));
    expect(expMs).not.toBeNull();

    const newAccess = fakeJwt(Math.floor(nowMs / 1000) + 7200);
    const outcomes = await keepaliveRotatingDriveTokens(accountId, {
      nowMs,
      repository: repo,
      probe: async (_d, _cred, onRefresh) => {
        // Deliberately omit deviceId to confirm host preserves pinned deviceId.
        await onRefresh({ accessToken: newAccess, refreshToken: "rt_new" });
      },
    });
    expect(outcomes).toEqual([{ storageId: "cs_gy_1", provider: "guangya", outcome: "ok" }]);
    expect(wakeProgressSync).toHaveBeenCalledWith(accountId);

    const updated = (await repo.listConnectedStorages(accountId))[0]!;
    expect(updated.payload).toMatchObject({
      accessToken: newAccess,
      refreshToken: "rt_new",
      deviceId: "dev_pinned_32hex",
      meta: { credentialEpoch: 4 },
    });

    // Verify Sync drive payload carries updated token, pinned deviceId, and bumped credentialEpoch to viewer.
    const exported = exportDrive({
      id: updated.id,
      provider: updated.provider,
      provider_uid: updated.providerUid,
      label: updated.label,
      created_at: updated.createdAt,
      root_cid: updated.rootCid,
      movies_cid: updated.moviesCid,
      tv_cid: updated.tvCid,
      anime_cid: updated.animeCid,
      payload: updated.payload,
      status: updated.status,
    }, {})!;
    expect(exported.credentialEpoch).toBe(4);
    const received = receiveDriveCredential("guangya", exported, {
      status: "active",
      payload: drive.payload,
    });
    expect(received?.payload).toMatchObject({
      accessToken: newAccess,
      refreshToken: "rt_new",
      deviceId: "dev_pinned_32hex",
      meta: { credentialEpoch: 4 },
    });
  });

  it("never freezes on transient error, freezes only on genuine auth failure, and skips local_override drives", async () => {
    const repo = new InMemoryWorkflowRepository();
    const drive = makeGuangYaDrive({ id: "cs_gy_transient" });
    await repo.upsertConnectedStorage(drive);
    const onFreeze = vi.fn(async () => true);

    const resTransient = await keepaliveRotatingDriveTokens(accountId, {
      force: true,
      repository: repo,
      onFreeze,
      probe: async () => { throw new Error("network timeout"); },
    });
    expect(resTransient).toEqual([{ storageId: "cs_gy_transient", provider: "guangya", outcome: "transient" }]);
    expect(onFreeze).not.toHaveBeenCalled();

    const resAuth = await keepaliveRotatingDriveTokens(accountId, {
      force: true,
      repository: repo,
      onFreeze,
      probe: async () => { throw new GuangYaAuthError("GUANGYA_REFRESH_FAILED: invalid_grant"); },
    });
    expect(resAuth).toEqual([{ storageId: "cs_gy_transient", provider: "guangya", outcome: "frozen" }]);
    expect(onFreeze).toHaveBeenCalledWith("cs_gy_transient", "网盘登录已失效", 3, accountId);

    // local_override drive is skipped by host keepalive.
    await repo.setAccountSetting(accountId, DRIVE_MODES_KEY, JSON.stringify({ cs_gy_transient: "local_override" }));
    const resSkipped = await keepaliveRotatingDriveTokens(accountId, {
      force: true,
      repository: repo,
      onFreeze,
      probe: async () => { throw new Error("should not be called"); },
    });
    expect(resSkipped).toEqual([{ storageId: "cs_gy_transient", provider: "guangya", outcome: "skipped" }]);
  });

  it("skips persistence/freeze on aborted partition, backs off inside expiry window, and does not report frozen when onFreeze returns false", async () => {
    const repo = new InMemoryWorkflowRepository();
    const ac = new AbortController();
    const wakeProgressSync = vi.fn();
    Object.assign(repo, {
      [managedSession]: {
        attached: true,
        role: "host",
        start: async () => {},
        decision: async () => ({ access: { view: "cinema" } }),
        duringCredentialRotation: async (work: () => Promise<unknown>) => work(),
        holdCredentialHandoff: () => () => {},
        signal: ac.signal,
        wakeProgressSync,
      },
    });
    const drive = makeGuangYaDrive({ id: "cs_gy_backoff" });
    await repo.upsertConnectedStorage(drive);
    const nowMs = Date.now();
    const probe = vi.fn(async () => {});

    // First expiring tick calls probe once; second tick 15s later skips (no 15s hammering!).
    await keepaliveRotatingDriveTokens(accountId, { nowMs, repository: repo, probe });
    await keepaliveRotatingDriveTokens(accountId, { nowMs: nowMs + 15_000, repository: repo, probe });
    expect(probe).toHaveBeenCalledTimes(1);

    // onFreeze returning false yields outcome "transient", not "frozen".
    const resNoFreeze = await keepaliveRotatingDriveTokens(accountId, {
      force: true,
      nowMs: nowMs + 30_000,
      repository: repo,
      onFreeze: async () => false,
      probe: async () => { throw new GuangYaAuthError("GUANGYA_REFRESH_FAILED: invalid_grant"); },
    });
    expect(resNoFreeze).toEqual([{ storageId: "cs_gy_backoff", provider: "guangya", outcome: "transient" }]);

    // Aborted partition during probe skips both token persist and freeze.
    const onFreezeAborted = vi.fn(async () => true);
    const upsertSpy = vi.spyOn(repo, "upsertConnectedStorage");
    const resAborted = await keepaliveRotatingDriveTokens(accountId, {
      force: true,
      nowMs: nowMs + 45_000,
      repository: repo,
      onFreeze: onFreezeAborted,
      probe: async (_d, _cred, onRefresh) => {
        ac.abort();
        await onRefresh({ accessToken: fakeJwt(Math.floor(nowMs / 1000) + 9999), refreshToken: "rt_late" });
        throw new GuangYaAuthError("GUANGYA_REFRESH_FAILED: invalid_grant");
      },
    });
    expect(resAborted).toEqual([{ storageId: "cs_gy_backoff", provider: "guangya", outcome: "skipped" }]);
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(onFreezeAborted).not.toHaveBeenCalled();
  });

  it("B9: never throws GuangYaAuthError on 429, 503, 401->429, or 401->503 with valid JSON bodies", async () => {
    const scenarios = [
      [new Response(JSON.stringify({ message: "rate limited" }), { status: 429 })],
      [new Response(JSON.stringify({ message: "service unavailable" }), { status: 503 })],
      [
        new Response(JSON.stringify({ error: "expired" }), { status: 401 }),
        new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 }),
      ],
      [
        new Response(JSON.stringify({ error: "expired" }), { status: 401 }),
        new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }),
      ],
    ];
    for (const queue of scenarios) {
      let i = 0;
      const client = new GuangYaClient({
        accessToken: fakeJwt(Math.floor(Date.now() / 1000) + 60),
        refreshToken: "rt_old",
        deviceId: "dev_pinned_32hex",
        fetchImpl: async () => queue[i++]!,
      });
      const err = await client.validateToken().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(GuangYaAuthError);
    }
  });

  it("B9: clamps transient backoff strictly before JWT expiry so retries never leave an expired gap", async () => {
    const repo = new InMemoryWorkflowRepository();
    const baseMs = Date.now();
    const expSec = Math.floor(baseMs / 1000) + 600; // T = base + 10m
    const expMs = expSec * 1000;
    const drive = makeGuangYaDrive({
      id: "cs_gy_clamp",
      payload: { accessToken: fakeJwt(expSec), refreshToken: "rt_old", deviceId: "dev_pinned_32hex", meta: { credentialEpoch: 1 } },
    });
    await repo.upsertConnectedStorage(drive);
    const onFreeze = vi.fn(async () => true);
    const probe = vi.fn(async () => { throw new Error("GUANGYA_REFRESH_TRANSIENT: status=503"); });

    // Transient 503 at T - 10m, T - 8m, T - 3m: T - 3m backoff (5m) MUST clamp before T (never jump to T + 2m/+7m).
    await keepaliveRotatingDriveTokens(accountId, { nowMs: expMs - 10 * 60_000, repository: repo, onFreeze, probe });
    await keepaliveRotatingDriveTokens(accountId, { nowMs: expMs - 8 * 60_000, repository: repo, onFreeze, probe });
    await keepaliveRotatingDriveTokens(accountId, { nowMs: expMs - 3 * 60_000, repository: repo, onFreeze, probe });
    expect(probe).toHaveBeenCalledTimes(3);
    expect(onFreeze).not.toHaveBeenCalled();

    // Must retry again BEFORE expiry (at T - 1m, strictly < expMs), not stay skipped past T.
    await keepaliveRotatingDriveTokens(accountId, { nowMs: expMs - 60_000, repository: repo, onFreeze, probe });
    expect(probe).toHaveBeenCalledTimes(4);
  });

  it("serializes parallel GuangYa keepalives through persistence of a single-use pair", async () => {
    const repo = new InMemoryWorkflowRepository();
    const drive = makeGuangYaDrive({ id: "cs_gy_parallel" });
    await repo.upsertConnectedStorage(drive);
    const onFreeze = vi.fn(async () => true);
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ access_token: "new", refresh_token: "rotated" }))
      .mockImplementation(async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    try {
      await Promise.all(Array.from({ length: 3 }, () =>
        keepaliveRotatingDriveTokens(accountId, { repository: repo, force: true, onFreeze })));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(onFreeze).not.toHaveBeenCalled();
      expect((await repo.listConnectedStorages(accountId))[0]?.payload).toMatchObject({
        accessToken: "new", refreshToken: "rotated", meta: { credentialEpoch: 4 },
      });
    } finally { fetchSpy.mockRestore(); }
  });

  it("does not claim success or freeze if the GuangYa credential write failed", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage(makeGuangYaDrive({ id: "cs_gy_tx_error" }));
    const onFreeze = vi.fn(async () => true);
    vi.spyOn(repo, "upsertConnectedStorage").mockRejectedValueOnce(new Error("write failed"));
    const outcomes = await keepaliveRotatingDriveTokens(accountId, {
      repository: repo, force: true, onFreeze,
      probe: async (_, __, persist) => persist({ accessToken: "a", refreshToken: "b" }),
    });
    expect(outcomes[0]?.outcome).toBe("transient");
    expect(onFreeze).not.toHaveBeenCalled();
  });

  it.each([Response.json({}), Response.json({ error: "temporarily_unavailable" }, { status: 400 }),
    new Response("busy", { status: 400 })])("does not treat an ambiguous token response as revoked", async reply => {
    const client = new GuangYaClient({ accessToken: "a", refreshToken: "r", fetchImpl: async () => reply });
    const error = await client.refreshAccessToken().catch(e => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GuangYaAuthError);
  });

  it.each([false, true])("retries an unpublished pair without spending another grant (frozen=%s)", async frozen => {
    const repo = new InMemoryWorkflowRepository();
    const release = vi.fn();
    Object.assign(repo, { [managedSession]: {
      attached: true, role: "host", signal: new AbortController().signal,
      start: async () => {}, decision: async () => ({ access: { view: "cinema" } }),
      duringCredentialRotation: async (work: () => Promise<unknown>) => work(),
      holdCredentialHandoff: () => release, wakeProgressSync: vi.fn(),
    } });
    const drive = makeGuangYaDrive({ id: "cs_gy_recover_write" });
    Object.assign(drive.payload as object, { refreshToken: "  rt_old " });
    await repo.upsertConnectedStorage(drive);
    const onFreeze = vi.fn(async () => true);
    const persist = vi.spyOn(repo, "upsertConnectedStorage").mockRejectedValueOnce(new Error("temporarily unavailable"));
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ access_token: "next", refresh_token: "one-use" }))
      .mockImplementation(async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    try {
      const run = () => keepaliveRotatingDriveTokens(accountId, { repository: repo, force: true, onFreeze });
      expect((await run())[0]?.outcome).toBe("transient");
      expect(release).not.toHaveBeenCalled();
      if (frozen) await repo.setConnectedStorageStatus(drive.id, "frozen", "expired", new Date().toISOString());
      expect((await run())[0]?.outcome).toBe("ok");
      expect((await repo.listConnectedStorages(accountId))[0]?.status).toBe(frozen ? "frozen" : "active");
      expect(release).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(2);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(onFreeze).not.toHaveBeenCalled();
      expect((await repo.listConnectedStorages(accountId))[0]?.payload).toMatchObject({
        accessToken: "next", refreshToken: "one-use", meta: { credentialEpoch: 4 },
      });
    } finally { fetchSpy.mockRestore(); }
  });

  it("does not bump an unchanged grant and persists one generated Did when a legacy drive rotates", async () => {
    const repo = new InMemoryWorkflowRepository();
    const access = fakeJwt(Math.floor(Date.now() / 1000) + 60);
    const drive = makeGuangYaDrive({ id: "cs_gy_noop", payload: { accessToken: access, refreshToken: "r1" } });
    await repo.upsertConnectedStorage(drive);
    const persist = vi.spyOn(repo, "upsertConnectedStorage");
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ access_token: access }))
      .mockResolvedValueOnce(Response.json({ access_token: "next", refresh_token: "r2" }));
    try {
      await keepaliveRotatingDriveTokens(accountId, { repository: repo, force: true });
      expect(persist).not.toHaveBeenCalled();
      await keepaliveRotatingDriveTokens(accountId, { repository: repo, force: true });
      expect(persist).toHaveBeenCalledTimes(1);
      expect((await repo.listConnectedStorages(accountId))[0]?.payload).toMatchObject({
        accessToken: "next", refreshToken: "r2", deviceId: expect.stringMatching(/^[a-f0-9]{32}$/i),
      });
    } finally { fetchSpy.mockRestore(); }
  });

  it("retries a stale 401 on the adopted pair without spending the new grant", async () => {
    const held = deferred<Response>();
    const first = deferred<void>();
    let expired = 0;
    const exchange = vi.fn(async (_token: string, _device: string, run: () => Promise<{ accessToken: string; refreshToken: string; deviceId: string }>) => run());
    const client = new GuangYaClient({
      accessToken: "a", refreshToken: "r", rotate: { peer: async () => null, exchange },
      fetchImpl: async (url, init) => {
        if (url.endsWith("/v1/auth/token")) return Response.json({ access_token: "b", refresh_token: "s" });
        if (new Headers(init.headers).get("authorization") === "Bearer b") return Response.json({ sub: "uid" });
        if (++expired === 1) { first.resolve(); return held.promise; }
        return Response.json({}, { status: 401 });
      },
    });
    const late = client.validateToken();
    await first.promise;
    await expect(client.validateToken()).resolves.toBe("uid");
    held.resolve(Response.json({}, { status: 401 }));
    await expect(late).resolves.toBe("uid");
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it("shares the callback-only exchange and delays both retries until the writer completes", async () => {
    const saved = deferred<void>();
    const writing = deferred<void>();
    let exchanges = 0, retries = 0;
    const client = new GuangYaClient({
      accessToken: "a", refreshToken: "r",
      onTokensRefreshed: async () => { writing.resolve(); await saved.promise; },
      fetchImpl: async (url, init) => {
        if (url.endsWith("/v1/auth/token")) {
          exchanges++;
          return Response.json({ access_token: "b", refresh_token: "s" });
        }
        if (new Headers(init.headers).get("authorization") === "Bearer b") {
          retries++;
          return Response.json({ sub: "uid" });
        }
        return Response.json({}, { status: 401 });
      },
    });
    const result = Promise.all([client.validateToken(), client.validateToken()]);
    await writing.promise;
    expect(retries).toBe(0);
    saved.resolve();
    expect(await result).toEqual(["uid", "uid"]);
    expect(exchanges).toBe(1);
  });

  it.each([110, 117, 118])("does not rotate twice for a late GuangYa business challenge %s", async code => {
    const held = deferred<Response>();
    const first = deferred<void>();
    let expired = 0, rotations = 0;
    const client = new GuangYaClient({
      accessToken: "a", refreshToken: "r",
      onTokensRefreshed: () => { rotations++; },
      fetchImpl: async (url, init) => {
        if (url.endsWith("/v1/auth/token")) {
          return Response.json({ access_token: "b" + expired, refresh_token: "s" });
        }
        if (new Headers(init.headers).get("authorization") !== "Bearer a") {
          return Response.json({ data: { totalSpaceSize: 5, usedSpaceSize: 2 } });
        }
        if (++expired === 1) { first.resolve(); return held.promise; }
        return Response.json({ code });
      },
    });
    const late = client.getSpace();
    await first.promise;
    await client.getSpace();
    expired++;
    held.resolve(Response.json({ code }));
    await expect(late).resolves.toMatchObject({ totalBytes: 5 });
    expect(rotations).toBe(1);
  });

  it("retries a callback write without a second exchange", async () => {
    const write = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce(undefined);
    const fetchImpl = vi.fn(async () => Response.json({ access_token: "rotated", refresh_token: "r2" }));
    const client = new GuangYaClient({ accessToken: "a", refreshToken: "r1", onTokensRefreshed: write, fetchImpl });
    await expect(client.refreshAccessToken()).rejects.toThrow("busy");
    await expect(client.refreshAccessToken()).resolves.toMatchObject({ refreshToken: "r2" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("does not rotate or freeze when the nominal host has lost its permit", async () => {
    const repo = new InMemoryWorkflowRepository();
    Object.assign(repo, { [managedSession]: {
      attached: true, role: "host", signal: new AbortController().signal,
      start: async () => {}, decision: async () => ({ access: { view: "locked" } }),
      duringCredentialRotation: async (work: () => Promise<unknown>) => work(),
    } });
    await repo.upsertConnectedStorage(makeGuangYaDrive({ id: "cs_gy_locked" }));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
    const onFreeze = vi.fn(async () => true);
    try {
      await keepaliveRotatingDriveTokens(accountId, { force: true, repository: repo, onFreeze });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(onFreeze).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  });

  it("checks the bearer again when a 200 challenge body arrives after rotation", async () => {
    const parsing = deferred<void>();
    const held = deferred<{ code: number }>();
    let first = true;
    let rotations = 0;
    const client = new GuangYaClient({
      accessToken: "a", refreshToken: "r",
      fetchImpl: async (url, init) => {
        if (url.endsWith("/v1/auth/token")) {
          rotations++;
          return Response.json({ access_token: "b", refresh_token: "s" });
        }
        if (new Headers(init.headers).get("authorization") === "Bearer b") {
          return Response.json({ data: { totalSpaceSize: 5, usedSpaceSize: 2 } });
        }
        if (!first) return Response.json({ code: 110 });
        first = false;
        return { ok: true, status: 200, json: async () => { parsing.resolve(); return held.promise; } };
      },
    });
    const late = client.getSpace();
    await parsing.promise;
    await client.getSpace();
    held.resolve({ code: 110 });
    expect(await late).toMatchObject({ totalBytes: 5 });
    expect(rotations).toBe(1);
  });

  it("coalesces simultaneous challenges through peer adoption", async () => {
    const peer = vi.fn(async () => ({ accessToken: "b", refreshToken: "s", deviceId: "did" }));
    const exchange = vi.fn(async () => { throw new Error("unexpected grant exchange"); });
    const client = new GuangYaClient({ accessToken: "a", refreshToken: "r", deviceId: "did", rotate: { peer, exchange },
      fetchImpl: async (_, init) => new Headers(init.headers).get("authorization") === "Bearer b"
        ? Response.json({ sub: "uid" }) : Response.json({}, { status: 401 }) });
    await expect(Promise.all([client.validateToken(), client.validateToken()])).resolves.toEqual(["uid", "uid"]);
    expect(peer).toHaveBeenCalledTimes(1);
    expect(exchange).not.toHaveBeenCalled();
  });

  it("handles a profile challenge before validating sub and distinguishes a racing peer from a grant", async () => {
    const calls: string[] = [];
    const client = new GuangYaClient({
      accessToken: "a", refreshToken: "r", deviceId: "did",
      rotate: {
        peer: async () => null,
        exchange: async (token, deviceId, run) => {
          calls.push(token);
          if (token === "r") return { accessToken: "b", refreshToken: "s", deviceId, adopted: true };
          return run();
        },
      },
      fetchImpl: async (url, init) => {
        if (url.endsWith("/v1/auth/token")) return Response.json({ access_token: "c", refresh_token: "t" });
        return new Headers(init.headers).get("Authorization") === "Bearer c"
          ? Response.json({ sub: "uid" }) : Response.json({ code: 117 });
      },
    });
    expect(await client.validateToken()).toBe("uid");
    expect(calls).toEqual(["r", "s"]);
  });

  it("retries a standalone unpublished write even when there is no host tick", async () => {
    vi.useFakeTimers();
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage(makeGuangYaDrive({ id: "cs_gy_standalone" }));
    vi.spyOn(repo, "upsertConnectedStorage").mockRejectedValueOnce(new Error("storage busy"));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ access_token: "new", refresh_token: "new-refresh" }));
    try {
      expect((await keepaliveRotatingDriveTokens(accountId, { force: true, repository: repo }))[0]?.outcome).toBe("transient");
      await vi.advanceTimersByTimeAsync(15_001);
      expect((await repo.listConnectedStorages(accountId))[0]?.payload).toMatchObject({
        accessToken: "new", refreshToken: "new-refresh", meta: { credentialEpoch: 4 },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally { fetchSpy.mockRestore(); vi.useRealTimers(); }
  });

  it("B9: proactively refreshes expiring GuangYa JWT via refreshAccessToken without waiting for 401 and pushes bumped epoch", async () => {
    const repo = new InMemoryWorkflowRepository();
    const wakeProgressSync = vi.fn();
    Object.assign(repo, {
      [managedSession]: {
        attached: true,
        role: "host",
        start: async () => {},
        decision: async () => ({ access: { view: "cinema" } }),
        duringCredentialRotation: async (work: () => Promise<unknown>) => work(),
        holdCredentialHandoff: () => () => {},
        signal: new AbortController().signal,
        wakeProgressSync,
      },
    });
    const nowMs = Date.now();
    const expSec = Math.floor(nowMs / 1000) + 180; // T - 3m
    const drive = makeGuangYaDrive({
      id: "cs_gy_proactive",
      payload: {
        accessToken: fakeJwt(expSec),
        refreshToken: "rt_old",
        deviceId: "dev_pinned_32hex",
        meta: { credentialEpoch: 7 },
      },
    });
    await repo.upsertConnectedStorage(drive);
    const rotatedJwt = fakeJwt(Math.floor(nowMs / 1000) + 7200);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: rotatedJwt, refresh_token: "rt_rot" }), { status: 200 }),
    );
    try {
      const outcomes = await keepaliveRotatingDriveTokens(accountId, { nowMs, repository: repo });
      expect(outcomes).toEqual([{ storageId: "cs_gy_proactive", provider: "guangya", outcome: "ok" }]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("/v1/auth/token");
      expect(wakeProgressSync).toHaveBeenCalledWith(accountId);
      const updated = (await repo.listConnectedStorages(accountId))[0]!;
      expect(updated.payload).toMatchObject({
        accessToken: rotatedJwt,
        refreshToken: "rt_rot",
        deviceId: "dev_pinned_32hex",
        meta: { credentialEpoch: 8 },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
