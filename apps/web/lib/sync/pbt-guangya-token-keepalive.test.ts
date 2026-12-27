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

  it("B9: proactively refreshes expiring GuangYa JWT via refreshAccessToken without waiting for 401 and pushes bumped epoch", async () => {
    const repo = new InMemoryWorkflowRepository();
    const wakeProgressSync = vi.fn();
    Object.assign(repo, {
      [managedSession]: {
        attached: true,
        role: "host",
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
