import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { addOrUpdateConnector, resetConnectorProbeRateLimitForTests } from "../connector-registry";
import {
  DEFAULT_ACCOUNT_ID as accountId,
  type LocalSubtitle,
  type WorkflowRepository,
} from "@media-track/workflow";
import {
  advanceHlcLocal,
  canonicalJsonStringify,
  installationNonce,
  parseSubtitleAnswer,
  sealSubtitleUpload,
  sha256Hex,
  subtitleAnswerKey,
  subtitleQueryKey,
  SyncHttpError,
  type CinemaDataClient,
  type CinemaSubtitleInbox,
  type DeviceGrant,
  type SubtitleQuery,
} from "@media-track/workflow/sync";
import {
  askForSubtitles,
  SubtitleHostBroker,
  type SubtitleCommand,
} from "./subtitle-delegation";
import {
  MAX_SESSION_SUBTITLES,
  SubtitleSession,
  SubtitleSessionQuotaError,
} from "../subtitle-session";
import { managedFixture, type ManagedFixture } from "./test-worker";
import { clearUpdateHold, inFlightCount, setUpdateHold } from "../update-hold";
import { subtitlePermissions, subtitleTracks } from "../subtitle-service";
import { delegatedSubtitleResponse } from "../subtitle-api-auth";
import { GET as searchRoute } from "../../app/api/subtitles/assrt/route";
import { POST as uploadRoute } from "../../app/api/subtitles/route";
import { PATCH as patchSubtitleRoute } from "../../app/api/subtitles/[id]/route";

const srtText = "1\n00:00:01,000 --> 00:00:02,500\n精修测试台词。\n";
const movie = { tmdbId: 42, mediaType: "movie" as const, seasonNumber: 0, episodeCode: "MOVIE" };
const series = { tmdbId: 43, mediaType: "tv" as const, seasonNumber: 1, episodeCode: "S01E01" };

let activeRepo: WorkflowRepository;
let fixture: ManagedFixture | undefined;

vi.mock("server-only", () => ({}));
vi.mock("next/server", async orig => ({ ...await orig<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../workflow-runtime", async orig => ({
  ...await orig<typeof import("../workflow-runtime")>(),
  getWorkflowRepository: () => activeRepo,
  getCurrentAccountId: async () => accountId,
  getActiveWorkspaceScope: async () => ({ accountId, connectedStorageId: null }),
}));

