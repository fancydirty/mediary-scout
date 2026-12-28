import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID as accountId, ensureVirtualEmbyToken, setVirtualEmbyEnabled,
  PLAYBACK_TICKS_PER_SECOND as TICKS, type WorkflowRepository } from "@media-track/workflow";
import { managedFixture, type ManagedFixture } from "../../../lib/sync/test-worker";
import { managedFor } from "../../../lib/sync/v2-access";
import { getVirtualEmbyCatalogCache } from "../../../lib/virtual-emby-proxy";
import { POST as save } from "../../api/playback/progress/route";
import { GET, POST, DELETE } from "./route";

vi.mock("@media-track/workflow", async original => {
  const actual = await original<typeof import("@media-track/workflow")>();
  return {
    ...actual,
    ensureVirtualEmbyToken: vi.fn(actual.ensureVirtualEmbyToken),
    handleVirtualEmbyRequest: vi.fn(actual.handleVirtualEmbyRequest),
  };
});
vi.mock("server-only", () => ({}));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("../../../lib/agent-api/auth", () => ({ verifyAgentApiToken: async () => true }));
vi.mock("../../../lib/workflow-runtime", async original => ({
  ...await original<typeof import("../../../lib/workflow-runtime")>(),
  getWorkflowRepository: () => repository, getCurrentAccountId: async () => accountId, isRemoteRequest: () => false,
  getVirtualEmbyTmdbImageBaseUrl: () => "", ensureVirtualEmbyTmdbEnrichment: async () => {},
}));

let repository: WorkflowRepository;
let fixture: ManagedFixture;
let token: string;
const item = { accountId, mediaType: "movie", tmdbId: 550, seasonNumber: 1, episodeNumber: 1 } as const;
const current = () => repository.getPlaybackProgress!(item);
const progress = "Sessions/Playing/Progress";
const stopped = "Sessions/Playing/Stopped";
const mark = "Users/me/PlayedItems/mov_550";

async function request(path: string, seconds: number, fields: Record<string, unknown> = {}, remove = false) {
  const route = remove ? DELETE : POST;
  return route(new NextRequest("http://localhost/emby/" + path, {
    method: remove ? "DELETE" : "POST", headers: { "x-emby-token": token, "content-type": "application/json" },
    body: JSON.stringify({ ItemId: "mov_550", PositionTicks: seconds * TICKS, RunTimeTicks: 7200 * TICKS, ...fields }),
  }), { params: Promise.resolve({ path: path.split("?")[0]!.split("/") }) });
}
beforeEach(async () => {
  fixture = await managedFixture();
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
  const host = fixture.device("nas");
  repository = host.repo;
  await host.start();
  await setVirtualEmbyEnabled(repository, true);
  token = await ensureVirtualEmbyToken(repository, accountId);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fixture.close();
});

it("wakes a managed NAS only on authenticated, saved boundaries and ignores stale, ping and sub-floor reports", async () => {
  const service = managedFor(repository)!;
  const wake = vi.spyOn(service, "wakeProgressSync").mockImplementation(() => {});
  const valid = token;
  token = "invalid";
  expect((await request(progress, 60)).status).toBe(401);
  token = valid;
  expect((await request("Sessions/Playing/Ping", 80)).status).toBe(204);
  expect((await request(progress, 2, { IsPaused: true })).status).toBe(204);
  expect(wake).not.toHaveBeenCalled();
  const session = { PlaySessionId: "one" };
  await request(progress, 30, { ...session, SequenceNumber: 1 });
  await request(progress, 180, { ...session, SequenceNumber: 3 });
  await request(stopped, 60, { ...session, SequenceNumber: 2 });
  expect((await current())?.positionTicks).toBe(180 * TICKS);
  expect(wake).toHaveBeenCalledTimes(1);
  await request(progress, 195, { ...session, IsPaused: true, SequenceNumber: 4 });
  await request(stopped, 200, { ...session, SequenceNumber: 5 });
  expect(wake).toHaveBeenCalledTimes(3);
  expect((await request(mark, 0)).status).toBe(200);
  expect((await current())?.played).toBe(true);
  expect((await request(mark, 0, {}, true)).status).toBe(200);
  expect(await current()).toMatchObject({ positionTicks: 0, played: false });
  expect(wake).toHaveBeenCalledTimes(5);
  const write = vi.spyOn(await service.currentRepository(), "commitPlaybackReport").mockRejectedValueOnce(Error("db offline"));
  await expect(request(progress, 60)).rejects.toThrow("db offline");
  expect(wake).toHaveBeenCalledTimes(5);
  write.mockRestore();
  // The original anonymous probe was retired by the named session and
  // subsequent manual mark. A late pause must not undo that mark.
  await request("Users/me/PlayingItems/mov_550/Progress?isPaused=true", 65);
  expect(wake).toHaveBeenCalledTimes(5);
  expect(await current()).toMatchObject({ positionTicks: 0, played: false });
  await request("Users/me/PlayingItems/mov_550", 0);
  await request("Users/me/PlayingItems/mov_550/Progress", 60);
  expect(wake).toHaveBeenCalledTimes(6);
  await request("Users/me/PlayingItems/mov_550/Progress?isPaused=true", 65);
  expect(wake).toHaveBeenCalledTimes(7);
  expect((await current())?.positionTicks).toBe(65 * TICKS);
});

