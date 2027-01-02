import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEpisodeStates, movieAnchorSeason, SqliteWorkflowRepository, SYNC_LOCAL_CONFIG_KEY, type StorageProvider, type WorkflowRepository } from "@media-track/workflow";
import { buildMobileAcquireOrder, deriveCinemaKeys, parseAcquireTicket, type AcquireTicketPayload, type SyncBatchWrite } from "@media-track/workflow/sync";
import { managedFixture } from "./test-worker";
import { setLlmEndpointTestHooksForTests } from "../llm-endpoint-guard";
import { localTicket, routeOrder, type OrderRuntime } from "./acquisition-router";
import { routeMediarySyncAcquisition, runMediarySyncNow } from "./index";
import { acceptRequests, dispatchRequest, hostOrders, hostTicket } from "./v2-host";
import * as workflowRuntime from "../workflow-runtime";
import { executeMediarySyncAcquisition, queueCandidateSeries, queueCandidateTracking, queueCandidateTrackingLocal } from "../workflow-runtime";
import { directCueActions } from "../cue/direct-action";
import { createCueTurnGuard } from "../cue/turn-guard";
import { executeCueAction } from "../cue/execute-action";
import { runCueChannelTurn } from "../cue/run-channel-turn";
import { MockLanguageModelV3 } from "ai/test";

vi.mock("server-only", () => ({}));
const state = vi.hoisted(() => ({
  repo: null as null | (() => WorkflowRepository),
  account: null as null | (() => string),
}));
vi.mock("@media-track/workflow", async importOriginal => ({
  ...await importOriginal<typeof import("@media-track/workflow")>(),
  probeConnectorManifest: async () => ({
    ok: true,
    manifest: { capabilities: { media: ["115", "quark", "uc", "guangya", "123", "tianyi", "magnet"] } },
  }),
}));
vi.mock("./v2-runtime", async original => ({
  ...await original<typeof import("./v2-runtime")>(),
  createProfile: () => new Proxy({}, {
    has: (_target, key) => key in state.repo!(),
    get(_target, key) {
      const repo = state.repo!();
      const value: unknown = Reflect.get(repo, key, repo);
      return typeof value === "function" ? value.bind(repo) : value;
    },
  }),
}));
vi.mock("../workflow-runtime", async importOriginal => ({
  ...await importOriginal<typeof import("../workflow-runtime")>(),
  getActiveWorkspaceScope: async (storageId?: string) => ({ accountId: state.account!(), connectedStorageId: storageId ?? null }),
}));

const DRIVE_PROVIDERS = ["pan115", "quark", "uc", "guangya", "pan123", "tianyi", "pikpak"] as const;
const store = new AsyncLocalStorage<{ repo: SqliteWorkflowRepository; accountId: string }>();
const cleanup: Array<() => Promise<void>> = [];

const movie = { id: "tmdb_movie_1311031", type: "movie" as const, tmdbId: 1311031, title: "我的僵尸女儿", originalTitle: "My Zombie Daughter", year: 2025, aliases: [] };
const seriesCandidate = "tmdb_tv_1396_s1";

function fakeCredential(provider: StorageProvider): Record<string, string> {
  if (provider === "pikpak") return {
    accessToken: `header.${Buffer.from(JSON.stringify({ sub: "uid_pikpak" })).toString("base64url")}.test`, refreshToken: "tok-r",
  };
  if (provider === "guangya" || provider === "tianyi") return { accessToken: "tok-a", refreshToken: "tok-r" };
  if (provider === "pan123") return { token: "tok-123" };
  return { cookie: "UID=fake; CID=1" };
}

function connectorConfig(providers: readonly string[]) {
  const id = randomUUID();
  const origin = "http://reel-hub:8787";
  return [
    {
      key: "discovery:v1:registry",
      value: JSON.stringify({
        v: 1,
        rev: 1,
        items: [{
          id, origin, baseUrl: origin, networkClass: "private", hasToken: true, enabled: true, rev: 1,
          manifest: { protocol: "mediary-connector", protocolVersion: 1, name: "Home", version: "1.0.0",
            capabilities: { media: providers.map(p => p === "pan115" ? "115" : p === "pan123" ? "123" : p === "pikpak" ? "magnet" : p), subtitles: "none" } },
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        }],
      }),
    },
    { key: `discovery:v1:secret:${id}`, value: JSON.stringify({ v: 1, origin, token: "home-token" }) },
  ];
}

