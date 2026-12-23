import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteWorkflowRepository, InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY, type SyncProjection } from "@media-track/workflow";
import { advanceHlcLocal, canonicalJsonStringify, cueQueryKey, MOBILE_ACTIVE_RUNS_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY } from "@media-track/workflow/sync";
import { profileRepository } from "./v2-profile";
import { retainLegacyLibrary } from "./legacy";
import { openPartition, postgresPartitionPoolConfig } from "./v2-database";
import { importLocal, preview } from "./partition";
import { keepReceipt } from "./v2-deletion";
import { CONFIG_KEY, wireHash } from "./projection";
import { RepositorySyncAdapter } from "./repository-adapter";
import { readViewerActivity } from "./viewer-activity";
import { readCinemaModel } from "./access";
import { buildRoster } from "./roster";
import { loadCueSyncTelemetrySection } from "../cue/sync-telemetry";
import type { ManagedCinema } from "./v2";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  vi.restoreAllMocks();
});

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "mediary-ocr-b-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("OCR Batch B regressions (apps/web/lib/sync)", () => {
  it("routes muse:brain:proactive with cue:ws:* and closes ManagedCinema before local repo", async () => {
    const dir = await makeTempDir();
    const local = createSqliteWorkflowRepository({ path: join(dir, "local.sqlite") });
    const partition = new InMemoryWorkflowRepository();
    const order: string[] = [];
    const origClose = local.close.bind(local);
    local.close = async () => {
      order.push("local.close");
      await origClose();
    };
    const fakeService = {
      attached: true,
      role: "host",
      signal: new AbortController().signal,
      start: async () => {},
      maySchedule: async () => true,
      currentRepository: async () => partition,
      close: async () => {
        order.push("service.close");
      },
    } as unknown as ManagedCinema;

    const repo = profileRepository(local, fakeService) as typeof local;
    await repo.setAccountSettingsBatch!("acct_default", [
      { key: "muse:brain:proactive", value: "enabled" },
      { key: "cue:ws:SOUL.md", value: "# soul" },
    ]);
    expect(await partition.getAccountSetting("acct_default", "muse:brain:proactive")).toBe("enabled");
    expect(await partition.getAccountSetting("acct_default", "cue:ws:SOUL.md")).toBe("# soul");
    expect(await local.getAccountSetting("acct_default", "muse:brain:proactive")).toBeNull();

    await repo.close();
    expect(order).toEqual(["service.close", "local.close"]);
  });

  it("retainLegacyLibrary atomically clears legacy sync_state tombstones", async () => {
    const dir = await makeTempDir();
    const repo = createSqliteWorkflowRepository({ path: join(dir, "local.sqlite") });
    cleanups.push(() => repo.close());
    const acct = "acct_default";
    await repo.setAccountSetting(acct, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: true, deviceId: "old" }));
    await repo.upsertSyncStateRecord!({
      accountId: acct, coll: "title", logicalKey: "tv:123", remoteRev: 1,
      localHash: "h1", pushedHash: "h1", envelopeJson: JSON.stringify({ deleted: true }), updatedAt: new Date().toISOString(),
    });
    await retainLegacyLibrary(repo, acct);
    const saved = JSON.parse((await repo.getAccountSetting(acct, SYNC_LOCAL_CONFIG_KEY))!);
    expect(saved).toEqual({ enabled: false, retained: true });
    expect(await repo.listSyncStateRecords!(acct)).toEqual([]);
  });

  it("postgresPartitionPoolConfig enforces target search_path and rejects conflicts", () => {
    const merged = postgresPartitionPoolConfig("postgresql://u:p@localhost:5432/db?options=-c%20statement_timeout%3D5000", "cinema_0123456789abcdef0123456789abcdef");
    expect(merged.options).toBe("-c statement_timeout=5000 -c search_path=cinema_0123456789abcdef0123456789abcdef");
    expect(merged.connectionString).not.toContain("options=");
    expect(() => postgresPartitionPoolConfig("postgresql://u:p@localhost:5432/db?options=-c%20search_path%3Dpublic", "cinema_0123456789abcdef0123456789abcdef")).toThrow();
  });

  it("protectedRepository encrypts setAccountSettingIfAbsent and blocks non-null CAS on secrets", async () => {
    const dir = await makeTempDir();
    const key = randomBytes(32);
    const opened = await openPartition({ dataDir: dir }, "0123456789abcdef0123456789abcdef", key, true);
    cleanups.push(() => opened.close());
    const stored = await opened.repo.setAccountSettingIfAbsent!("acct_default", "discovery:v1:secret:conn1", "secret-val");
    expect(stored).toBe("secret-val");
    expect(await opened.repo.getAccountSetting("acct_default", "discovery:v1:secret:conn1")).toBe("secret-val");
    await expect(
      opened.repo.compareAndSetAccountSetting("acct_default", "discovery:v1:secret:conn1", "old", "new"),
    ).rejects.toThrow("unsupported_sensitive_cas");
  });

  it("preview ignores orphan media_titles without tracked seasons", () => {
    const empty: SyncProjection = {
      connected_storages: [], media_titles: [], tracked_seasons: [], episode_states: [], episode_copies: [],
      playback_progress: [], local_subtitles: [], account_settings: [], muse_spaces: [], agent_memories: [],
      user_memories: [], rejected_resources: [], episode_sources: [], dead_links: [], user_messages: [],
    };
    const localWithOrphan: SyncProjection = {
      ...empty,
      media_titles: [{
        id: "mt_orphan",
        payload: JSON.stringify({ id: "mt_orphan", type: "movie", tmdbId: 999, title: "Orphan", year: 2024 }),
      }],
    };
    const result = preview("acct_default", localWithOrphan, empty, 1);
    expect(result.local).toBe(0);
    expect(result.merged).toBe(0);
  });

  it("importLocal preserves frozen drive state, applies workspace before explicit settings, and merges progress safely", async () => {
    const dir = await makeTempDir();
    const local = createSqliteWorkflowRepository({ path: join(dir, "local.sqlite") });
    const target = createSqliteWorkflowRepository({ path: join(dir, "target.sqlite") });
    cleanups.push(() => local.close(), () => target.close());
    const acct = "acct_default";

    await local.upsertConnectedStorage({
      id: "cs_1", accountId: acct, provider: "pan115", providerUid: "u1", label: "My 115",
      payload: { cookie: "UID=1_1_1" }, rootCid: "0", moviesCid: null, tvCid: null, animeCid: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await local.setConnectedStorageStatus("cs_1", "frozen", "expired", "2026-01-01T00:00:00.000Z");
    await local.setAccountSetting(acct, "quality_preference", "4k");
    await local.setAccountSetting(acct, "cue:ws:MEMORY.md", JSON.stringify({ content: "# Memory\n- 偏好画质：1080p\n" }));
    const localSnap = await local.readSyncProjection!(acct);
    await target.setAccountSetting(acct, CONFIG_KEY, JSON.stringify({ enabled: true, cursor: 0 }));

    await importLocal({
      local: localSnap, repo: target, accountId: acct, device: "dev_a", now: Date.now(),
      dataDir: dir, directory: dir, modes: { cs_1: "synced" }, start: true, revision: "rev1",
    });
    const drives = await target.listConnectedStorages(acct);
    expect(drives[0]?.status).toBe("frozen");
    expect(drives[0]?.frozenReason).toBe("expired");
    expect(await target.getAccountSetting(acct, "quality_preference")).toBe("4k");

    // preserveHost progress merge keeps playCount=3 & played=true when incoming newer timestamp has playCount=0, played=false, no resetAt
    await target.upsertPlaybackProgress({
      accountId: acct, tmdbId: 100, mediaType: "movie", seasonNumber: 1, episodeNumber: 1,
      positionTicks: 0, durationTicks: 36000000000, played: true, playCount: 3, lastPlayedAt: "2026-01-01T00:00:00.000Z",
    });
    await local.upsertPlaybackProgress({
      accountId: acct, tmdbId: 100, mediaType: "movie", seasonNumber: 1, episodeNumber: 1,
      positionTicks: 1000000, durationTicks: 36000000000, played: false, playCount: 0, lastPlayedAt: "2026-01-02T00:00:00.000Z",
    });
    const hostWork = await local.readSyncProjection!(acct);
    await importLocal({
      local: hostWork, repo: target, accountId: acct, device: "dev_a", now: Date.parse("2026-01-02T00:00:00.000Z"),
      dataDir: dir, directory: dir, modes: { cs_1: "synced" }, start: false, revision: "rev2", preserveHost: true,
    });
    const mergedProgress = await target.getPlaybackProgress!({
      accountId: acct, tmdbId: 100, mediaType: "movie", seasonNumber: 1, episodeNumber: 1,
    });
    expect(mergedProgress?.playCount).toBe(3);
    expect(mergedProgress?.played).toBe(true);
  });

  it("keepReceipt destroys the created key when CAS fails", async () => {
    const local = new InMemoryWorkflowRepository();
    const calls: string[] = [];
    const created: string[] = [];
    const destroyed: string[] = [];
    const keys = async (op: "create" | "get" | "destroy", id: string) => {
      calls.push(op);
      if (op === "create") {
        created.push(id);
        return randomBytes(32);
      }
      if (op === "destroy") destroyed.push(id);
      return Buffer.alloc(0);
    };
    const origCas = local.compareAndSetAccountSetting.bind(local);
    local.compareAndSetAccountSetting = async () => false;
    await expect(keepReceipt({ local, profile: "acct_default", keys }, "rcpt_1")).rejects.toThrow("local_changed");
    local.compareAndSetAccountSetting = origCas;
    expect(created).toHaveLength(1);
    expect(destroyed).toEqual(created);
  });

  it("RepositorySyncAdapter publishes single-author resolved snapshot for shorter-duration personal progress", async () => {
    const dir = await makeTempDir();
    const repo = createSqliteWorkflowRepository({ path: join(dir, "sync.sqlite") });
    cleanups.push(() => repo.close());
    const acct = "acct_default";
    const dev = "d".repeat(43);
    await repo.setAccountSetting(acct, CONFIG_KEY, JSON.stringify({ enabled: true, vaultId: "v1", configGeneration: 1, cursor: 0 }));
    await repo.upsertPlaybackProgress({
      accountId: acct, tmdbId: 42, mediaType: "movie", seasonNumber: 1, episodeNumber: 1,
      positionTicks: 10000000, durationTicks: 72000000000, played: false, playCount: 0, lastPlayedAt: "2026-01-01T00:00:00.000Z",
    });
    const adapter1 = new RepositorySyncAdapter(repo, acct, dev, {
      rootDir: dir, vaultId: "v1", configGeneration: 1,
      managed: { role: "viewer", now: () => 1_700_000_000_000 },
    });
    await adapter1.loadCheckpoint();
    await repo.upsertPlaybackProgress({
      accountId: acct, tmdbId: 42, mediaType: "movie", seasonNumber: 1, episodeNumber: 1,
      positionTicks: 50000000, durationTicks: 36000000000, played: false, playCount: 0, lastPlayedAt: "2026-01-01T01:00:00.000Z",
    });
    const adapter2 = new RepositorySyncAdapter(repo, acct, dev, {
      rootDir: dir, vaultId: "v1", configGeneration: 1,
      managed: { role: "viewer", now: () => 1_700_000_001_000 },
    });
    await adapter2.loadCheckpoint();
    const dirty = await adapter2.listDirtyRecords();
    const progress = dirty.find(d => d.coll === "progress" && d.envelope.logicalKey.includes("movie:42"));
    expect(progress).toBeTruthy();
    expect(progress?.envelope.mergeState).toBeUndefined();
    expect((progress?.envelope.payload as { durationTicks: string }).durationTicks).toBe("36000000000");
  });

  it("viewer-activity does not let an earlier acquired notice mask a later failed run", async () => {
    const repo = new InMemoryWorkflowRepository();
    const acct = "acct_default";
    await repo.setAccountSetting(acct, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({
      enabled: true, managed: true, deviceId: "viewer1", cinema: { hostId: "host1", standbyIds: [], times: [], rev: 1 },
    }));
    const putSetting = async (logicalKey: string, payload: unknown) => {
      const envelopeJson = canonicalJsonStringify({
        logicalKey, deviceId: "host1", hlc: advanceHlcLocal(null, Date.now(), "host1"), deleted: false, payload,
      });
      const hash = wireHash(envelopeJson);
      await repo.upsertSyncStateRecord!({
        accountId: acct, coll: "setting", logicalKey, remoteRev: 1, localHash: hash, pushedHash: hash,
        envelopeJson, updatedAt: new Date().toISOString(),
      });
    };
    await putSetting(MOBILE_FEED_DIGEST_SETTING_KEY, {
      value: JSON.stringify({
        v: 1, updatedAt: "2026-01-01T00:05:00.000Z",
        landed: [{ id: "l1", titleKey: "tv:77", tmdbId: 77, mediaType: "tv", title: "Show", seasonNumber: 1, posterPath: null,
          createdAt: "2026-01-01T00:05:00.000Z", driveLabels: ["115"], sizeLabel: "1 GB" }],
        attention: [],
      }),
    });
    await putSetting(MOBILE_ACTIVE_RUNS_SETTING_KEY, {
      value: JSON.stringify({
        v: 1, updatedAt: "2026-01-01T00:10:00.000Z",
        runs: [{
          runId: "r1", driveKey: null, driveLabel: null, titleKey: "tv:77", tmdbId: 77, mediaType: "tv", title: "Show", seasonNumber: 1, posterPath: null,
          kind: "acquire", status: "failed", phase: "failed", phaseLabel: "失败", percent: 50,
          startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:10:00.000Z",
        }],
      }),
    });
    const activity = await readViewerActivity(repo, acct);
    expect(activity?.recentCompleted.some(item => item.status === "failed")).toBe(true);
  });

  it("readCinemaModel returns null when config JSON parses to null", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.setAccountSetting("acct_default", SYNC_LOCAL_CONFIG_KEY, "null");
    expect(await readCinemaModel("acct_default", repo)).toBeNull();
  });

  it("buildRoster keeps holdsPatrol false for unconfirmed remote online host", () => {
    const now = Date.now();
    const { roster } = buildRoster({
      scope: "s1", revision: 1, surface: "desktop", phase: "mounted", enabled: true, localLabel: "Me",
      role: "viewer", epoch: 1, access: { view: "cinema", role: "viewer", epoch: 1, until: now + 60_000 },
      online: true, observedAt: now, serverNow: now, lastSuccessAt: now, passEnd: now + 86_400_000,
      mayBill: false, mayRequestOwnDeletion: false, mayDispatch: true, mayRunCinemaJobs: false, needsEmail: false,
      hasCinema: true, hasLocalLibrary: false, hasLocalDrives: false, draining: false, deletionPending: false,
      devices: [
        { slot: "host_1", role: "host", kind: "nas", self: false, lastSeenAt: now },
        { slot: "self_1", role: "viewer", kind: "desktop", self: true, lastSeenAt: now },
      ],
    });
    expect(roster.find(d => d.slot === "host_1")?.holdsPatrol).toBe(false);
  });

  it("Cue telemetry distinguishes temporary lock from confirmed eviction", async () => {
    vi.resetModules();
    vi.doMock("../sync", () => ({
      getSyncStatusSnapshot: async () => ({
        enabled: false, deviceId: "d1", deviceLabel: "Me", role: "follower", cinemaRole: "quarantined",
        vaultId: null, cursor: 0, lastSyncAt: null, lastSyncResult: null,
        patrolLease: { holderDeviceId: null, holderIsSelf: false, expiresAtMs: null, active: false },
        drives: [],
      }),
    }));
    const { loadCueSyncTelemetrySection: loadFresh } = await import("../cue/sync-telemetry");
    const section = await loadFresh("acct_default");
    expect(section).not.toContain("本机已被移出同步组");
    expect(section).toContain("重新确认");
    vi.doUnmock("../sync");
    vi.resetModules();
  });

  it("answerCueQueries handles malformed live.hlc and skips expired or inactive drive queries", async () => {
    const dir = await makeTempDir();
    const repo = createSqliteWorkflowRepository({ path: join(dir, "cue.sqlite") });
    cleanups.push(() => repo.close());
    const acct = "acct_default";
    const hostId = "host_1", viewerId = "viewer_1";
    const now = 1_700_000_000_000;
    await repo.setAccountSetting(acct, CONFIG_KEY, JSON.stringify({
      enabled: true, deviceId: hostId, configGeneration: 1, hlc: "not-a-valid-hlc",
    }));
    const queryJson = canonicalJsonStringify({
      logicalKey: cueQueryKey(viewerId), deviceId: viewerId, hlc: advanceHlcLocal(null, now, viewerId), deleted: false,
      payload: { value: JSON.stringify({ tmdbId: 10, mediaType: "tv", seasonNumber: 1, hostId, sentAt: now, requestId: "request_0001", driveKey: "115:u1" }) },
    });
    const h = wireHash(queryJson);
    await repo.upsertSyncStateRecord!({
      accountId: acct, coll: "setting", logicalKey: cueQueryKey(viewerId), remoteRev: 1, localHash: h, pushedHash: h,
      envelopeJson: queryJson, updatedAt: new Date(now).toISOString(),
    });
    await repo.upsertConnectedStorage({
      id: "cs_frozen", accountId: acct, provider: "pan115", providerUid: "u1", label: "115",
      payload: {}, rootCid: "0", moviesCid: null, tvCid: null, animeCid: null,
      createdAt: new Date(now).toISOString(),
    });
    await repo.setConnectedStorageStatus("cs_frozen", "frozen", "expired", new Date(now).toISOString());
    vi.doMock("../cue/resource-check", () => ({
      checkCueResources: async () => { throw new Error("must not call inactive drive"); },
    }));
    const { answerCueQueries } = await import("./viewer-answer");
    const changed = await answerCueQueries({ repo, accountId: acct }, {
      deviceId: hostId, hostEpoch: 1, peers: [viewerId], now: () => now,
    });
    vi.doUnmock("../cue/resource-check");
    expect(changed).toBe(true);
    const rows = await repo.listSyncStateRecords!(acct);
    const answer = rows.find(r => r.logicalKey.includes("cue:lookup:reply:"));
    expect(answer).toBeTruthy();
    expect(answer?.envelopeJson).toContain("unavailable");
  });

  it("canManageRemoteAccess allows legacy primary hosts while rejecting legacy followers, standbys and evicted seats", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { canManageCinema, canManageRemoteAccess } = await import("./access");

    // Legacy Phase-4 primary host: automation paused, remote entrances preserved.
    await repo.setAccountSetting("acct_default", SYNC_LOCAL_CONFIG_KEY, JSON.stringify({
      enabled: true, role: "primary", deviceId: "nas_1", cinema: { hostId: "nas_1", standbyIds: [] }, evictionNotice: null,
    }));
    expect(await canManageCinema("acct_default", repo)).toBe(false);
    expect(await canManageRemoteAccess("acct_default", repo)).toBe(true);

    // Legacy follower / standby / evicted: remote entrances must retire.
    for (const bad of [
      { enabled: true, role: "follower", deviceId: "a" },
      { enabled: true, role: "primary", deviceId: "a", cinema: { hostId: "b", standbyIds: ["a"] } },
      { enabled: false, evictionNotice: { quarantined: true } },
    ]) {
      await repo.setAccountSetting("acct_default", SYNC_LOCAL_CONFIG_KEY, JSON.stringify(bad));
      expect(await canManageRemoteAccess("acct_default", repo)).toBe(false);
    }
  });
});
