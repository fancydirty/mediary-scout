import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID as accountId } from "@media-track/workflow";
import { authorReplicaRecord, cueAnswerKey, cueQueryKey, EnvelopeReplicaAdapter,
  readCueAnswer, runSyncCycle } from "@media-track/workflow/sync";
import { createMemoryReplicaStore } from "../../../../packages/workflow/src/mobile-testing/index.js";
import { managedFixture } from "./test-worker";

const { search, provider, compare } = vi.hoisted(() => ({
  search: vi.fn(async (_query: unknown) => ({
    id: "snapshot", provider: "connector", keyword: "我的僵尸女儿", createdAt: "2026-12-01",
    candidates: ["我的僵尸女儿.2025.2160p", "我的僵尸女儿.2025.1080p", "另一部电影.4K"].map((title, index) =>
      ({ title, index, id: String(index), type: "115", providerPayload: { password: "private-content" } })),
  })),
  provider: vi.fn(), compare: vi.fn(async () => ({ text: "[1,2]" })),
}));
vi.mock("server-only", () => ({}));
vi.mock("ai", async load => ({ ...await load<typeof import("ai")>(), generateText: compare }));
vi.mock("../workflow-runtime", async load => ({
  ...await load<typeof import("../workflow-runtime")>(),
  getWorkerResourceProvider: (...args: unknown[]) => { provider(...args); return { search }; },
}));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it("publishes only live shared execution targets and answers one encrypted movie lookup with zero tickets", async () => {
  vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "demo");
  vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  const test = await managedFixture();
  try {
    const home = test.device();
    for (const id of ["shared", "local"]) {
      await home.local.upsertConnectedStorage({ id, provider: "pan115", providerUid: id, accountId,
        createdAt: new Date().toISOString(), payload: { cookie: "private-cookie" } });
    }
    await home.start({ shared: "synced", local: "local_override" });
    const hostId = await home.slot();
    const client = (await test.f.app("mobile")).client;
    const grant = await client.redeem((await home.s.action({ op: "quick" })).quick!.ticket);
    const store = createMemoryReplicaStore(), deviceId = grant.slot;
    const adapter = new EnvelopeReplicaAdapter({ store, deviceId });
    const sync = () => runSyncCycle({ client: client.data(grant), keys: grant.keys, deviceId, adapter });
    await sync();
    const query = { hostId, tmdbId: 1311031, mediaType: "movie" as const, seasonNumber: 0 as const,
      requestId: "movie-lookup-1", sentAt: test.f.clock.now };
    await authorReplicaRecord({ store, deviceId, coll: "setting", logicalKey: cueQueryKey(deviceId),
      nowMs: query.sentAt, payload: { value: JSON.stringify(query) } });
    await sync();
    await home.s.action({ op: "sync" });
    await sync();
    const answer = await adapter.getLocalRecord("setting", cueAnswerKey(deviceId));
    const value = (answer?.envelope.payload as { value: string } | undefined)?.value;
    expect(readCueAnswer(value, query)).toMatchObject({ mediaType: "movie", tmdbId: 1311031, seasonNumber: 0,
      status: "found", count: 2, fourKCount: 1, obtained: false, playable: false });
    expect(value).not.toMatch(/episodeNumber|aired|cookie|title|private|http|token|password|webTitles|sourceSetup/i);
    expect(provider.mock.calls[0]?.[4]).toMatchObject({ readOnly: true });
    expect(provider.mock.calls[0]?.[4]).not.toHaveProperty("webTitles");
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ mediaContext: expect.objectContaining({
      tmdbId: 1311031, mediaType: "movie" }) }));
    expect(search.mock.calls[0]?.[0]).not.toHaveProperty("episode");
    expect(await home.repo.listActiveWorkflowRuns({ accountId, connectedStorageId: null })).toEqual([]);
    expect((await home.repo.listSyncStateRecords!(accountId)).some(r => r.logicalKey.startsWith("acquire:"))).toBe(false);
    const device = await adapter.getLocalRecord("device", hostId);
    expect(device?.envelope.payload).toMatchObject({ deviceId: hostId, role: "primary", platformKind: "desktop",
      acquireTargets: [{ driveKey: "115:shared", channels: ["115"] }] });
    expect(JSON.stringify(device?.envelope.payload)).not.toMatch(/cookie|115:local/);
    const lease = await adapter.getLocalRecord("lease", "patrol");
    expect(lease?.envelope.payload).toMatchObject({ cueMovieVersion: 1, hostEpoch: grant.hostEpoch });
    await home.s.action({ op: "sync" });
    await sync();
    expect(search).toHaveBeenCalledTimes(1);
    expect((await adapter.getLocalRecord("device", hostId))?.remoteRev).toBe(device?.remoteRev);
    const shared = (await home.repo.listConnectedStorages(accountId)).find(d => d.providerUid === "shared")!;
    await home.repo.setConnectedStorageStatus(shared.id, "frozen", "test", new Date().toISOString());
    await home.s.action({ op: "sync" });
    await sync();
    expect((await adapter.getLocalRecord("device", hostId))?.envelope.payload).toMatchObject({ acquireTargets: [] });

    // Queries naming a host-private (local_override) drive must be refused, never answered with private candidates.
    await home.repo.setConnectedStorageStatus(shared.id, "active", "test", new Date().toISOString());
    await home.s.action({ op: "sync" });
    await sync();
    const localQuery = { hostId, tmdbId: 1311031, mediaType: "movie" as const, seasonNumber: 0 as const,
      driveKey: "115:local", requestId: "movie-lookup-local-only", sentAt: test.f.clock.now + 10 };
    await authorReplicaRecord({ store, deviceId, coll: "setting", logicalKey: cueQueryKey(deviceId),
      nowMs: localQuery.sentAt, payload: { value: JSON.stringify(localQuery) } });
    await sync();
    await home.s.action({ op: "sync" });
    await sync();
    const localAnswer = await adapter.getLocalRecord("setting", cueAnswerKey(deviceId));
    expect(readCueAnswer((localAnswer?.envelope.payload as { value: string } | undefined)?.value, localQuery))
      .toMatchObject({ error: "unavailable" });
    expect(search).toHaveBeenCalledTimes(1);
  } finally { await test.close(); }
}, 25_000);

it("counts 4K tokens located past the 180-char prompt truncation boundary", async () => {
  vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "demo");
  vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  const { checkCueMovieResources } = await import("../cue/resource-check");
  const test = await managedFixture();
  try {
    const home = test.device();
    await home.local.upsertConnectedStorage({ id: "shared", provider: "pan115", providerUid: "shared", accountId,
      createdAt: new Date().toISOString(), payload: { cookie: "private-cookie" } });
    await home.start({ shared: "synced" });
    const longTitle = `${"A".repeat(190)} 2160p WEB-DL`;
    compare.mockResolvedValueOnce({ text: "[1]" });
    const result = await checkCueMovieResources({
      repo: home.repo,
      accountId,
      nativePlayback: true,
      target: { tmdbId: 1311031, mediaType: "movie", title: "我的僵尸女儿", year: 2025 },
      provider: {
        async search() {
          return {
            id: "snap-long",
            provider: "connector",
            keyword: "我的僵尸女儿",
            createdAt: "2026-12-01",
            candidates: [{ title: longTitle, index: 0, id: "0", snapshotId: "snap-long", source: "connector", type: "115", providerPayload: {} }],
          };
        },
      },
    });
    expect(result).toMatchObject({ status: "found", count: 1, fourKCount: 1 });
  } finally { await test.close(); }
}, 25_000);