beforeEach(() => {
  state.repo = () => store.getStore()!.repo;
  state.account = () => store.getStore()!.accountId;
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_AGENT_ADAPTER", "fake");
  vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "connector");
  vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "demo");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-26T00:00:00Z"));
  setLlmEndpointTestHooksForTests({ lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }] });
});

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  setLlmEndpointTestHooksForTests(null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function makeHousehold() {
  const test = await managedFixture();
  cleanup.push(test.close);
  vi.stubGlobal("fetch", test.transport);
  const replica = (label: string) => {
    const accountId = "acct_" + randomUUID();
    const device = test.device("desktop", accountId);
    const repo = device.repo as SqliteWorkflowRepository;
    const run = <T>(fn: () => T): T => store.run({ repo, accountId }, fn);
    return {
      ...device, repo, accountId, run, label,
      cycle: () => run(() => runMediarySyncNow(accountId)),
      join: () => run(() => device.joinCinema()),
      active: () => repo.listActiveWorkflowRuns({ accountId, connectedStorageId: null }),
      allTickets: async () => (await repo.listSyncStateRecords(accountId))
        .flatMap(row => {
          const t = localTicket(row);
          return t ? [{ key: row.logicalKey, ticket: t }] : [];
        }),
    };
  };
  return { replica };
}

async function seedDrives(repo: SqliteWorkflowRepository, accountId: string, providers: readonly StorageProvider[] = DRIVE_PROVIDERS) {
  const ids: Record<string, string> = {};
  for (const provider of providers) {
    const id = `cs_${provider}_${randomUUID().slice(0, 6)}`;
    ids[provider] = id;
    await repo.upsertConnectedStorage({
      id, provider, providerUid: `uid_${provider}`, accountId, payload: fakeCredential(provider),
      createdAt: new Date().toISOString(),
    });
  }
  await repo.setAccountSettingsBatch(accountId, connectorConfig(providers));
  return ids;
}

describe("R4.03 acquisition targetMode scope across transport and execution", () => {
  it("P4 desktop repair reaches the host once through an automatic ticket and never writes viewer inventory", async () => {
    const { replica } = await makeHousehold();
    const host = replica("主机"), viewer = replica("观影端");
    const ids = await seedDrives(host.repo, host.accountId, ["pan115", "uc"]);
    const now = new Date().toISOString();
    const season = movieAnchorSeason({ titleId: movie.id, qualityPreference: "4K", storageDirectoryId: "original" });
    await host.repo.saveWorkflowRunSnapshot({
      accountId: host.accountId, connectedStorageId: ids.uc!, title: movie, season,
      episodes: createEpisodeStates({ ...season, trackedSeasonId: season.id }).map(e => ({ ...e, obtained: true, verifiedFileIds: ["old"] })),
      workflowRun: { id: "old-run", kind: "movie_init", status: "succeeded", trackedSeasonId: season.id,
        startedAt: now, finishedAt: now, auditEvents: [] },
      resourceSnapshots: [], transferAttempts: [], decisions: [], notifications: [],
    });
    await host.repo.upsertEpisodeCopies([{ trackedSeasonId: season.id, episodeCode: "S01E01", storageId: ids.uc!,
      fileStatus: "missing_on_drive", verifiedAt: now, fileIds: ["old"], sizeBytes: 3e9, quality: "4K", runId: "old-run", recordedAt: now }]);
    await host.run(() => host.start());
    await host.cycle();
    await viewer.join();
    await viewer.cycle();
    const intent = { mediaType: movie.type, tmdbId: movie.tmdbId };
    const ticket = await viewer.run(() => workflowRuntime.repairTrackedTitle(viewer.accountId, intent));
    expect(ticket).toMatchObject({ status: "dispatched_to_peer" });
    expect(await viewer.active()).toHaveLength(0);
    await host.cycle();
    await host.cycle();
    await viewer.cycle();
    const runs = await host.active(), tickets = await viewer.allTickets();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.workflowRun.repair).toEqual({});
    expect(workflowRuntime.extractPinnedStorageId(runs[0]!.workflowRun)).toBeUndefined();
    expect(tickets).toHaveLength(1);
    expect(tickets[0]?.ticket).toMatchObject({ op: "repair", targetMode: "auto", state: "claimed" });
    expect(runs[0]?.workflowRun.id).toEqual("repair_" + tickets[0]?.ticket.requestId);
    expect(await viewer.active()).toHaveLength(0);
    const [copy] = await viewer.repo.listEpisodeCopies((await viewer.repo.listTrackedSeasonStates(viewer.accountId))[0]!.season.id);
    expect(copy).toMatchObject({ fileIds: ["old"], fileStatus: "missing_on_drive" });
  });

  it("keeps auto viewer acquisitions unpinned (multi-drive) while explicit drives pin exact target across all seven brands", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom(...DRIVE_PROVIDERS),
      fc.constantFrom("auto", "explicit") as fc.Arbitrary<"auto" | "explicit">,
      async (provider, mode) => {
        const { replica } = await makeHousehold();
        const host = replica("主机");
        const viewer = replica("观影端");
        const driveIds = await seedDrives(host.repo, host.accountId);
        void driveIds;
        expect(await host.run(() => host.start())).toMatchObject({ role: "host", enabled: true });
        await host.cycle();
        await viewer.join();
        await viewer.cycle();

        const hostDrive = (await host.repo.listConnectedStorages(host.accountId)).find(d => d.provider === provider)!;
        const explicitStorageId = mode === "explicit"
          ? (await viewer.repo.listConnectedStorages(viewer.accountId)).find(d => d.provider === provider)!.id
          : undefined;
        const result = await viewer.run(() => queueCandidateTracking(movie.id, explicitStorageId, viewer.accountId, { title: movie.title }));
        expect(result).toMatchObject({ status: "dispatched_to_peer" });
        expect(await viewer.active()).toHaveLength(0);

        await host.cycle();
        const runs = await host.active();
        expect(runs).toHaveLength(1);
        const pinned = runs[0]!.workflowRun.auditEvents.find(ev => ev.data && "pinnedStorageId" in ev.data)?.data?.pinnedStorageId;
        const tickets = await host.allTickets();
        expect(tickets).toHaveLength(1);
        expect(tickets[0]!.ticket.targetMode).toBe(mode);

        if (mode === "auto") {
          expect(pinned).toBeUndefined();
        } else {
          expect(pinned).toBe(hostDrive.id);
        }
      },
    ), { numRuns: DRIVE_PROVIDERS.length * 2, examples: DRIVE_PROVIDERS.flatMap(p => [[p, "auto"], [p, "explicit"]] as [StorageProvider, "auto" | "explicit"][]) });
  });

  it("re-selects an active routing carrier when the default drive is frozen on the host for auto mode, and refuses frozen explicit drives", async () => {
    const { replica } = await makeHousehold();
    const host = replica("主机");
    const driveIds = await seedDrives(host.repo, host.accountId, ["pan115", "uc"]);
    // Freeze pan115 (first/default drive), keep uc active.
    await host.repo.setConnectedStorageStatus(driveIds.pan115!, "frozen", "expired", new Date().toISOString());

    // Legacy ticket with NO targetMode MUST remain bound to 115:uid_pan115 and refuse (never widen silently).
    const legacyTicket: AcquireTicketPayload = {
      kind: "acquire", v: 1, requestId: "legacy_req", op: "track_movie", driveKey: "115:uid_pan115",
      titleKey: `movie:${movie.tmdbId}`, target: { mediaType: "movie", tmdbId: movie.tmdbId, title: movie.title, candidateId: movie.id },
      requestedBy: "peer", requestedAt: Date.now(), targetDeviceId: null, state: "queued",
      holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 0,
    };
    const legacyRes = await host.run(() => executeMediarySyncAcquisition(host.repo, host.accountId, legacyTicket));
    expect(legacyRes).toMatchObject({ status: "unsupported" });
    expect(await host.active()).toHaveLength(0);

    // Explicit targetMode pointing to frozen 115 MUST refuse without switching to UC.
    const explicitFrozen = await host.run(() => executeMediarySyncAcquisition(host.repo, host.accountId, {
      ...legacyTicket, requestId: "explicit_frozen", targetMode: "explicit",
    }));
    expect(explicitFrozen).toMatchObject({ status: "unsupported" });
    expect(await host.active()).toHaveLength(0);

    // Auto targetMode whose routing carrier was 115 proceeds unpinned using available active UC drive.
    const autoRes = await host.run(() => executeMediarySyncAcquisition(host.repo, host.accountId, {
      ...legacyTicket, requestId: "auto_ok", targetMode: "auto",
    }));
    expect(autoRes).toMatchObject({ status: "queued" });
    const runs = await host.active();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.connectedStorageId).toBe(driveIds.uc);
    expect(runs[0]!.workflowRun.auditEvents[0]?.data?.pinnedStorageId).toBeUndefined();
  });

  it("dedupes auto requests against active drives while never blocking explicit requests on a different drive", async () => {
    const { replica } = await makeHousehold();
    const host = replica("主机");
    const v1 = replica("观影一");
    const v2 = replica("观影二");
    const v3 = replica("观影三");
    await seedDrives(host.repo, host.accountId, ["pan115", "quark"]);
    expect(await host.run(() => host.start())).toMatchObject({ role: "host", enabled: true });
    await host.cycle();
    await v1.join(); await v1.cycle();
    await v2.join(); await v2.cycle();
    await v3.join(); await v3.cycle();

    const pId = (await v1.repo.listConnectedStorages(v1.accountId)).find(d => d.provider === "pan115")!.id;
    const qId = (await v3.repo.listConnectedStorages(v3.accountId)).find(d => d.provider === "quark")!.id;
    // 1. Explicit request on pan115 arrives first.
    const rExplicitA = await v1.run(() => queueCandidateSeries(seriesCandidate, pId, v1.accountId, { title: "并发测试剧" }));
    expect(rExplicitA).toMatchObject({ status: "dispatched_to_peer" });
    await host.cycle();
    expect(await host.active()).toHaveLength(1);

    // 2. Auto request must be deduped against active pan115 ticket.
    const rAuto = await v2.run(() => queueCandidateSeries(seriesCandidate, undefined, v2.accountId, { title: "并发测试剧" }));
    expect(rAuto).toMatchObject({ status: "dispatched_to_peer" });
    await host.cycle();
    expect(await host.active()).toHaveLength(1);
    const activeAfterAuto = (await host.allTickets()).filter(t => t.ticket.state === "queued" || t.ticket.state === "claimed");
    expect(activeAfterAuto).toHaveLength(1);

    // 3. Explicit request on quark must NOT be deferred indefinitely by pan115's queued ticket.
    const rExplicitB = await v3.run(() => queueCandidateSeries(seriesCandidate, qId, v3.accountId, { title: "并发测试剧" }));
    expect(rExplicitB).toMatchObject({ status: "dispatched_to_peer" });
    await host.cycle();
    expect(await host.active()).toHaveLength(2);
  });

  it("rejects targetMode=auto on replace at build/parse boundaries while keeping explicit dual-account owners exact", async () => {
    expect(() => buildMobileAcquireOrder({
      op: "replace", driveKey: "quark:acctA", targetMode: "auto", mediaType: "movie", tmdbId: 9001, title: movie.title,
    })).toThrow(TypeError);
    expect(() => buildMobileAcquireOrder({
      op: "track_movie", driveKey: "uc:acctA", targetMode: "invalid" as "auto", mediaType: "movie", tmdbId: 9001, title: movie.title,
    })).toThrow(TypeError);
    expect(parseAcquireTicket({
      logicalKey: "acquire:quark:acctA:movie:9001", deviceId: "d", hlc: "001800000000000-0000-d", deleted: false,
      payload: {
        kind: "acquire", v: 1, requestId: "r1", op: "replace", driveKey: "quark:acctA", targetMode: "auto",
        titleKey: "movie:9001", target: { mediaType: "movie", tmdbId: 9001, title: movie.title, candidateId: movie.id },
        requestedBy: "p", requestedAt: Date.now(), targetDeviceId: null, state: "queued",
        holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 0,
      },
    })).toBeNull();

    // Dual accounts of same brand: explicit ID targets only the named account.
    const { replica } = await makeHousehold();
    const host = replica("主机");
    await host.repo.upsertConnectedStorage({ id: "quark_a", provider: "quark", providerUid: "a", accountId: host.accountId, payload: fakeCredential("quark"), createdAt: new Date().toISOString() });
    await host.repo.upsertConnectedStorage({ id: "quark_b", provider: "quark", providerUid: "b", accountId: host.accountId, payload: fakeCredential("quark"), createdAt: new Date().toISOString() });
    await host.repo.setAccountSettingsBatch(host.accountId, connectorConfig(["quark"]));
    const localPinned = await host.run(() => queueCandidateTrackingLocal(movie.id, "quark_b", host.accountId));
    expect(localPinned).toMatchObject({ status: "queued" });
    const snap = (await host.active())[0]!;
    expect(snap.connectedStorageId).toBe("quark_b");
    expect(snap.workflowRun.auditEvents[0]?.data?.pinnedStorageId).toBe("quark_b");
  });

  it("does not inherit a browsing workspace or first storage in executeCueAction or channel turns when unspecified", async () => {
    const { replica } = await makeHousehold();
    const host = replica("主机");
    const ids = await seedDrives(host.repo, host.accountId, ["pan115", "uc"]);
    await host.repo.setAccountSetting(host.accountId, "llm_base_url", "https://llm.example/v1");
    await host.repo.setAccountSetting(host.accountId, "llm_model_id", "fixture");
    await host.repo.setAccountSetting(host.accountId, "llm_api_key", "key");

    const res = await host.run(() => executeCueAction({
      accountId: host.accountId,
      scope: { accountId: host.accountId, connectedStorageId: ids.pan115! },
      input: { action: "acquire_movie", tmdbId: movie.tmdbId, mediaType: "movie", title: movie.title },
    }));
    expect(res.ok).toBe(true);
    const unpinnedRun = (await host.active()).find(r => r.title.tmdbId === movie.tmdbId)!;
    expect(unpinnedRun.workflowRun.auditEvents[0]?.data?.pinnedStorageId).toBeUndefined();

    // Channel turn (wechat & telegram): unspecified keeps auto (unpinned); naming a drive pins only that drive.
    const runChannelOrder = async (
      channel: "wechat" | "telegram",
      text: string,
      msgId: string,
      expectedStorage?: string,
    ) => {
      const target = replica(`通道-${channel}`);
      const targetIds = await seedDrives(target.repo, target.accountId, ["pan115", "uc"]);
      await target.repo.setAccountSetting(target.accountId, "llm_base_url", "https://llm.example/v1");
      await target.repo.setAccountSetting(target.accountId, "llm_model_id", "fixture");
      await target.repo.setAccountSetting(target.accountId, "llm_api_key", "key");
      await target.repo.setAccountSetting(target.accountId, "MEDIA_TRACK_SEARCH_PROVIDER", "demo");
      const chosenStorage = expectedStorage ? targetIds[expectedStorage as "pan115" | "uc"] : undefined;
      let step = 0;
      const targetArg = chosenStorage ? { storageId: chosenStorage } : {};
      const makeModel = () => new MockLanguageModelV3({
        doGenerate: async (opts) => {
          const promptText = JSON.stringify(opts.prompt);
          if (promptText.includes("是否明确指定了唯一目标网盘")) {
            return {
              content: [{ type: "text", text: chosenStorage ? "2" : "0" }],
              warnings: [], finishReason: { unified: "stop", raw: undefined },
              usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            };
          }
          step += 1;
          if (step === 1) {
            return {
              content: [{ type: "tool-call", toolCallId: `s_${msgId}`, toolName: "searchTmdb", input: JSON.stringify({ query: movie.title }) }],
              warnings: [], finishReason: { unified: "tool-calls", raw: undefined },
              usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            };
          }
          if (step === 2) {
            return {
              content: [{ type: "tool-call", toolCallId: `a_${msgId}`, toolName: "acquireMovie",
                input: JSON.stringify({ tmdbId: movie.tmdbId, title: movie.title, reason: "获取", ...targetArg }) }],
              warnings: [], finishReason: { unified: "tool-calls", raw: undefined },
              usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            };
          }
          return {
            content: [{ type: "text", text: "已发起确认。" }],
            warnings: [], finishReason: { unified: "stop", raw: undefined },
            usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          };
        },
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({ type: "text-start", id: "t" });
              controller.enqueue({ type: "text-delta", id: "t", delta: "已发起确认。" });
              controller.enqueue({ type: "text-end", id: "t" });
              controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined },
                usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
              controller.close();
            },
          }),
        }),
      });
      const turn = await target.run(() => runCueChannelTurn({
        accountId: target.accountId,
        repo: target.repo,
        input: { channel, externalUserId: `u_${msgId}`, externalMessageId: msgId, text },
        model: makeModel(),
        searchCatalog: async () => ({
          state: "ready", cacheStatus: "miss", query: movie.title,
          candidates: [{
            id: movie.id, tmdbId: movie.tmdbId, mediaType: "movie", title: movie.title, originalTitle: movie.originalTitle,
            overview: "", year: movie.year, seasonNumbers: [], selectedSeasonNumber: 0, totalEpisodes: null,
            latestAiredEpisode: null, posterPath: null, backdropPath: null,
            action: { state: "can_request" as const, disabled: false, label: "获取", workflowRunId: null },
          }],
        }),
      }));
      expect(turn.text).toContain("确认");
      const confirmReply = await target.run(() => runCueChannelTurn({
        accountId: target.accountId,
        repo: target.repo,
        input: { channel, externalUserId: `u_${msgId}`, externalMessageId: `${msgId}_ok`, text: "确认" },
        model: makeModel(),
      }));
      return { confirmReply, target, targetIds, chosenStorage };
    };
    const wechat = await runChannelOrder("wechat", `帮我获取《${movie.title}》`, "m_wechat_auto");
    expect(wechat.confirmReply.text).toMatch(/已排队|已在后台|正在后台/);
    const autoRun = (await wechat.target.active()).find(r => r.title.tmdbId === movie.tmdbId)!;
    expect(autoRun.workflowRun.auditEvents[0]?.data?.pinnedStorageId).toBeUndefined();

    const telegram = await runChannelOrder("telegram", `帮我把《${movie.title}》存到 UC 网盘`, "m_tg_explicit", "uc");
    expect(telegram.confirmReply.text).toMatch(/已排队|已在后台|正在后台/);
    const tgRun = (await telegram.target.active()).find(r => r.title.tmdbId === movie.tmdbId)!;
    expect(tgRun.workflowRun.auditEvents[0]?.data?.pinnedStorageId).toBe(telegram.chosenStorage);
  });

  it("reconciles existing tickets across drives by requestId/requestedBy, scopes cross-drive dedup to auto, and indexes active titles", async () => {
    const { replica } = await makeHousehold();
    const host = replica("主机");
    await seedDrives(host.repo, host.accountId, ["pan115", "quark"]);
    expect(await host.run(() => host.start())).toMatchObject({ role: "host", enabled: true });
    await host.cycle();
    const rawCfg = JSON.parse((await host.repo.getAccountSetting(host.accountId, SYNC_LOCAL_CONFIG_KEY)) ?? "{}");
    const hostEpoch = Number(rawCfg.configGeneration ?? 1);
    const panKey = "115:uid_pan115";
    const quarkKey = "quark:uid_quark";
    const reqId = "A".repeat(43);
    const titleKey = `movie:${movie.tmdbId}`;
    const fallbackTicketKey = `acquire:${quarkKey}:${titleKey}`;
    const now = Date.now();
    // Terminal ticket already exists on fallback B (quark) while request header targeted A (115), without request_receipt.
    await host.repo.upsertSyncStateRecord({
      accountId: host.accountId, coll: "lease", logicalKey: fallbackTicketKey, remoteRev: 1,
      localHash: "h1", pushedHash: "h1", updatedAt: new Date(now).toISOString(), expectedLocalHash: null,
      envelopeJson: JSON.stringify({
        logicalKey: fallbackTicketKey, deviceId: "viewer", hlc: `00${now}-0000-viewer`, deleted: false,
        payload: {
          kind: "acquire", v: 1, requestId: reqId, op: "track_movie", driveKey: quarkKey, targetMode: "auto",
          titleKey, target: { mediaType: "movie", tmdbId: movie.tmdbId, title: movie.title, candidateId: movie.id },
          requestedBy: "viewer", requestedAt: now - 5_000, targetDeviceId: null, state: "done",
          holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 1,
          outcome: { code: "completed", message: "完成", at: now - 1_000 },
        } satisfies AcquireTicketPayload,
      }),
    });
    const reqLogicalKey = `request:viewer:${reqId}`;
    await host.repo.upsertSyncStateRecord({
      accountId: host.accountId, coll: "lease", logicalKey: reqLogicalKey, remoteRev: 1,
      localHash: "r1", pushedHash: "r1", updatedAt: new Date(now).toISOString(), expectedLocalHash: null,
      envelopeJson: JSON.stringify({
        logicalKey: reqLogicalKey, deviceId: "viewer", hlc: `00${now}-0001-viewer`, deleted: false,
        payload: {
          kind: "request", v: 1, requestId: reqId, requestedBy: "viewer", hostEpoch,
          order: { op: "track_movie", driveKey: panKey, targetMode: "auto", mediaType: "movie", tmdbId: movie.tmdbId, title: movie.title },
        },
      }),
    });
    // Also queue an explicit request on quark while an unrelated pan115 request for the same title is active.
    const explicitReqId = "B".repeat(43);
    const activeTitleKey = `movie:7777`;
    await host.repo.upsertSyncStateRecord({
      accountId: host.accountId, coll: "lease", logicalKey: `acquire:${panKey}:${activeTitleKey}`, remoteRev: 1,
      localHash: "a1", pushedHash: "a1", updatedAt: new Date(now).toISOString(), expectedLocalHash: null,
      envelopeJson: JSON.stringify({
        logicalKey: `acquire:${panKey}:${activeTitleKey}`, deviceId: "host", hlc: `00${now}-0002-host`, deleted: false,
        payload: {
          kind: "acquire", v: 1, requestId: "other-active", op: "track_movie", driveKey: panKey, targetMode: "explicit",
          titleKey: activeTitleKey, target: { mediaType: "movie", tmdbId: 7777, title: "显式测试片", candidateId: "tmdb_movie_7777" },
          requestedBy: "host", requestedAt: now - 2_000, targetDeviceId: null, state: "queued",
          holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 0,
        } satisfies AcquireTicketPayload,
      }),
    });
    await host.repo.upsertSyncStateRecord({
      accountId: host.accountId, coll: "lease", logicalKey: `request:viewer:${explicitReqId}`, remoteRev: 1,
      localHash: "r2", pushedHash: "r2", updatedAt: new Date(now).toISOString(), expectedLocalHash: null,
      envelopeJson: JSON.stringify({
        logicalKey: `request:viewer:${explicitReqId}`, deviceId: "viewer", hlc: `00${now}-0003-viewer`, deleted: false,
        payload: {
          kind: "request", v: 1, requestId: explicitReqId, requestedBy: "viewer", hostEpoch,
          order: { op: "track_movie", driveKey: quarkKey, targetMode: "explicit", mediaType: "movie", tmdbId: 7777, title: "显式测试片" },
        },
      }),
    });
    // Seed config for hostOrders and verify listSyncStateRecords is only called once during acceptRequests (no per-request reload).
    const realKeys = await deriveCinemaKeys(new Uint8Array(32).fill(7));
    const exec = vi.fn(async (_ticket: AcquireTicketPayload) => ({ status: "queued" as const, workflowRunId: "run_explicit" }));
    const listSpy = vi.spyOn(host.repo, "listSyncStateRecords");
    listSpy.mockClear();
    const heldMap: Record<string, import("./acquisition-router").HeldTicket> = {};
    const runtime: OrderRuntime = {
      repo: host.repo,
      accountId: host.accountId,
      deviceId: rawCfg.deviceId,
      deviceLabel: "影院主机",
      hostEpoch,
      roster: [{
        deviceId: rawCfg.deviceId, label: "影院主机", role: "primary", v: 1, slot: rawCfg.deviceId,
        lastSeenAt: now, online: true, presence: "online", holdsPatrol: true, platformKind: "server",
        routingProtocol: 1, joinedAt: now,
        acquireTargets: [{ driveKey: panKey, channels: ["pan115"] }, { driveKey: quarkKey, channels: ["quark"] }],
      }],
      connection: {
        deviceId: rawCfg.deviceId,
        keys: realKeys,
        client: {
          vaultId: realKeys.vaultId,
          status: async () => ({ exists: true, serverTime: now, incarnation: "inc", nextSeq: 1, recordCount: 1, blobBytes: 0, quota: { maxRecords: 50000, maxBlobBytes: 1000 } }),
          putRecord: async () => ({ ok: true, rev: 1, seq: 2, serverTime: now, incarnation: "inc" }),
        } as never,
      },
      status: async () => ({ exists: true, serverTime: now, incarnation: "inc", nextSeq: 1, recordCount: 1, blobBytes: 0, quota: { maxRecords: 50000, maxBlobBytes: 1000 } }),
      held: async () => ({ ...heldMap }),
      saveHeld: async (key, held) => { heldMap[key] = held; },
      forgetHeld: async (key) => { delete heldMap[key]; },
      remember: async (key, env, rev, claim) => {
        if (claim) heldMap[key] = claim;
        const prior = await host.repo.getSyncStateRecord({ accountId: host.accountId, coll: "lease", logicalKey: key });
        const envelopeJson = JSON.stringify(env);
        const hash = `lh_${rev}_${envelopeJson.length}`;
        await host.repo.upsertSyncStateRecord({
          accountId: host.accountId, coll: "lease", logicalKey: key, remoteRev: rev,
          localHash: hash, pushedHash: hash, envelopeJson, updatedAt: new Date(now).toISOString(),
          expectedLocalHash: prior?.localHash ?? null,
        });
      },
      execute: exec,
    };
    void hostOrders;
    // M3: No swallowed catch! Request A already has a terminal ticket on fallback quark;
    // Request B (explicit on quark) is NOT blocked by active pan115 ticket and executes once.
    await acceptRequests(runtime);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]?.[0]).toMatchObject({ requestId: explicitReqId, driveKey: quarkKey, targetMode: "explicit" });
    expect(await host.repo.getSyncStateRecord({ accountId: host.accountId, coll: "request_receipt", logicalKey: reqLogicalKey })).not.toBeNull();
    expect(await host.repo.getSyncStateRecord({ accountId: host.accountId, coll: "request_receipt", logicalKey: `request:viewer:${explicitReqId}` })).not.toBeNull();
    expect(await host.repo.getSyncStateRecord({ accountId: host.accountId, coll: "lease", logicalKey: `acquire:${panKey}:${titleKey}` })).toBeNull();
    // Bounded constant scans (acceptRequests + explicit route + settle + reconcile), never N×full reload.
    expect(listSpy.mock.calls.length).toBeLessThanOrEqual(4);
    listSpy.mockRestore();

    // routeOrder cross-drive check respects claim liveness and hostEpoch.
    const expiredRuntime: OrderRuntime = {
      ...runtime,
      hostEpoch: 2,
      roster: [{
        ...runtime.roster[0]!,
        deviceId: "other-host",
        online: false,
      }],
    };
    await host.repo.upsertSyncStateRecord({
      accountId: host.accountId, coll: "lease", logicalKey: `acquire:${panKey}:movie:8888`, remoteRev: 1,
      localHash: "e1", pushedHash: "e1", updatedAt: new Date(now).toISOString(), expectedLocalHash: null,
      envelopeJson: JSON.stringify({
        logicalKey: `acquire:${panKey}:movie:8888`, deviceId: "other-host", hlc: `00${now}-0004-other`, deleted: false,
        payload: {
          kind: "acquire", v: 1, requestId: "old-epoch-req", op: "track_movie", driveKey: panKey, targetMode: "auto",
          titleKey: "movie:8888", target: { mediaType: "movie", tmdbId: 8888, title: "旧纪元片", candidateId: "tmdb_movie_8888" },
          requestedBy: "viewer", requestedAt: now - 5_000, targetDeviceId: null, state: "claimed",
          holderDeviceId: "other-host", claimNonce: "n1", expiresAt: now - 1_000, attempt: 1, hostEpoch: 1, orderId: "old-epoch-req",
        },
      }),
    });
    const epochRes = await routeOrder(expiredRuntime, quarkKey, {
      op: "track_movie", targetMode: "auto",
      target: { mediaType: "movie", tmdbId: 8888, title: "旧纪元片", candidateId: "tmdb_movie_8888" },
    }, async () => ({ status: "queued", workflowRunId: null }));
    expect(epochRes).toMatchObject({ status: "unsupported" });

    // Same epoch + expired claim from offline holder reports already_queued (not already_running_on_peer).
    await host.repo.upsertSyncStateRecord({
      accountId: host.accountId, coll: "lease", logicalKey: `acquire:${panKey}:movie:8889`, remoteRev: 1,
      localHash: "e2", pushedHash: "e2", updatedAt: new Date(now).toISOString(), expectedLocalHash: null,
      envelopeJson: JSON.stringify({
        logicalKey: `acquire:${panKey}:movie:8889`, deviceId: "other-host", hlc: `00${now}-0005-other`, deleted: false,
        payload: {
          kind: "acquire", v: 1, requestId: "expired-req", op: "track_movie", driveKey: panKey, targetMode: "auto",
          titleKey: "movie:8889", target: { mediaType: "movie", tmdbId: 8889, title: "过期片", candidateId: "tmdb_movie_8889" },
          requestedBy: "viewer", requestedAt: now - 5_000, targetDeviceId: null, state: "claimed",
          holderDeviceId: "other-host", claimNonce: "n2", expiresAt: now - 1_000, attempt: 1, hostEpoch: 2, orderId: "expired-req",
        },
      }),
    });
    const expiredRes = await routeOrder(expiredRuntime, quarkKey, {
      op: "track_movie", targetMode: "auto",
      target: { mediaType: "movie", tmdbId: 8889, title: "过期片", candidateId: "tmdb_movie_8889" },
    }, async () => ({ status: "queued", workflowRunId: null }));
    expect(expiredRes).toMatchObject({ status: "already_queued", ticketKey: `acquire:${panKey}:movie:8889` });
  });

  it("fails closed on workspace.unknown and chooses a credentialed host carrier for local auto orders", async () => {
    const { replica } = await makeHousehold();
    const host = replica("主机");
    // pan115 has a portable key but NO usable credential; uc has usable credential.
    await host.repo.upsertConnectedStorage({ id: "pan_nocred", provider: "pan115", providerUid: "u1", accountId: host.accountId, payload: {}, createdAt: new Date().toISOString() });
    await host.repo.upsertConnectedStorage({ id: "uc_ok", provider: "uc", providerUid: "u2", accountId: host.accountId, payload: fakeCredential("uc"), createdAt: new Date().toISOString() });
    await host.repo.setAccountSettingsBatch(host.accountId, connectorConfig(["pan115", "uc"]));
    expect(await host.run(() => host.start())).toMatchObject({ role: "host", enabled: true });
    await host.cycle();

    const rqsSpy = vi.spyOn(workflowRuntime, "resolveQueueStorage");
    rqsSpy.mockResolvedValueOnce({ id: null, frozen: false, unknown: true, provider: null });
    const unknownRes = await host.run(() => routeMediarySyncAcquisition({
      accountId: host.accountId, repo: host.repo,
      prepare: () => ({ op: "track_movie", target: { mediaType: "movie", tmdbId: 9101, title: "测试", candidateId: "tmdb_movie_9101" } }),
      runLocal: async () => ({ status: "queued", workflowRunId: "r1" }),
    }));
    expect(unknownRes).toMatchObject({ status: "unsupported" });

    // Host-originated auto order picks uc_ok (with usable credentials) even when preferred pan_nocred has no credentials.
    rqsSpy.mockResolvedValueOnce({ id: "pan_nocred", frozen: false, unknown: false, provider: "pan115" });
    const autoCarrierRes = await host.run(() => routeMediarySyncAcquisition({
      accountId: host.accountId, repo: host.repo,
      prepare: () => ({ op: "track_movie", target: { mediaType: "movie", tmdbId: 9102, title: "有证盘", candidateId: "tmdb_movie_9102" } }),
      runLocal: async () => ({ status: "queued", workflowRunId: "r2" }),
    }));
    expect(autoCarrierRes).toMatchObject({ status: "queued", workflowRunId: "r2" });
    const tickets = await host.allTickets();
    expect(tickets.some(t => t.ticket.target.tmdbId === 9102 && t.ticket.driveKey === "uc:u2" && t.ticket.targetMode === "auto")).toBe(true);
    rqsSpy.mockRestore();
  });

  it("refuses ambiguous multi-drive replace_source and keeps workspace scope for replace_source while keeping auto direct-action scope consistent", async () => {
    const { replica } = await makeHousehold();
    const host = replica("主机");
    const ids = await seedDrives(host.repo, host.accountId, ["pan115", "quark"]);
    const createdAt = new Date().toISOString();
    // Same movie tracked on both pan115 and quark.
    for (const [storageId, fileId] of [[ids.pan115!, "f1"], [ids.quark!, "f2"]] as const) {
      await host.repo.saveWorkflowRunSnapshot({
        accountId: host.accountId, connectedStorageId: storageId,
        title: { id: "tmdb_movie_555", type: "movie", tmdbId: 555, title: "双盘电影", originalTitle: "Dual", year: 2025, aliases: [] },
        season: { id: `s_555_${storageId}`, mediaTitleId: "tmdb_movie_555", seasonNumber: 0, totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata", status: "completed", qualityPreference: "any", storageDirectoryId: "root" },
        episodes: [{ id: `e_555_${storageId}`, trackedSeasonId: `s_555_${storageId}`, seasonNumber: 0, episodeNumber: 1, episodeCode: "MOVIE", obtained: true, fileId }],
        workflowRun: { id: `wr_${storageId}`, kind: "movie_init", status: "completed", trackedSeasonId: `s_555_${storageId}`, startedAt: createdAt, finishedAt: createdAt, auditEvents: [] },
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      } as never);
    }
    const ambiguous = await host.run(() => executeCueAction({
      accountId: host.accountId,
      scope: { accountId: host.accountId, connectedStorageId: null },
      input: { action: "replace_source", tmdbId: 555, mediaType: "movie", title: "双盘电影" },
    }));
    expect(ambiguous).toMatchObject({ ok: false, status: "ambiguous_drive", httpStatus: 409 });

    const scoped = await host.run(() => executeCueAction({
      accountId: host.accountId,
      scope: { accountId: host.accountId, connectedStorageId: ids.quark! },
      input: { action: "replace_source", tmdbId: 555, mediaType: "movie", title: "双盘电影" },
    }));
    expect(scoped.ok).toBe(true);
    const quarkMessages = await host.repo.listUserMessages({ accountId: host.accountId, drive: ids.quark!, titleKey: "tmdb_movie_555" });
    const panMessages = await host.repo.listUserMessages({ accountId: host.accountId, drive: ids.pan115!, titleKey: "tmdb_movie_555" });
    expect(quarkMessages).toHaveLength(1);
    expect(panMessages).toHaveLength(0);

    // directCueActions: when verifiedDrive is absent but workspace points to pan115, acquire_movie uses null (auto) consistently.
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text", text: JSON.stringify({ action: "acquire", key: "movie:1311031", conditional: false }) }],
        warnings: [], finishReason: { unified: "stop", raw: undefined },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
      }),
    });
    const guard = createCueTurnGuard({ verifiedMedia: [{ tmdbId: movie.tmdbId, mediaType: "movie", title: movie.title }] });
    const dispatch = directCueActions(
      { id: "t-direct", current: "帮我获取我的僵尸女儿", previous: [], model: () => model, signal: new AbortController().signal, previousEvidence: [], allowProxyStreams: false },
      guard,
      host.repo,
      { accountId: host.accountId, connectedStorageId: ids.pan115! },
    );
    const directRes = await host.run(() => dispatch(
      { action: "acquire_movie", tmdbId: movie.tmdbId, mediaType: "movie", title: movie.title },
      { tmdbId: movie.tmdbId, mediaType: "movie", title: movie.title },
    ));
    expect(directRes.ok).toBe(true);
    const movieRun = (await host.active()).find(r => r.title.tmdbId === movie.tmdbId)!;
    expect(movieRun.workflowRun.auditEvents[0]?.data?.pinnedStorageId).toBeUndefined();
  });

  it("P4.5 distinguishes a present host from a queued order after both presence and the lease expire", async () => {
    const test = await managedFixture();
    cleanup.push(test.close);
    const host = test.device("nas"), viewer = test.device();
    await host.start();
    await viewer.joinCinema();
    const slot = await host.slot();
    const submit = () => viewer.s.route("115:home", { op: "track_movie",
      target: { mediaType: "movie", tmdbId: movie.tmdbId, title: movie.title, candidateId: movie.id } },
    async () => { throw new Error("viewer must not acquire"); });
    test.f.advance(91_000); // The write lease is shorter than the presence window.
    expect(await submit()).toMatchObject({ status: "dispatched_to_peer", peer: { deviceId: slot },
      ticketKey: "acquire:115:home:movie:1311031" });
    test.f.advance(90_000);
    expect(await submit()).toMatchObject({ status: "queued_waiting_for_peer" });
  });

  it("B2: negotiates orderScopeVersion via lease/patrol across host epochs and falls back safely when unnegotiated", async () => {
    const { replica } = await makeHousehold();
    const host = replica("主机");
    await seedDrives(host.repo, host.accountId, ["pan115", "uc"]);
    expect(await host.run(() => host.start())).toMatchObject({ role: "host", enabled: true });
    await host.cycle();
    const rawCfg = JSON.parse((await host.repo.getAccountSetting(host.accountId, SYNC_LOCAL_CONFIG_KEY)) ?? "{}");
    const hostSlot = String(rawCfg.deviceId);
    const hostEpoch = Number(rawCfg.configGeneration ?? 1);
    const hostIncarnation = String(rawCfg.incarnation ?? "");
    const keys = await deriveCinemaKeys(new Uint8Array(32).fill(9));
    const now = Date.now();
    const grant = {
      role: "host" as const, ownerSlot: hostSlot, slot: hostSlot, hostEpoch,
      incarnation: hostIncarnation, keys, verifiedLease: { exp: now + 300_000 },
    } as never;
    const makeClient = (orderScopeVersion?: 1) => ({
      vaultId: keys.vaultId,
      status: async () => ({
        exists: true, serverTime: now, incarnation: hostIncarnation, nextSeq: 1, recordCount: 1, blobBytes: 0,
        quota: { maxRecords: 50000, maxBlobBytes: 1000 },
        ...(orderScopeVersion ? { orderScopeVersion } : {}),
      }),
      putRecord: async () => ({ ok: true, rev: 1, seq: 2, serverTime: now, incarnation: hostIncarnation }),
      request: vi.fn(async (_item: SyncBatchWrite) => ({ ok: true, rev: 1, seq: 3, serverTime: now, incarnation: hostIncarnation })),
    });
    const hostClientOld = makeClient(undefined);
    const oldTicket = await hostTicket({ repo: host.repo, accountId: host.accountId, grant, client: hostClientOld as never });
    expect(oldTicket?.orderScopeVersion).toBeUndefined();
    const hostClientNew = makeClient(1);
    const upgradedTicket = await hostTicket({ repo: host.repo, accountId: host.accountId, grant, client: hostClientNew as never });
    expect(upgradedTicket?.orderScopeVersion).toBe(1);

    // Viewer unnegotiated (stale epoch): auto refuses without calling client.request; explicit omits targetMode.
    const viewer = replica("观影端");
    const viewerGrant = {
      role: "viewer" as const, ownerSlot: "host-slot", slot: "viewer-slot", hostEpoch: 2,
      incarnation: "inc-b2", keys, verifiedLease: { exp: now + 300_000 },
    } as never;
    const viewerClient = makeClient(1);
    await viewer.repo.upsertSyncStateRecord({
      accountId: viewer.accountId, coll: "lease", logicalKey: "patrol", remoteRev: 1,
      localHash: "h", pushedHash: "h", updatedAt: new Date(now).toISOString(), expectedLocalHash: null,
      envelopeJson: JSON.stringify({
        logicalKey: "patrol", deviceId: "host-slot", hlc: `00${now}-0000-host`, deleted: false,
        payload: { holderDeviceId: "host-slot", hostEpoch: 1, expiresAt: now + 90_000, orderId: "old", orderScopeVersion: 1 },
      }),
    });
    const order = {
      op: "track_movie" as const, targetMode: "auto" as const,
      target: { mediaType: "movie" as const, tmdbId: movie.tmdbId, title: movie.title, candidateId: movie.id },
    };
    const staleAuto = await dispatchRequest({ repo: viewer.repo, accountId: viewer.accountId, grant: viewerGrant, client: viewerClient as never }, "115:uid_pan115", order, now);
    expect(staleAuto).toMatchObject({ status: "unsupported", code: "host_upgrade_required" });
    expect(viewerClient.request).not.toHaveBeenCalled();

    const staleExplicit = await dispatchRequest({ repo: viewer.repo, accountId: viewer.accountId, grant: viewerGrant, client: viewerClient as never }, "115:uid_pan115", { ...order, targetMode: "explicit" }, now);
    expect(staleExplicit).toMatchObject({ status: "queued_waiting_for_peer" });
    expect(viewerClient.request).toHaveBeenCalledTimes(1);
    const { openSyncRecord } = await import("@media-track/workflow/sync");
    const sentLegacy = await openSyncRecord(keys, { ...viewerClient.request.mock.calls[0]![0], rev: 1 });
    expect("targetMode" in ((sentLegacy.payload as { order: Record<string, unknown> }).order)).toBe(false);

    // Viewer negotiated (matching hostEpoch + ownerSlot + orderScopeVersion === 1): sends targetMode.
    await viewer.repo.upsertSyncStateRecord({
      accountId: viewer.accountId, coll: "lease", logicalKey: "patrol", remoteRev: 2,
      localHash: "h2", pushedHash: "h2", updatedAt: new Date(now).toISOString(), expectedLocalHash: "h",
      envelopeJson: JSON.stringify({
        logicalKey: "patrol", deviceId: "host-slot", hlc: `00${now}-0001-host`, deleted: false,
        payload: { holderDeviceId: "host-slot", hostEpoch: 2, expiresAt: now + 90_000, orderId: "new", orderScopeVersion: 1 },
      }),
    });
    viewerClient.request.mockClear();
    const okAuto = await dispatchRequest({ repo: viewer.repo, accountId: viewer.accountId, grant: viewerGrant, client: viewerClient as never }, "115:uid_pan115", order, now);
    expect(okAuto).toMatchObject({ status: "dispatched_to_peer", peer: { deviceId: "host-slot", label: "影院主机" } });
    const sentAuto = await openSyncRecord(keys, { ...viewerClient.request.mock.calls[0]![0], rev: 1 });
    expect((sentAuto.payload as { order: { targetMode?: string } }).order.targetMode).toBe("auto");
    for (const [displayName, label] of [[" 家庭 NAS ", "家庭 NAS"], ["https://example.org/", "影院主机"]] as const) {
      const receipt = await dispatchRequest({ repo: viewer.repo, accountId: viewer.accountId, grant: viewerGrant,
        client: viewerClient as never }, "115:uid_pan115", order, now, { lastSeenAt: now, displayName });
      expect(receipt).toMatchObject({ status: "dispatched_to_peer", peer: { deviceId: "host-slot", label } });
    }
  });

  it("B3: cross-drive auto dedup checks season/op coverage instead of swallowing S2, full series, or S2+S3 behind S1", async () => {
    const { replica } = await makeHousehold();
    const host = replica("主机");
    const keys = await deriveCinemaKeys(new Uint8Array(32).fill(11));
    const now = Date.now();
    const ucKey = "uc:u1";
    const panKey = "115:p1";
    await host.repo.upsertSyncStateRecord({
      accountId: host.accountId, coll: "lease", logicalKey: `acquire:${ucKey}:tv:901`, remoteRev: 1,
      localHash: "s1", pushedHash: "s1", updatedAt: new Date(now).toISOString(), expectedLocalHash: null,
      envelopeJson: JSON.stringify({
        logicalKey: `acquire:${ucKey}:tv:901`, deviceId: "host", hlc: `00${now}-0000-host`, deleted: false,
        payload: {
          kind: "acquire", v: 1, requestId: "req-s1", op: "track_season", driveKey: ucKey, targetMode: "auto",
          titleKey: "tv:901", target: { mediaType: "tv", tmdbId: 901, title: "多季测试剧", candidateId: "tmdb_tv_901_s1", seasonNumber: 1 },
          requestedBy: "host", requestedAt: now - 1000, targetDeviceId: null, state: "queued",
          holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 0,
          hostEpoch: 1, orderId: "req-s1",
        } as AcquireTicketPayload,
      }),
    });
    const runLocal = vi.fn(async () => ({ status: "queued" as const, workflowRunId: "run_new" }));
    const heldMap: Record<string, import("./acquisition-router").HeldTicket> = {};
    const runtime: OrderRuntime = {
      repo: host.repo, accountId: host.accountId, deviceId: "host", deviceLabel: "主机", hostEpoch: 1,
      roster: [{
        deviceId: "host", label: "主机", role: "primary", v: 1, slot: "host",
        lastSeenAt: now, online: true, presence: "online", holdsPatrol: true, platformKind: "server",
        routingProtocol: 1, joinedAt: now,
        acquireTargets: [{ driveKey: panKey, channels: ["pan115"] }, { driveKey: ucKey, channels: ["uc"] }],
      }],
      connection: {
        deviceId: "host", keys,
        client: {
          vaultId: keys.vaultId,
          status: async () => ({ exists: true, serverTime: now, incarnation: "inc", nextSeq: 1, recordCount: 1, blobBytes: 0, quota: { maxRecords: 50000, maxBlobBytes: 1000 } }),
          putRecord: async () => ({ ok: true, rev: 1, seq: 2, serverTime: now, incarnation: "inc" }),
        } as never,
      },
      status: async () => ({ exists: true, serverTime: now, incarnation: "inc", nextSeq: 1, recordCount: 1, blobBytes: 0, quota: { maxRecords: 50000, maxBlobBytes: 1000 } }),
      held: async () => ({ ...heldMap }),
      saveHeld: async (key, held) => { heldMap[key] = held; },
      forgetHeld: async (key) => { delete heldMap[key]; },
      remember: async (key, _env, _rev, claim) => { if (claim) heldMap[key] = claim; },
      execute: runLocal,
    };

    // Uncovered requests (S2, track_series, track_remaining [2,3]) MUST execute independently.
    for (const order of [
      { op: "track_season" as const, targetMode: "auto" as const, target: { mediaType: "tv" as const, tmdbId: 901, title: "多季测试剧", candidateId: "tmdb_tv_901_s2", seasonNumber: 2 } },
      { op: "track_series" as const, targetMode: "auto" as const, target: { mediaType: "tv" as const, tmdbId: 901, title: "多季测试剧", candidateId: "tmdb_tv_901_s1" } },
      { op: "track_remaining" as const, targetMode: "auto" as const, target: { mediaType: "tv" as const, tmdbId: 901, title: "多季测试剧", candidateId: "tmdb_tv_901_s1", seasonNumbers: [2, 3] } },
    ]) {
      const res = await routeOrder(runtime, panKey, order, runLocal);
      expect(res).toMatchObject({ status: "queued" });
    }
    expect(runLocal).toHaveBeenCalledTimes(3);

    // Same season S1 MUST still dedupe as already_queued.
    const dup = await routeOrder(runtime, panKey, {
      op: "track_season", targetMode: "auto",
      target: { mediaType: "tv", tmdbId: 901, title: "多季测试剧", candidateId: "tmdb_tv_901_s1", seasonNumber: 1 },
    }, runLocal);
    expect(dup).toMatchObject({ status: "already_queued", ticketKey: `acquire:${ucKey}:tv:901` });
    expect(runLocal).toHaveBeenCalledTimes(3);
  });

  it("B4: real workflow-runtime execution picks credentialed UC over uncredentialed active 115 while staying unpinned", async () => {
    vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "115");
    const { replica } = await makeHousehold();
    const host = replica("主机");
    await host.repo.upsertConnectedStorage({ id: "pan_empty", provider: "pan115", providerUid: "u1", accountId: host.accountId, payload: {}, createdAt: new Date().toISOString() });
    await host.repo.upsertConnectedStorage({ id: "uc_cred", provider: "uc", providerUid: "u2", accountId: host.accountId, payload: fakeCredential("uc"), createdAt: new Date().toISOString() });
    await host.repo.setAccountSettingsBatch(host.accountId, connectorConfig(["pan115", "uc"]));
    const ticket: AcquireTicketPayload = {
      kind: "acquire", v: 1, requestId: "b4-auto", op: "track_movie", driveKey: "115:u1", targetMode: "auto",
      titleKey: `movie:${movie.tmdbId}`, target: { mediaType: "movie", tmdbId: movie.tmdbId, title: movie.title, candidateId: movie.id },
      requestedBy: "viewer", requestedAt: Date.now(), targetDeviceId: null, state: "queued",
      holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 0,
    };
    const res = await host.run(() => executeMediarySyncAcquisition(host.repo, host.accountId, ticket));
    expect(res).toMatchObject({ status: "queued" });
    const runs = await host.active();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.connectedStorageId).toBe("uc_cred");
    expect(runs[0]!.workflowRun.auditEvents[0]?.data?.pinnedStorageId).toBeUndefined();
  });

  it("B5: publishes a syncable terminal failure ticket when an explicit drive is frozen and never runs on another drive", async () => {
    const { replica } = await makeHousehold();
    const host = replica("主机");
    const viewer = replica("观影端");
    const ids = await seedDrives(host.repo, host.accountId, ["pan115", "uc"]);
    expect(await host.run(() => host.start())).toMatchObject({ role: "host", enabled: true });
    await host.cycle();
    await viewer.join();
    await viewer.cycle();

    const viewerUc = (await viewer.repo.listConnectedStorages(viewer.accountId)).find(d => d.provider === "uc")!.id;
    // Viewer submits explicit UC request BEFORE seeing host freeze UC.
    const ordered = await viewer.run(() => queueCandidateTracking(movie.id, viewerUc, viewer.accountId, { title: movie.title }));
    expect(ordered).toMatchObject({ status: "dispatched_to_peer" });

    // Host freezes UC (use the mounted partition's drive ID) while keeping pan115 active.
    const hostUc = (await host.repo.listConnectedStorages(host.accountId)).find(d => d.provider === "uc")!;
    void ids;
    await host.repo.setConnectedStorageStatus(hostUc.id, "frozen", "expired", new Date().toISOString());
    await host.cycle();

    expect(await host.active()).toHaveLength(0);
    await viewer.cycle();
    const viewerTickets = await viewer.allTickets();
    const failedTicket = viewerTickets.find(t => t.ticket.driveKey === "uc:uid_uc" && t.ticket.titleKey === `movie:${movie.tmdbId}`);
    expect(failedTicket).toBeDefined();
    expect(failedTicket!.ticket.state).toBe("failed");
    expect(failedTicket!.ticket.outcome?.code).toBe("drive_frozen");
    expect(failedTicket!.ticket.outcome?.message).toMatch(/已掉线|未更换其他网盘/);
  });
});