afterEach(async () => {
  clearUpdateHold();
  await fixture?.close();
  fixture = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function seedLibrary(repo: WorkflowRepository) {
  const now = "2026-11-01T01:00:00.000Z";
  await repo.upsertConnectedStorage({
    accountId, provider: "pan115", providerUid: "drive", id: "one",
    payload: { cookie: "fixture" }, createdAt: now, rootCid: "42",
  });
  for (const t of [movie, series]) {
    const id = "tmdb_" + t.mediaType + "_" + t.tmdbId;
    const season = id + "_s1";
    await repo.saveWorkflowRunSnapshot({
      accountId, connectedStorageId: "one",
      title: { id, tmdbId: t.tmdbId, type: t.mediaType, title: "测试作品", originalTitle: "Test", year: 2026, aliases: [] },
      season: {
        id: season, mediaTitleId: id, seasonNumber: 1, status: "active", totalEpisodes: 2, latestAiredEpisode: 2,
        latestAiredSource: "metadata", storageDirectoryId: "100", qualityPreference: "any",
      },
      episodes: [
        { trackedSeasonId: season, episodeCode: t.episodeCode, title: "第一集", airDate: now, airStatus: "aired", obtained: true, metadataStatus: "confirmed", verifiedFileIds: ["123456789012345678"] },
        ...(t.mediaType === "tv" ? [{ trackedSeasonId: season, episodeCode: "S01E02", title: "第二集", airDate: now, airStatus: "aired" as const, obtained: true, metadataStatus: "confirmed" as const, verifiedFileIds: ["123456789012345679"] }] : []),
      ],
      workflowRun: {
        id: "run" + t.tmdbId, kind: t.mediaType === "movie" ? "movie_init" : "type2_init",
        status: "succeeded", trackedSeasonId: season, startedAt: now, finishedAt: now, auditEvents: [],
      },
      resourceSnapshots: [], transferAttempts: [], decisions: [], notifications: [],
    });
  }
}

describe("Stage 2 subtitle refinement regressions", () => {
  async function prepareImport() {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const home = fixture.device();
    activeRepo = home.repo;
    await seedLibrary(home.repo);
    await home.start();

    const viewerSlot = installationNonce();
    const counts: Record<"fetch" | "receipt" | "file" | "confirm" | "answer", number[]> = {
      fetch: [], receipt: [], file: [], confirm: [], answer: [],
    };
    const server: Server = createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/manifest.json") {
        res.end(JSON.stringify({
          protocol: "mediary-connector", protocolVersion: 1,
          name: "本机", version: "1.0.0", capabilities: { media: [], subtitles: "text-v1" },
        }));
      } else if (req.url === "/subtitles/search") {
        res.end(JSON.stringify({
          status: "ok",
          results: [{ ref: "ref_item_1", title: "Show.S01E01.srt", lang: "简体中文" }],
        }));
      } else if (req.url === "/subtitles/fetch") {
        counts.fetch.push(inFlightCount());
        res.end(JSON.stringify({ filename: "Show.S01E01.srt", text: srtText }));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    resetConnectorProbeRateLimitForTests();
    const added = await addOrUpdateConnector(home.repo, accountId, {
      baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
      bearerToken: "conn_secret_123",
    });
    expect(added.ok).toBe(true);

    const ctxBase = await (home.s as unknown as { context: () => Promise<{ client: CinemaDataClient & CinemaSubtitleInbox; grant: DeviceGrant; repo: WorkflowRepository; accountId: string }> }).context();
    const host = { v: 1 as const, hostId: ctxBase.grant.slot, hostEpoch: ctxBase.grant.hostEpoch, incarnation: ctxBase.grant.incarnation };
    const broker = new SubtitleHostBroker();
    const nowMs = home.s.estimatedServerNow();
    const stateRecords = new Map<string, { remoteRev: number; envelopeJson: string; localHash: string; pushedHash: string }>();
    const savedSubs: LocalSubtitle[] = [];

    const storeQuery = async (query: SubtitleQuery) => {
      const logicalKey = subtitleQueryKey(viewerSlot);
      const env = {
        coll: "setting",
        logicalKey,
        deviceId: viewerSlot,
        hlc: advanceHlcLocal(null, nowMs, viewerSlot),
        deleted: false,
        payload: { value: canonicalJsonStringify(query) },
      };
      stateRecords.set(`setting:${logicalKey}`, { remoteRev: 1, envelopeJson: JSON.stringify(env), localHash: "h1", pushedHash: "h1" });
    };

    let failAnswerOnce = false;
    const answers: unknown[] = [];
    const fakeClient = {
      ...ctxBase.client,
      headBlob: async () => true,
      pushBatch: async (items: ReadonlyArray<{ coll: string; ek: string; expectedRev: number; deleted: boolean; ct: string }>) => {
        const item = items[0]!;
        const { openSyncRecord } = await import("@media-track/workflow/sync");
        const opened = await openSyncRecord<{ value?: string }>(ctxBase.grant.keys, { ...item, rev: item.expectedRev + 1 } as Parameters<typeof openSyncRecord>[1]);
        if (opened.logicalKey === subtitleAnswerKey(viewerSlot)) {
          const decoded = JSON.parse(String(opened.payload?.value));
          if (decoded.status === "published") counts.answer.push(inFlightCount());
          if (failAnswerOnce) {
            failAnswerOnce = false;
            if (decoded.status !== "published") {
              throw new Error("Expected published answer before 503, got: " + JSON.stringify(decoded));
            }
            throw new SyncHttpError(503, null, "unavailable");
          }
          answers.push(decoded);
        }
        return { incarnation: ctxBase.grant.incarnation, serverTime: nowMs, results: [{ ok: true as const, rev: item.expectedRev + 1, seq: 1 }] };
      },
    };

    const fakeRepo = new Proxy(home.repo, {
      get(target, prop, receiver) {
        if (prop === "getSyncStateRecord") {
          return async ({ coll, logicalKey }: { coll: string; logicalKey: string }) => {
            if (coll === "subtitle") {
              const all = await home.repo.listAllLocalSubtitles?.(accountId) ?? [];
              const found = [...savedSubs, ...all].find(s => logicalKey.endsWith(s.sha256));
              if (!found) return null;
              return {
                remoteRev: 1,
                localHash: "b1",
                pushedHash: "b1",
                envelopeJson: JSON.stringify({
                  logicalKey,
                  deleted: false,
                  hlc: advanceHlcLocal(null, nowMs, ctxBase.grant.slot), deviceId: ctxBase.grant.slot,
                  payload: { file_name: found.fileName, sha256: found.sha256, media_type: found.mediaType,
                    tmdb_id: found.tmdbId, season_number: found.seasonNumber, episode_code: found.episodeCode },
                }),
              };
            }
            return stateRecords.get(`${coll}:${logicalKey}`) ?? null;
          };
        }
        if (prop === "listLocalSubtitles") return async () => savedSubs;
        if (prop === "setAccountSetting") {
          return async (id: string, key: string, value: string) => {
            if (key === "subtitle_receipt:v1:" + viewerSlot) counts.receipt.push(inFlightCount());
            await target.setAccountSetting(id, key, value);
          };
        }
        if (prop === "upsertLocalSubtitle") {
          return async (sub: LocalSubtitle) => {
            counts.file.push(inFlightCount());
            savedSubs.push(sub);
            return { subtitle: sub, deduplicated: false };
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const runtime = {
      client: fakeClient as unknown as CinemaDataClient & CinemaSubtitleInbox,
      grant: ctxBase.grant,
      repo: fakeRepo,
      profile: home.repo,
      accountId,
      peers: () => [viewerSlot],
      signal: new AbortController().signal,
      now: () => nowMs,
      authorized: () => true,
      replicate: async (pullOnly = false) => {
        if (!pullOnly) counts.confirm.push(inFlightCount());
      },
    };

    await storeQuery({
      ...host, slot: viewerSlot, op: "search", query: "Show", ...series,
      requestId: installationNonce(), deadline: nowMs + 30_000,
    });
    await broker.serve(runtime);
    const searchAnswer = answers.shift() as { status: string; candidates: Array<{ ref: string }> };
    expect(searchAnswer.status).toBe("candidates");
    const ref = searchAnswer.candidates[0]!.ref;

    const importQuery: SubtitleQuery = {
      ...host, slot: viewerSlot, op: "import", ref, ...series,
      requestId: installationNonce(), deadline: nowMs + 30_000,
    };
    await storeQuery(importQuery);
    return { broker, runtime, importQuery, nowMs, storeQuery, counts, answers, failAnswer: () => { failAnswerOnce = true; } };
  }

  it("defers a staged import without a receipt, file or terminal answer when the updater takes the hold during the pull", async () => {
    const { broker, runtime, counts, answers } = await prepareImport();
    const updateHold = await import("../update-hold");
    const checkHold = updateHold.isUpdateHoldActive;
    let countAtCheck = 0;
    vi.spyOn(updateHold, "isUpdateHoldActive").mockImplementation(now => {
      const held = checkHold(now);
      if (held) countAtCheck = inFlightCount();
      return held;
    });
    vi.spyOn(runtime, "replicate").mockImplementationOnce(async () => { setUpdateHold(Date.now()); });
    await broker.serve(runtime);
    expect(countAtCheck).toBeGreaterThan(0);
    expect(counts).toEqual({ fetch: [0], receipt: [], file: [], confirm: [], answer: [] });
    expect(answers).toEqual([]);
    expect(inFlightCount()).toBe(0);
    clearUpdateHold();
    await broker.serve(runtime);
    expect(answers).toMatchObject([{ status: "published" }]);
    expect(counts).toEqual({ fetch: [0, 0], receipt: [1], file: [1], confirm: [1], answer: [1] });
    expect(inFlightCount()).toBe(0);
  });

  it("protects a one-shot upload from inbox consumption through publication, even if a hold arrives after admission", async () => {
    const { broker, runtime, importQuery, storeQuery, counts, answers } = await prepareImport();
    const { ref: _ref, ...request } = importQuery;
    const bytes = Buffer.from(srtText);
    const upload = { ...request, op: "upload" as const, fileName: "Show.S01E01.srt", sizeBytes: bytes.length, sha256: await sha256Hex(bytes) };
    await storeQuery(upload);
    const take = vi.spyOn(runtime.client, "takeSubtitleUpload").mockImplementation(async () => {
      counts.fetch.push(inFlightCount());
      setUpdateHold(Date.now());
      return sealSubtitleUpload(runtime.grant.keys, upload, bytes);
    });
    setUpdateHold(Date.now());
    await broker.serve(runtime);
    expect(take).not.toHaveBeenCalled();
    expect(answers).toEqual([]);
    clearUpdateHold();
    await broker.serve(runtime);
    expect(answers).toMatchObject([{ status: "published" }]);
    expect(counts).toEqual({ fetch: [1], receipt: [1], file: [1], confirm: [1], answer: [1] });
    expect(inFlightCount()).toBe(0);
  });

  it("retries lost answer CAS without re-fetching or expiring candidate ref (High #1)", async () => {
    const { broker, runtime, importQuery, nowMs, storeQuery, counts, answers, failAnswer } = await prepareImport();
    // Import query: first serve publishes files & caches result, then answer CAS fails 503.
    failAnswer();
    const firstErr = await broker.serve(runtime).then(() => null, e => e);
    expect(firstErr, String(firstErr)).toBeInstanceOf(SyncHttpError);
    expect(counts.fetch).toHaveLength(1);
    expect(inFlightCount()).toBe(0);

    // Next tick retries answer CAS directly without re-fetching or returning candidate_expired.
    setUpdateHold(Date.now());
    await broker.serve(runtime);
    expect(answers).toEqual([]);
    clearUpdateHold();
    await broker.serve(runtime);
    expect(counts.fetch).toHaveLength(1);
    expect(counts.answer).toEqual([1, 1]);
    expect(answers).toHaveLength(1);
    expect(parseSubtitleAnswer({ value: JSON.stringify(answers[0]) }, importQuery, nowMs)).toMatchObject({ status: "published" });

    // A brand new requestId reusing the already-consumed ref now returns candidate_expired.
    const replayQuery: SubtitleQuery = {
      ...importQuery, requestId: installationNonce(), deadline: nowMs + 30_000,
    };
    await storeQuery(replayQuery);
    await broker.serve(runtime);
    expect(parseSubtitleAnswer({ value: JSON.stringify(answers[1]) }, replayQuery, nowMs)).toMatchObject({
      status: "error", code: "candidate_expired",
    });
  }, 15_000);

  it("guards confirmation from a durable import receipt after losing the in-memory result", async () => {
    const { broker, runtime, counts, answers, failAnswer } = await prepareImport();
    failAnswer();
    await expect(broker.serve(runtime)).rejects.toBeInstanceOf(SyncHttpError);
    broker.clear();
    setUpdateHold(Date.now());
    await broker.serve(runtime);
    expect(answers).toEqual([]);
    expect(counts.confirm).toEqual([1]);
    clearUpdateHold();
    await broker.serve(runtime);
    expect(answers).toMatchObject([{ status: "published" }]);
    expect(counts).toEqual({ fetch: [0], receipt: [1], file: [1], confirm: [1, 1], answer: [1, 1] });
    expect(inFlightCount()).toBe(0);
  }, 15_000);

  it("uses shared upload deadline and throws unavailable when cancel outcome is unknown (High #2 & Medium #6)", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const home = fixture.device();
    activeRepo = home.repo;
    await seedLibrary(home.repo);
    await home.start();
    const ctx = await (home.s as unknown as { context: () => Promise<{ client: CinemaDataClient & CinemaSubtitleInbox; grant: DeviceGrant; repo: WorkflowRepository; accountId: string }> }).context();
    const slot = installationNonce();
    let nowMs = 1_800_000_000_000;
    let submittedQuery: SubtitleQuery | null = null;
    let cancelAttempts = 0;

    const makeChannel = (opts: { failCancel: boolean; expireDuringStatus: boolean }) => ({
      now: () => nowMs,
      signal: new AbortController().signal,
      step: async <T,>(run: (c: typeof ctx, pull: () => Promise<void>) => Promise<T>): Promise<T> => {
        const fakeGrant: DeviceGrant = { ...ctx.grant, slot, ownerSlot: ctx.grant.slot, role: "viewer" };
        const fakeClient = {
          ...ctx.client,
          putSubtitleUpload: async (_id: string, item: { coll: string; ek: string; expectedRev: number; deleted: boolean; ct: string }) => {
            const { openSyncRecord } = await import("@media-track/workflow/sync");
            const opened = await openSyncRecord<{ value?: string }>(fakeGrant.keys, { ...item, rev: item.expectedRev + 1 } as Parameters<typeof openSyncRecord>[1]);
            submittedQuery = JSON.parse(String(opened.payload?.value));
            return { ok: true, incarnation: fakeGrant.incarnation, rev: item.expectedRev + 1, seq: 1 };
          },
          pushBatch: async () => {
            cancelAttempts++;
            if (opts.failCancel) throw new Error("network down");
            return { incarnation: fakeGrant.incarnation, results: [{ ok: true, rev: 2, seq: 2 }] };
          },
          status: async () => {
            if (opts.expireDuringStatus && submittedQuery) {
              nowMs = submittedQuery.deadline + 100;
              return { incarnation: fakeGrant.incarnation, nextSeq: 99 };
            }
            nowMs += 40_000;
            return { incarnation: fakeGrant.incarnation, nextSeq: 1 };
          },
        };
        const fakeRepo = new Proxy(home.repo, {
          get(target, prop, receiver) {
            if (prop === "getSyncStateRecord") {
              return async ({ logicalKey }: { logicalKey: string }) => {
                if (logicalKey === "subtitle:capabilities:v1") {
                  return {
                    remoteRev: 1, localHash: "a", pushedHash: "a",
                    envelopeJson: JSON.stringify({
                      deleted: false, deviceId: fakeGrant.ownerSlot, logicalKey,
                      payload: { value: JSON.stringify({ v: 1, hostId: fakeGrant.ownerSlot, hostEpoch: fakeGrant.hostEpoch, incarnation: fakeGrant.incarnation, inbox: true, mediaTypes: ["movie"], expiresAt: nowMs + 120_000 }) },
                    }),
                  };
                }
                return null;
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        return run({ client: fakeClient as unknown as CinemaDataClient & CinemaSubtitleInbox, grant: fakeGrant, repo: fakeRepo, accountId }, async () => {});
      },
    });

    const uploadCmd: SubtitleCommand = { ...movie, op: "upload", fileName: "a.srt", data: Buffer.from(srtText) };

    // Unknown cancel outcome -> must throw unavailable (never trigger blind local fallback).
    await expect(askForSubtitles(makeChannel({ failCancel: true, expireDuringStatus: true }), uploadCmd))
      .rejects.toMatchObject({ code: "unavailable" });
    expect(submittedQuery).not.toBeNull();
    expect(submittedQuery!.deadline - 1_800_000_000_000).toBeLessThanOrEqual(35_000);
    expect(cancelAttempts).toBe(1);

    // Confirmed cancel outcome after deadline crossed inside status() -> throws timeout (not partition_changed 403).
    nowMs = 1_800_000_000_000;
    await expect(askForSubtitles(makeChannel({ failCancel: false, expireDuringStatus: true }), uploadCmd))
      .rejects.toMatchObject({ code: "timeout" });
    expect(cancelAttempts).toBe(2);
  });

  it("does not return unhydrated selectedId and falls back to session bytes on upload (High #3)", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const home = fixture.device();
    const viewer = fixture.device();
    activeRepo = viewer.repo;
    await seedLibrary(home.repo);
    await home.start();
    await viewer.s.action({ op: "redeem", ticket: (await home.s.action({ op: "quick" })).quick!.ticket });

    const sha = "a".repeat(64);
    const fakeSub: LocalSubtitle = {
      id: "lsub_" + "b".repeat(24),
      accountId,
      tmdbId: 42,
      mediaType: "movie",
      seasonNumber: 0,
      episodeCode: "MOVIE",
      fileName: "test.srt",
      ext: "srt",
      codec: "subrip",
      language: "zh",
      title: "中文",
      isForced: false,
      isHearingImpaired: false,
      sizeBytes: Buffer.byteLength(srtText),
      sha256: sha,
      storageKey: "movie/42/test.srt",
      source: "upload",
      createdAt: new Date().toISOString(),
    };
    await viewer.repo.upsertLocalSubtitle!(fakeSub).catch(() => {});

    // Stub viewer service methods to simulate published track that fails to hydrate locally.
    vi.spyOn(viewer.s, "ensureLocalSubtitleFile").mockResolvedValue(null);
    vi.spyOn(viewer.s, "requestSubtitle").mockResolvedValue({
      status: "published", hashes: [sha], deduplicatedCount: 0, skippedCount: 0,
    });
    const listSpy = vi.spyOn(viewer.repo, "listLocalSubtitles").mockResolvedValue([fakeSub]);
    const origGetState = viewer.repo.getSyncStateRecord?.bind(viewer.repo);
    const stateSpy = vi.spyOn(viewer.repo, "getSyncStateRecord").mockImplementation(async (args) => {
      if (args.coll === "subtitle" && args.logicalKey.endsWith(sha)) {
        return {
          accountId,
          coll: "subtitle",
          logicalKey: args.logicalKey,
          remoteRev: 1,
          localHash: "h1",
          pushedHash: "h1",
          envelopeJson: JSON.stringify({
            logicalKey: args.logicalKey,
            deleted: false,
            payload: { file_name: fakeSub.fileName, sha256: sha },
          }),
          updatedAt: fakeSub.createdAt,
        };
      }
      return origGetState ? origGetState(args) : null;
    });

    const importRes = await delegatedSubtitleResponse(
      viewer.repo, accountId, { ...movie, op: "import", ref: "a".repeat(43) }, new AbortController().signal,
    );
    const importJson = await importRes.json();
    expect(importJson).toMatchObject({ ok: true, scope: "cinema", hydrationPending: true });
    expect(importJson.selectedId).toBeUndefined();

    const uploadRes = await delegatedSubtitleResponse(
      viewer.repo, accountId, { ...movie, op: "upload", fileName: "fallback.srt", data: Buffer.from(srtText) }, new AbortController().signal,
    );
    const uploadJson = await uploadRes.json();
    expect(uploadJson).toMatchObject({ ok: true, scope: "cinema", hydrationPending: true });
    expect(uploadJson.selectedId).toMatch(/^lsub_[a-f0-9]{24}$/);
    expect(uploadJson.subtitles.some((s: { id: string; origin: string }) => s.id === uploadJson.selectedId && s.origin === "session")).toBe(true);
    stateSpy.mockRestore();
    listSpy.mockRestore();
  });

  it("retains unexpired candidates across searches and bounds per-slot cache (Medium #7)", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const home = fixture.device();
    activeRepo = home.repo;
    await seedLibrary(home.repo);
    await home.repo.setSetting("assrt_token", "tok_test");
    await home.start();
    const ctx = await (home.s as unknown as { context: () => Promise<{ client: CinemaDataClient & CinemaSubtitleInbox; grant: DeviceGrant; repo: WorkflowRepository; accountId: string }> }).context();
    const host = { v: 1 as const, hostId: ctx.grant.slot, hostEpoch: ctx.grant.hostEpoch, incarnation: ctx.grant.incarnation };
    const slot = installationNonce();
    let nowMs = 1_800_000_000_000;
    let searchRound = 0;

    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/sub/search")) {
        searchRound++;
        if (searchRound === 2) return Response.json({}, { status: 503 });
        return Response.json({
          status: 0,
          sub: { subs: [{ id: searchRound, native_name: `Show.${searchRound}.srt`, lang: { desc: "中文" } }] },
        });
      }
      return new Response(srtText, { status: 200 });
    }));

    const broker = new SubtitleHostBroker();
    const state = new Map<string, { remoteRev: number; envelopeJson: string; localHash: string; pushedHash: string }>();
    const answers: Array<{ status: string; candidates?: Array<{ ref: string }>; code?: string }> = [];
    const fakeRepo = new Proxy(home.repo, {
      get(target, prop, receiver) {
        if (prop === "getSyncStateRecord") {
          return async ({ logicalKey }: { logicalKey: string }) => state.get(logicalKey) ?? null;
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const runtime = {
      client: {
        ...ctx.client,
        pushBatch: async (items: ReadonlyArray<{ coll: string; ek: string; expectedRev: number; deleted: boolean; ct: string }>) => {
          const item = items[0]!;
          const { openSyncRecord } = await import("@media-track/workflow/sync");
          const opened = await openSyncRecord<{ value?: string }>(ctx.grant.keys, { ...item, rev: item.expectedRev + 1 } as Parameters<typeof openSyncRecord>[1]);
          if (opened.logicalKey === subtitleAnswerKey(slot)) {
            answers.push(JSON.parse(String(opened.payload?.value)));
          }
          return { incarnation: ctx.grant.incarnation, serverTime: nowMs, results: [{ ok: true as const, rev: item.expectedRev + 1, seq: 1 }] };
        },
      } as unknown as CinemaDataClient & CinemaSubtitleInbox,
      grant: ctx.grant, repo: fakeRepo, profile: home.repo, accountId,
      peers: () => [slot], signal: new AbortController().signal, now: () => nowMs,
      authorized: () => true, replicate: async () => {},
    };
    const putQ = async (q: SubtitleQuery) => {
      const env = {
        coll: "setting",
        logicalKey: subtitleQueryKey(slot),
        deviceId: slot,
        hlc: advanceHlcLocal(null, nowMs, slot),
        deleted: false,
        payload: { value: canonicalJsonStringify(q) },
      };
      state.set(subtitleQueryKey(slot), { remoteRev: 1, envelopeJson: JSON.stringify(env), localHash: "a", pushedHash: "a" });
    };

    // First search returns a candidate ref.
    await putQ({ ...host, slot, op: "search", query: "first", ...series, requestId: installationNonce(), deadline: nowMs + 30_000 });
    await broker.serve(runtime);
    const firstRef = answers.at(-1)!.candidates![0]!.ref;

    // Second search fails with 503 — must NOT drop firstRef.
    nowMs += 10;
    await putQ({ ...host, slot, op: "search", query: "second", ...series, requestId: installationNonce(), deadline: nowMs + 30_000 });
    await broker.serve(runtime);
    expect(answers.at(-1)!.status).toBe("error");

    // Third search succeeds — must still retain firstRef.
    nowMs += 10;
    await putQ({ ...host, slot, op: "search", query: "third", ...series, requestId: installationNonce(), deadline: nowMs + 30_000 });
    await broker.serve(runtime);
    expect(answers.at(-1)!.status).toBe("candidates");

    const candidatesMap = (broker as unknown as { candidates: Map<string, unknown> }).candidates;
    expect(candidatesMap.has(firstRef)).toBe(true);
  });

  it("maps SubtitleSession quota exceeded to session_full (Medium #16)", async () => {
    fixture = await managedFixture();
    const home = fixture.device();
    activeRepo = home.repo;
    await seedLibrary(home.repo);
    const session = new SubtitleSession();
    const ac = new AbortController();
    for (let i = 0; i < MAX_SESSION_SUBTITLES; i++) {
      const m = { tmdbId: 1000 + i, mediaType: "movie" as const, seasonNumber: 0, episodeCode: "MOVIE" };
      const content = `1\n00:00:01,000 --> 00:00:02,000\nLine ${i}\n`;
      await session.attach(home.repo, accountId, m, `sub_${i}.srt`, Buffer.from(content), ac.signal);
    }
    await expect(
      session.attach(home.repo, accountId, movie, "overflow.srt", Buffer.from(srtText), ac.signal),
    ).rejects.toBeInstanceOf(SubtitleSessionQuotaError);
  });

  it("handles aborted and failed searchSubtitleSources cleanly without 500 (Medium #12)", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const home = fixture.device();
    activeRepo = home.repo;
    await seedLibrary(home.repo);
    await home.repo.setSetting("assrt_token", "tok_test");

    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => {
      throw new DOMException("aborted", "TimeoutError");
    }));
    const req = new NextRequest("http://localhost/api/subtitles/assrt?tmdbId=42&mediaType=movie&q=test", {
      headers: { host: "localhost", origin: "http://localhost", "sec-fetch-site": "same-origin" },
    });
    const res = await searchRoute(req);
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ code: "timeout" });
  });

  it("preserves host lookup and online status on session upload without inbox, and skips auto-select for untargeted series ZIP (Medium #9, #10, #11)", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const home = fixture.device();
    activeRepo = home.repo;
    await seedLibrary(home.repo);
    await home.start();

    // Verify independent permission flags: online host with lookup but no inbox.
    const cap = subtitlePermissions("viewer", "movie", false, true, {
      v: 1, hostId: installationNonce(), hostEpoch: 1, incarnation: crypto.randomUUID(),
      mediaTypes: ["movie"], inbox: false, expiresAt: Date.now() + 60_000,
    });
    expect(cap.lookupMode).toBe("host");
    expect(cap.uploadMode).toBe("session");
    expect(cap.hostOnline).toBe(true);

    // Host series ZIP upload with no explicit episodeCode landing only S01E02 must NOT return selectedId.
    const form = new FormData();
    form.set("tmdbId", "43");
    form.set("mediaType", "tv");
    form.set("seasonNumber", "1");
    form.set("allowedSeasons", "1");
    form.set("file", new File([srtText], "Show.S01E02.srt"));
    const res = await uploadRoute(new NextRequest("http://localhost/api/subtitles", {
      method: "POST",
      headers: { host: "localhost", origin: "http://localhost", "sec-fetch-site": "same-origin" },
      body: form,
    }));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.selectedId).toBeUndefined();
  });

  it("bounds requestSubtitle queue and removes aborted waiters immediately (Medium #5)", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const viewer = fixture.device();
    const home = fixture.device();
    await seedLibrary(home.repo);
    await home.start();
    await viewer.s.action({ op: "redeem", ticket: (await home.s.action({ op: "quick" })).quick!.ticket });

    // Hold the first request open until we abort/release.
    let releaseFirst!: () => void;
    fixture.transport.mockImplementation(async (url, init) => {
      if (String(url).includes("/subtitle-inbox/")) {
        await new Promise<void>(resolve => { releaseFirst = resolve; });
      }
      return fixture!.f.transport(url, init);
    });

    const cmd: SubtitleCommand = { ...movie, op: "upload", fileName: "q.srt", data: Buffer.from(srtText) };
    const firstCtrl = new AbortController();
    const p1 = viewer.s.requestSubtitle(accountId, cmd, firstCtrl.signal);
    const queued = Array.from({ length: 4 }, () => {
      const c = new AbortController();
      return { c, p: viewer.s.requestSubtitle(accountId, cmd, c.signal) };
    });
    // 6th concurrent request (1 active + 4 waiting) must be rejected immediately with busy.
    await expect(viewer.s.requestSubtitle(accountId, cmd, new AbortController().signal))
      .rejects.toMatchObject({ code: "busy" });

    // Aborting a queued waiter rejects immediately without waiting for active request.
    queued[0]!.c.abort();
    await expect(queued[0]!.p).rejects.toMatchObject({ name: "AbortError" });

    // Clean up remaining pending requests.
    for (const q of queued.slice(1)) q.c.abort();
    firstCtrl.abort();
    releaseFirst?.();
    await Promise.allSettled([p1, ...queued.map(q => q.p)]);
  });

  it("serializes session default PATCH alongside persistent default writes (Medium #13)", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const home = fixture.device();
    const viewer = fixture.device();
    activeRepo = viewer.repo;
    await seedLibrary(home.repo);
    await home.start();
    await viewer.s.action({ op: "redeem", ticket: (await home.s.action({ op: "quick" })).quick!.ticket });

    const ac = new AbortController();
    const attached = await viewer.s.subtitleSession.attach(
      viewer.repo, accountId, movie, "temp.srt", Buffer.from(srtText), ac.signal,
    );
    const id = attached.savedSubtitles[0]!.id;
    const req = new NextRequest(`http://localhost/api/subtitles/${id}`, {
      method: "PATCH",
      headers: { host: "localhost", origin: "http://localhost", "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify({ isDefault: true }),
    });
    const res = await patchSubtitleRoute(req, { params: Promise.resolve({ id }) });
    expect(res.status).toBe(200);
    expect(viewer.s.subtitleSession.preferences({ accountId, ...movie })).toMatchObject({ "0:MOVIE": id });
  });

  it("checks viewer subtitle files concurrently while preserving row order (Medium #14)", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const home = fixture.device();
    const viewer = fixture.device();
    await seedLibrary(home.repo);
    await home.start();
    await viewer.s.action({ op: "redeem", ticket: (await home.s.action({ op: "quick" })).quick!.ticket });

    const rows: LocalSubtitle[] = Array.from({ length: 12 }, (_, i) => ({
      id: "lsub_" + i.toString(16).padStart(24, "0"),
      accountId, tmdbId: 42, mediaType: "movie", seasonNumber: 0, episodeCode: "MOVIE",
      fileName: `s${i}.srt`, ext: "srt", codec: "subrip", language: "zh", title: `轨 ${i}`,
      isForced: false, isHearingImpaired: false, sizeBytes: 10, sha256: i.toString(16).padStart(64, "0"),
      storageKey: `movie/42/s${i}.srt`, source: "upload",
      createdAt: new Date().toISOString(),
    }));
    vi.spyOn(viewer.repo, "listLocalSubtitles").mockResolvedValue(rows);
    const cap = subtitlePermissions("viewer", "movie", false, true, null);
    const result = await subtitleTracks(viewer.repo, { accountId, tmdbId: 42, mediaType: "movie" }, cap);
    expect(result.map(r => r.id)).toEqual(rows.map(r => r.id));
    expect(result.every(r => r.availability === "needs_network")).toBe(true);
  });

  it("runs host provider fetch outside the exclusive lock (Medium #4)", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const home = fixture.device();
    activeRepo = home.repo;
    await seedLibrary(home.repo);
    await home.repo.setSetting("assrt_token", "tok_test");
    await home.start();

    const ctx = await (home.s as unknown as { context: () => Promise<{ client: CinemaDataClient & CinemaSubtitleInbox; grant: DeviceGrant; repo: WorkflowRepository; accountId: string }> }).context();
    const host = { v: 1 as const, hostId: ctx.grant.slot, hostEpoch: ctx.grant.hostEpoch, incarnation: ctx.grant.incarnation };
    const slot = installationNonce();
    const nowMs = 1_800_000_000_000;
    let lockDepth = 0;
    let providerSawLockDepth = -1;

    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => {
      providerSawLockDepth = lockDepth;
      return Response.json({ status: 0, sub: { subs: [] } });
    }));

    const q: SubtitleQuery = {
      ...host, slot, op: "search", query: "lock-check", ...series,
      requestId: installationNonce(), deadline: nowMs + 30_000,
    };
    const env = {
      coll: "setting",
      logicalKey: subtitleQueryKey(slot),
      deviceId: slot,
      hlc: advanceHlcLocal(null, nowMs, slot),
      deleted: false,
      payload: { value: canonicalJsonStringify(q) },
    };

    const broker = new SubtitleHostBroker();
    const fakeRepo = new Proxy(home.repo, {
      get(target, prop, receiver) {
        if (prop === "getSyncStateRecord") {
          return async ({ logicalKey }: { logicalKey: string }) =>
            logicalKey === subtitleQueryKey(slot)
              ? { remoteRev: 1, envelopeJson: JSON.stringify(env), localHash: "a", pushedHash: "a" }
              : null;
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const baseRuntime = {
      client: {
        ...ctx.client,
        pushBatch: async () => ({ incarnation: ctx.grant.incarnation, serverTime: nowMs, results: [{ ok: true as const, rev: 1, seq: 1 }] }),
      } as unknown as CinemaDataClient & CinemaSubtitleInbox,
      grant: ctx.grant, repo: fakeRepo, profile: home.repo, accountId,
      peers: () => [slot], signal: new AbortController().signal, now: () => nowMs,
      authorized: () => true, replicate: async () => {},
    };
    await broker.serve({
      ...baseRuntime,
      withLock: async fn => {
        lockDepth++;
        try { return await fn(baseRuntime); }
        finally { lockDepth--; }
      },
    });
    expect(providerSawLockDepth).toBe(0);
  });

  it("treats missing deleted field ({}) or null envelopeJson as unconfirmed rather than published", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    fixture = await managedFixture();
    const home = fixture.device();
    activeRepo = home.repo;
    await seedLibrary(home.repo);
    await home.start();

    const server: Server = createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/manifest.json") {
        res.end(JSON.stringify({
          protocol: "mediary-connector", protocolVersion: 1,
          name: "本机", version: "1.0.0", capabilities: { media: [], subtitles: "text-v1" },
        }));
      } else if (req.url === "/subtitles/search") {
        res.end(JSON.stringify({
          status: "ok",
          results: [{ ref: "ref_item_env", title: "Show.S01E01.srt", lang: "简体中文" }],
        }));
      } else if (req.url === "/subtitles/fetch") {
        res.end(JSON.stringify({ filename: "Show.S01E01.srt", text: srtText }));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      resetConnectorProbeRateLimitForTests();
      const added = await addOrUpdateConnector(home.repo, accountId, {
        baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
        bearerToken: "conn_secret_123",
      });
      expect(added.ok).toBe(true);

      const ctx = await (home.s as unknown as { context: () => Promise<{ client: CinemaDataClient & CinemaSubtitleInbox; grant: DeviceGrant; repo: WorkflowRepository; accountId: string }> }).context();
      const host = { v: 1 as const, hostId: ctx.grant.slot, hostEpoch: ctx.grant.hostEpoch, incarnation: ctx.grant.incarnation };
      const nowMs = home.s.estimatedServerNow();

      for (const badEnvelope of [
        "{}",
        "null",
        '{"deleted":false}',
        '{"deleted":false,"logicalKey":"wrong","payload":{"file_name":"x.srt"}}',
        JSON.stringify({ deleted: false, logicalKey: `subtitle:tv:${series.tmdbId}:${series.seasonNumber}:${series.episodeCode}:deadbeef`, payload: {} }),
      ]) {
        const viewerSlot = installationNonce();
        const answers: Array<Record<string, unknown>> = [];
        const stateRecords = new Map<string, { remoteRev: number; envelopeJson: string; localHash: string; pushedHash: string }>();
        const savedSubs: LocalSubtitle[] = [];
        const broker = new SubtitleHostBroker();
        const storeQuery = async (query: SubtitleQuery) => {
          const env = {
            coll: "setting",
            logicalKey: subtitleQueryKey(viewerSlot),
            deviceId: viewerSlot,
            hlc: advanceHlcLocal(null, nowMs, viewerSlot),
            deleted: false,
            payload: { value: canonicalJsonStringify(query) },
          };
          stateRecords.set(`setting:${subtitleQueryKey(viewerSlot)}`, {
            remoteRev: 1, envelopeJson: JSON.stringify(env), localHash: "h1", pushedHash: "h1",
          });
        };
        const fakeClient = {
          ...ctx.client,
          headBlob: async () => true,
          pushBatch: async (items: ReadonlyArray<{ coll: string; ek: string; expectedRev: number; deleted: boolean; ct: string }>) => {
            const item = items[0]!;
            const { openSyncRecord } = await import("@media-track/workflow/sync");
            const opened = await openSyncRecord<{ value?: string }>(ctx.grant.keys, { ...item, rev: item.expectedRev + 1 } as Parameters<typeof openSyncRecord>[1]);
            if (opened.logicalKey === subtitleAnswerKey(viewerSlot)) {
              answers.push(JSON.parse(String(opened.payload?.value)));
            }
            return { incarnation: ctx.grant.incarnation, serverTime: nowMs, results: [{ ok: true as const, rev: item.expectedRev + 1, seq: 1 }] };
          },
        };
        const fakeRepo = new Proxy(home.repo, {
          get(target, prop, receiver) {
            if (prop === "getSyncStateRecord") {
              return async ({ coll, logicalKey }: { coll: string; logicalKey: string }) => {
                if (coll === "subtitle") {
                  const found = savedSubs.find(s => logicalKey.endsWith(s.sha256));
                  if (!found) return null;
                  return { remoteRev: 1, localHash: "b1", pushedHash: "b1", envelopeJson: badEnvelope };
                }
                return stateRecords.get(`${coll}:${logicalKey}`) ?? null;
              };
            }
            if (prop === "upsertLocalSubtitle") {
              return async (sub: LocalSubtitle) => {
                savedSubs.push(sub);
                return { subtitle: sub, deduplicated: false };
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        const runtime = {
          client: fakeClient as unknown as CinemaDataClient & CinemaSubtitleInbox,
          grant: ctx.grant, repo: fakeRepo, profile: home.repo, accountId,
          peers: () => [viewerSlot], signal: new AbortController().signal, now: () => nowMs,
          authorized: () => true, replicate: async () => {},
        };
        await storeQuery({
          ...host, slot: viewerSlot, op: "search", query: "Show", ...series,
          requestId: installationNonce(), deadline: nowMs + 30_000,
        });
        await broker.serve(runtime);
        const searchAnswer = answers.shift() as { status: string; candidates: Array<{ ref: string }> };
        expect(searchAnswer.status).toBe("candidates");
        await storeQuery({
          ...host, slot: viewerSlot, op: "import", ref: searchAnswer.candidates[0]!.ref, ...series,
          requestId: installationNonce(), deadline: nowMs + 30_000,
        });
        await broker.serve(runtime);
        expect(answers).toHaveLength(1);
        expect(answers[0]).toMatchObject({ status: "error", code: "unavailable" });
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 15_000);
});