it("pushes an Emby finish then a 30s rewatch to another SQLite partition with a fresh reset HLC, and reads a Web edit back", async () => {
  const host = managedFor(repository)!;
  const viewer = fixture.device();
  await viewer.login();
  await viewer.s.action({ op: "join-viewer" });
  const slot = (await host.summary()).devices!.find(d => d.self)!.slot;
  const logicalKey = "personal:" + slot + ":movie:550:s1:e1";
  const state = () => repository.getSyncStateRecord!({ accountId, coll: "progress", logicalKey });
  async function pushed(played: boolean, position: number) {
    await vi.waitFor(async () => {
      const row = await state();
      expect(row?.pushedHash).toBeTruthy();
      expect(row?.pushedHash).toBe(row?.localHash);
      const { hlc, payload } = JSON.parse(row!.envelopeJson);
      expect(payload).toMatchObject({ played, playCount: 1, positionTicks: String(position * TICKS), resetAt: hlc });
    }, { timeout: 3000 });
    await viewer.s.action({ op: "check" });
    expect(await viewer.repo.getPlaybackProgress!(item)).toMatchObject({ played, positionTicks: position * TICKS, playCount: 1 });
    return JSON.parse((await state())!.envelopeJson).hlc as string;
  }
  await request(progress, 2);
  await host.action({ op: "check" });
  expect(await state()).toBeNull();
  await request(stopped, 6480);
  const finished = await pushed(true, 0);
  await request(progress, 29.99);
  expect(await current()).toMatchObject({ played: true, positionTicks: 0, resetAt: finished });
  await request(progress, 30);
  const replay = await pushed(false, 30);
  expect(replay > finished).toBe(true);
  const invalidate = vi.spyOn(getVirtualEmbyCatalogCache(), "invalidate");
  const saved = await save(new NextRequest("http://localhost/api/playback/progress", {
    method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" },
    body: JSON.stringify({ ...item, positionSeconds: 90, durationSeconds: 7200, event: "pause" }),
  }));
  expect(saved.status).toBe(200);
  expect(invalidate).toHaveBeenCalledWith(accountId);
  await request(progress, 3);
  expect(await current()).toMatchObject({ positionTicks: 90 * TICKS, played: false });
}, 15000);

it("coalesces concurrent wakes, schedules a single trailing check, and stops when offline or unmounted", async () => {
  const host = managedFor(repository)!;
  const { transport, f } = fixture;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let starts = 0;
  const check = () => host.wakeProgressSync(accountId);
  transport.mockImplementation(async (url, init) => {
    if (String(url).includes("/v2/changes?")) {
      starts++;
      if (starts === 1) await gate;
    }
    return f.transport(url, init);
  });
  try {
    for (let i = 0; i < 60; i++) check();
    await vi.waitFor(() => expect(starts).toBe(1));
    for (let i = 0; i < 60; i++) check();
  } finally { release(); }
  await vi.waitFor(() => expect(starts).toBe(2));
  await host.action({ op: "check" });
  expect(starts).toBe(3);
  transport.mockRejectedValue(new TypeError("offline"));
  await host.action({ op: "check" });
  const attempts = transport.mock.calls.length;
  check();
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(transport.mock.calls.length).toBe(attempts);
});

it("blocks all Virtual Emby GET/POST auth and media routes with 403 in demo mode without touching token issuance (R3.22)", async () => {
  const workflow = await import("@media-track/workflow");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
  vi.mocked(workflow.ensureVirtualEmbyToken).mockClear();
  vi.mocked(workflow.handleVirtualEmbyRequest).mockClear();
  const getSettingSpy = vi.spyOn(repository, "getAccountSetting");
  const setIfAbsentSpy = vi.spyOn(repository, "setAccountSettingIfAbsent");

  const calls = [
    GET(new NextRequest("http://localhost/emby/System/Info/Public"), {
      params: Promise.resolve({ path: ["System", "Info", "Public"] }),
    }),
    GET(new NextRequest("http://localhost/emby/Users/me/Items", { headers: { "x-emby-token": token } }), {
      params: Promise.resolve({ path: ["Users", "me", "Items"] }),
    }),
    GET(new NextRequest("http://localhost/emby/Videos/mov_550/stream", { headers: { "x-emby-token": token } }), {
      params: Promise.resolve({ path: ["Videos", "mov_550", "stream"] }),
    }),
    POST(new NextRequest("http://localhost/emby/Users/AuthenticateByName", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ Username: "default", Pw: "" }),
    }), { params: Promise.resolve({ path: ["Users", "AuthenticateByName"] }) }),
    request(progress, 60),
  ];

  const responses = await Promise.all(calls);
  for (const res of responses) {
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).not.toContain(token);
    expect(text).not.toContain("AccessToken");
  }
  expect(workflow.ensureVirtualEmbyToken).not.toHaveBeenCalled();
  expect(workflow.handleVirtualEmbyRequest).not.toHaveBeenCalled();
  expect(getSettingSpy).not.toHaveBeenCalled();
  expect(setIfAbsentSpy).not.toHaveBeenCalled();
});

it("serves POST /emby/Users/{uid}/Items/{itemId}/UserData without 404 warnings or mutating R6.01 progress, and emits /Videos/ DirectStreamUrl (EMBY-TICKET-02)", async () => {
  const service = managedFor(repository)!;
  const activeRepo = await service.currentRepository();
  await activeRepo.upsertConnectedStorage({
    id: "cs_550",
    accountId,
    provider: "pan115",
    providerUid: "u550",
    label: "115",
    payload: { cookie: "UID=1; CID=2; SEID=3" },
    createdAt: "2026-12-28T00:00:00.000Z",
  });
  await activeRepo.saveWorkflowRunSnapshot({
    accountId,
    connectedStorageId: "cs_550",
    title: {
      id: "tmdb_movie_550",
      tmdbId: 550,
      type: "movie",
      title: "Fight Club",
      originalTitle: "Fight Club",
      year: 1999,
      aliases: [],
      overview: "",
      posterPath: "/fc.jpg",
      backdropPath: null,
      releaseDate: "1999-10-15",
    },
    season: {
      id: "tmdb_movie_550_s1",
      mediaTitleId: "tmdb_movie_550",
      seasonNumber: 1,
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      latestAiredSource: "manual",
      qualityPreference: "4K",
      storageDirectoryId: "dir_550",
      status: "completed",
    },
    workflowRun: {
      id: "run_550",
      kind: "movie_init",
      status: "succeeded",
      trackedSeasonId: "tmdb_movie_550_s1",
      startedAt: "2026-12-28T00:00:00.000Z",
      finishedAt: "2026-12-28T00:01:00.000Z",
      auditEvents: [],
    },
    episodes: [
      {
        trackedSeasonId: "tmdb_movie_550_s1",
        episodeCode: "S01E01",
        airDate: "1999-10-15",
        title: "Fight Club",
        airStatus: "aired",
        obtained: true,
        metadataStatus: "confirmed",
        verifiedFileIds: ["3572405819863467994"],
      },
    ],
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
  await activeRepo.upsertEpisodeCopies!([
    {
      trackedSeasonId: "tmdb_movie_550_s1",
      episodeCode: "S01E01",
      storageId: "cs_550",
      fileIds: ["3572405819863467994"],
      sizeBytes: 1000,
      quality: "4K",
      runId: "run_550",
      recordedAt: "2026-12-28T00:00:00.000Z",
      fileStatus: "present",
      subtitleFiles: [],
      bindingSource: null,
    },
  ]);

  const wake = vi.spyOn(service, "wakeProgressSync").mockImplementation(() => {});
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

  const pbRes = await POST(
    new NextRequest("http://localhost/emby/Items/mov_550/PlaybackInfo", {
      method: "POST",
      headers: { "x-emby-token": token, "content-type": "application/json" },
      body: "{}",
    }),
    { params: Promise.resolve({ path: ["Items", "mov_550", "PlaybackInfo"] }) },
  );
  expect(pbRes.status).toBe(200);
  const pbJson = (await pbRes.json()) as { MediaSources: Array<{ DirectStreamUrl: string; Path: string }> };
  expect(pbJson.MediaSources[0]?.DirectStreamUrl).toMatch(/^\/Videos\/mov_550\/stream\?/);
  expect(pbJson.MediaSources[0]?.DirectStreamUrl).not.toContain("/emby/");
  expect(pbJson.MediaSources[0]?.Path).toBe(pbJson.MediaSources[0]?.DirectStreamUrl);

  await request(progress, 300, { PlaySessionId: "active-emby02", SequenceNumber: 1 });
  wake.mockClear();

  const udPath = "Users/me/Items/mov_550/UserData";
  const udRes = await POST(
    new NextRequest("http://localhost/emby/" + udPath, {
      method: "POST",
      headers: { "x-emby-token": token, "content-type": "application/json" },
      body: JSON.stringify({ Played: true, PlaybackPositionTicks: 0 }),
    }),
    { params: Promise.resolve({ path: udPath.split("/") }) },
  );
  expect(udRes.status).toBe(200);
  expect(await udRes.json()).toMatchObject({ PlaybackPositionTicks: 300 * TICKS, Played: false });
  expect(await current()).toMatchObject({ positionTicks: 300 * TICKS, played: false });
  expect(wake).not.toHaveBeenCalled();
  expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("404 unsupported route"));

  const missingPath = "Users/me/Items/mov_999999/UserData";
  const missingRes = await POST(
    new NextRequest("http://localhost/emby/" + missingPath, {
      method: "POST",
      headers: { "x-emby-token": token, "content-type": "application/json" },
      body: "{}",
    }),
    { params: Promise.resolve({ path: missingPath.split("/") }) },
  );
  expect(missingRes.status).toBe(404);
});
