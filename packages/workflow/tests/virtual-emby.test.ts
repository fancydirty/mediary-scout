import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  DriveFileNotFoundError,
  EMBY_LIBRARY_IDS,
  InMemoryWorkflowRepository,
  VirtualEmbyCatalogCache,
  buildEmbyItemId,
  createEpisodeStates,
  createVirtualEmbyPlaybackToken,
  encodeEmbyMediaSourceId,
  ensureVirtualEmbyToken,
  handleVirtualEmbyRequest,
  hashPassword,
  loadVirtualEmbyPlayableCounts,
  loadVirtualEmbySettingsSummary,
  normalizeSubtitleScopeKey,
  resolveScopedPlayback,
  resolveTitleGenres,
  regenerateVirtualEmbyToken,
  setVirtualEmbyEnabled,
  subtitleDefaultsSettingKey,
  type ConnectedStorage,
  type LocalSubtitle,
  type MediaTitle,
  type TrackedSeason,
  type VirtualEmbyContext,
} from "../src/index.js";

async function seedCatalog(repo: InMemoryWorkflowRepository, artwork?: Pick<MediaTitle, "posterPath" | "backdropPath">) {
  await repo.createAccount({
    id: DEFAULT_ACCOUNT_ID,
    username: "owner",
    passwordHash: await hashPassword("secret-pass-123"),
    groupId: null,
    isOwner: true,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  await repo.createAccount({
    id: "acct_guest",
    username: "guest",
    passwordHash: await hashPassword("guest-pass-456"),
    groupId: null,
    isOwner: false,
    createdAt: "2026-01-02T00:00:00.000Z",
  });

  await repo.upsertConnectedStorage({
    id: "cs_115",
    accountId: DEFAULT_ACCOUNT_ID,
    provider: "pan115",
    providerUid: "u115",
    label: "主 115",
    payload: { cookie: "UID=1_A1_1" },
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  await repo.upsertConnectedStorage({
    id: "cs_quark",
    accountId: DEFAULT_ACCOUNT_ID,
    provider: "quark",
    providerUid: "uqk",
    label: "夸克盘",
    payload: { cookie: "__uid=q1" },
    createdAt: "2026-01-02T00:00:00.000Z",
  });

  const movieTitle: MediaTitle = {
    id: "tmdb_movie_550",
    tmdbId: 550,
    type: "movie",
    title: "搏击俱乐部",
    originalTitle: "Fight Club",
    year: 1999,
    aliases: [],
    releaseDate: "1999-10-15",
    posterPath: "/fc-poster.jpg",
    backdropPath: "/fc-bg.jpg",
    overview: "Rule #1",
  };
  const movieSeason: TrackedSeason = {
    id: "tmdb_movie_550_movie",
    mediaTitleId: movieTitle.id,
    seasonNumber: 1,
    status: "completed",
    qualityPreference: "4K",
    storageDirectoryId: "dir_m",
    totalEpisodes: 1,
    latestAiredEpisode: 1,
    latestAiredSource: "manual",
  };
  await repo.saveWorkflowRunSnapshot({
    accountId: DEFAULT_ACCOUNT_ID,
    connectedStorageId: "cs_115",
    title: movieTitle,
    season: movieSeason,
    workflowRun: {
      id: "run_m1",
      kind: "movie_init",
      status: "succeeded",
      trackedSeasonId: movieSeason.id,
      startedAt: "2026-11-20T00:00:00.000Z",
      finishedAt: "2026-11-20T00:01:00.000Z",
      auditEvents: [],
    },
    episodes: [
      {
        trackedSeasonId: movieSeason.id,
        episodeCode: "S01E01",
        airDate: "1999-10-15",
        title: "Fight Club",
        airStatus: "aired",
        obtained: true,
        metadataStatus: "confirmed",
        verifiedFileIds: ["f_115_fc"],
      },
    ],
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
  await repo.upsertEpisodeCopies([
    {
      trackedSeasonId: movieSeason.id,
      episodeCode: "S01E01",
      storageId: "cs_115",
      fileIds: ["f_115_fc"],
      sizeBytes: 12_000_000_000,
      quality: "4K",
      runId: "run_m1",
      recordedAt: "2026-11-20T00:01:00.000Z",
    },
    {
      trackedSeasonId: movieSeason.id,
      episodeCode: "S01E01",
      storageId: "cs_quark",
      fileIds: ["f_qk_fc"],
      sizeBytes: 8_000_000_000,
      quality: "1080P",
      runId: "run_m2",
      recordedAt: "2026-11-21T00:01:00.000Z",
    },
  ]);

  const tvTitle: MediaTitle = {
    id: "tmdb_tv_1399",
    tmdbId: 1399,
    type: "tv",
    title: "权力的游戏",
    originalTitle: "Game of Thrones",
    year: 2011,
    aliases: [],
    posterPath: "/got-poster.jpg",
    backdropPath: "/got-bg.jpg",
    ...artwork,
  };
  const tvSeason: TrackedSeason = {
    id: "tmdb_tv_1399_s1",
    mediaTitleId: tvTitle.id,
    seasonNumber: 1,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: "dir_tv",
    totalEpisodes: 3,
    latestAiredEpisode: 3,
    latestAiredSource: "metadata",
  };
  await repo.saveWorkflowRunSnapshot({
    accountId: DEFAULT_ACCOUNT_ID,
    connectedStorageId: "cs_115",
    title: tvTitle,
    season: tvSeason,
    workflowRun: {
      id: "run_tv1",
      kind: "type2_init",
      status: "partial",
      trackedSeasonId: tvSeason.id,
      startedAt: "2026-11-22T00:00:00.000Z",
      finishedAt: "2026-11-22T00:01:00.000Z",
      auditEvents: [],
    },
    episodes: createEpisodeStates({
      trackedSeasonId: tvSeason.id,
      seasonNumber: 1,
      totalEpisodes: 3,
      latestAiredEpisode: 3,
    }).map((ep) => ({
      ...ep,
      obtained: ep.episodeCode !== "S01E03",
      verifiedFileIds: ep.episodeCode !== "S01E03" ? [`f_${ep.episodeCode}`] : [],
    })),
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
  await repo.upsertEpisodeCopies([
    {
      trackedSeasonId: tvSeason.id,
      episodeCode: "S01E01",
      storageId: "cs_115",
      fileIds: ["f_S01E01"],
      sizeBytes: 3_000_000_000,
      quality: "4K",
      runId: "run_tv1",
      recordedAt: "2026-11-22T00:01:00.000Z",
    },
    {
      trackedSeasonId: tvSeason.id,
      episodeCode: "S01E02",
      storageId: "cs_quark",
      fileIds: ["f_S01E02_qk"],
      sizeBytes: 2_500_000_000,
      quality: "1080P",
      runId: "run_tv1",
      recordedAt: "2026-11-22T00:02:00.000Z",
    },
  ]);

  await setVirtualEmbyEnabled(repo, true);
  const ownerToken = await ensureVirtualEmbyToken(repo, DEFAULT_ACCOUNT_ID);
  const guestToken = await ensureVirtualEmbyToken(repo, "acct_guest");
  return { ownerToken, guestToken };
}

function makeReq(
  method: string,
  path: string,
  opts?: {
    token?: string;
    authHeader?: string;
    query?: Record<string, string>;
    body?: unknown;
    userAgent?: string;
  },
) {
  const headers = new Headers();
  if (opts?.token) headers.set("X-Emby-Token", opts.token);
  if (opts?.authHeader) headers.set("X-Emby-Authorization", opts.authHeader);
  if (opts?.userAgent) headers.set("User-Agent", opts.userAgent);
  const query = new URLSearchParams(opts?.query ?? {});
  return {
    method,
    pathSegments: path.replace(/^\/+/, "").split("/").filter(Boolean),
    query,
    headers,
    body: opts?.body,
    origin: "http://192.168.1.10:3000",
  };
}

function statusOf(res: Awaited<ReturnType<typeof handleVirtualEmbyRequest>>): number {
  return res.kind === "proxy" || res.kind === "subtitle-proxy" || res.kind === "local-subtitle" ? 200 : res.status;
}

describe("Virtual Emby Server", () => {
  it("uses a per-item ticket for the local player with the server off, including proxy and failover", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repository);
    await setVirtualEmbyEnabled(repository, false);
    const ctx: VirtualEmbyContext = {
      repository,
      resolveDownloadLink: vi.fn(async ({ fileId, storage }) => ({
        url: "https://media.example/" + fileId, headers: {}, supportsRedirect: storage.provider === "pan115",
      })),
    };
    const itemId = "mov_550";
    const ticket = createVirtualEmbyPlaybackToken({ masterToken: ownerToken, itemId, accountId: DEFAULT_ACCOUNT_ID });
    const scan = vi.spyOn(repository, "listTrackedSeasonStates");
    const targeted = vi.spyOn(repository, "listPlaybackSeasons");
    expect(await resolveScopedPlayback({ itemId, ticket }, ctx)).toMatchObject({ kind: "redirect", location: "https://media.example/f_115_fc" });
    expect(await resolveScopedPlayback({ itemId, ticket, mediaSourceId: encodeEmbyMediaSourceId("cs_quark", "f_qk_fc") }, ctx))
      .toMatchObject({ kind: "proxy", fileId: "f_qk_fc" });
    expect(await resolveScopedPlayback({ itemId, ticket, excludeCopyKeys: new Set(["cs_115::f_115_fc"]) }, ctx))
      .toMatchObject({ kind: "proxy", fileId: "f_qk_fc" });
    expect(statusOf(await handleVirtualEmbyRequest(makeReq("GET", "/System/Info/Public"), ctx))).toBe(404);
    expect(statusOf(await handleVirtualEmbyRequest(makeReq("GET", "/Videos/mov_550/stream", { token: ticket }), ctx))).toBe(404);
    expect(statusOf(await resolveScopedPlayback({ itemId: "mov_551", ticket }, ctx))).toBe(401);
    expect(statusOf(await resolveScopedPlayback({ itemId, ticket: ownerToken }, ctx))).toBe(401);
    await regenerateVirtualEmbyToken(repository, DEFAULT_ACCOUNT_ID);
    expect(statusOf(await resolveScopedPlayback({ itemId, ticket }, ctx))).toBe(401);
    expect(ctx.resolveDownloadLink).toHaveBeenCalledTimes(3);
    expect(scan).not.toHaveBeenCalled();
    expect(targeted).toHaveBeenCalledTimes(3);
    expect(targeted).toHaveBeenCalledWith({ accountId: DEFAULT_ACCOUNT_ID, mediaType: "movie", tmdbId: 550 });
  });

  it("targets only the requested season for Range requests, falling back only without the capability", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { ownerToken: token } = await seedCatalog(repository);
    const scan = vi.spyOn(repository, "listTrackedSeasonStates");
    const targeted = vi.spyOn(repository, "listPlaybackSeasons");
    const ctx: VirtualEmbyContext = {
      repository,
      resolveDownloadLink: async ({ fileId }) => ({ url: "https://media.example/" + fileId, headers: {}, supportsRedirect: true }),
    };
    const stream = (season: number) => {
      const req = makeReq("GET", `/Videos/ep_tv_1399_${season}_1/stream`, { token });
      req.headers.set("Range", "bytes=1024-");
      return handleVirtualEmbyRequest(req, ctx);
    };
    const expected = { kind: "redirect", location: "https://media.example/f_S01E01" };
    expect(await stream(1)).toMatchObject(expected);
    expect(await stream(2)).toMatchObject({ status: 404 });
    expect(targeted.mock.calls).toEqual([1, 2].map(seasonNumber => [
      { accountId: DEFAULT_ACCOUNT_ID, mediaType: "tv", tmdbId: 1399, seasonNumber },
    ]));
    expect(scan).not.toHaveBeenCalled();
    Object.defineProperty(repository, "listPlaybackSeasons", { value: undefined, configurable: true });
    expect(await stream(1)).toMatchObject(expected);
    expect(await stream(2)).toMatchObject({ status: 404 });
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("returns 404 for all endpoints when disabled", async () => {
    const repo = new InMemoryWorkflowRepository();
    const res = await handleVirtualEmbyRequest(makeReq("GET", "/System/Info/Public"), {
      repository: repo,
      resolveDownloadLink: vi.fn(),
    });
    expect(res.kind).toBe("json");
    expect(statusOf(res)).toBe(404);
  });

  it("按媒体类型和编号读取图片，命中和未命中都不再遍历全库", async () => {
    const lookup = vi.fn(async (type: string, id: number) =>
      type === "movie" && id === 550 ? { posterPath: "/poster.jpg", backdropPath: "/bg.jpg" } : null);
    const repository = Object.assign(new InMemoryWorkflowRepository(), { getTrackedArtwork: lookup });
    await seedCatalog(repository);
    const scan = vi.spyOn(repository, "listAllTrackedSeasonStates");
    const ctx = { repository, resolveDownloadLink: vi.fn() };
    const image = (id: string, kind: string) =>
      handleVirtualEmbyRequest(makeReq("GET", `/Items/${id}/Images/${kind}`), ctx);
    expect(await image("mov_550", "Primary")).toMatchObject({ tmdbImage: { size: "w500", fileName: "poster.jpg" } });
    expect(await image("mov_550", "Backdrop")).toMatchObject({ tmdbImage: { size: "w1280", fileName: "bg.jpg" } });
    expect(await image("tv_550", "Primary")).toMatchObject({ status: 404 });
    expect(await image("sea_an_550_1", "Primary")).toMatchObject({ status: 404 });
    expect(await image("mov_999", "Primary")).toMatchObject({ status: 404 });
    expect(lookup.mock.calls).toEqual([["movie", 550], ["movie", 550], ["tv", 550], ["anime", 550], ["movie", 999]]);
    expect(scan).not.toHaveBeenCalled();
  });

  it("handles public handshake, AuthenticateByName (password + token), token revocation, and account isolation", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken, guestToken } = await seedCatalog(repo);
    const ctx = { repository: repo, resolveDownloadLink: vi.fn() };

    // Duplicated /emby/emby prefix normalizes cleanly
    const pub = await handleVirtualEmbyRequest(makeReq("GET", "/emby/System/Info/Public"), ctx);
    expect(pub.kind).toBe("json");
    expect(statusOf(pub)).toBe(200);
    if (pub.kind === "json") {
      expect((pub.body as Record<string, unknown>)["ServerName"]).toContain("Mediary Scout");
      expect((pub.body as Record<string, unknown>)["Id"]).toMatch(/^[0-9a-f]{32}$/);
    }

    // Wrong password rejected (fail-closed)
    const badAuth = await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/AuthenticateByName", { body: { Username: "owner", Pw: "wrong" } }),
      ctx,
    );
    expect(statusOf(badAuth)).toBe(401);

    // Login with scrypt password succeeds and returns account Emby token
    const passAuth = await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/AuthenticateByName", { body: { Username: "owner", Pw: "secret-pass-123" } }),
      ctx,
    );
    expect(statusOf(passAuth)).toBe(200);
    if (passAuth.kind === "json") {
      expect((passAuth.body as Record<string, unknown>)["AccessToken"]).toBe(ownerToken);
    }

    // Login with Emby token as password also succeeds (zero-password single-user path!)
    const tokAuth = await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/AuthenticateByName", { body: { Username: "owner", Pw: ownerToken } }),
      ctx,
    );
    expect(statusOf(tokAuth)).toBe(200);

    // Multi-user isolation: guest sees 0 movies/series, owner sees 1 movie + 1 series
    const ownerCounts = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Counts", { token: ownerToken }),
      ctx,
    );
    const guestCounts = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Counts", { token: guestToken }),
      ctx,
    );
    if (ownerCounts.kind === "json" && guestCounts.kind === "json") {
      expect((ownerCounts.body as Record<string, number>)["MovieCount"]).toBe(1);
      expect((ownerCounts.body as Record<string, number>)["SeriesCount"]).toBe(1);
      expect((ownerCounts.body as Record<string, number>)["EpisodeCount"]).toBe(2);
      expect((guestCounts.body as Record<string, number>)["MovieCount"]).toBe(0);
    }

    // Regenerating token immediately revokes old token
    const freshToken = await regenerateVirtualEmbyToken(repo, DEFAULT_ACCOUNT_ID);
    const revoked = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Counts", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(revoked)).toBe(401);
    const restored = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Counts", {
        authHeader: `MediaBrowser Client="Infuse", Device="AppleTV", Token="${freshToken}"`,
      }),
      ctx,
    );
    expect(statusOf(restored)).toBe(200);
  });

  it("serves Views, Items, Latest (bare array), Seasons, Episodes, PlaybackInfo multi-drive sources, and TMDB images", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    const ctx = { repository: repo, resolveDownloadLink: vi.fn() };

    const views = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Views", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(views)).toBe(200);
    if (views.kind === "json") {
      const items = (views.body as { Items: Array<{ Id: string }> }).Items;
      expect(items.map((i) => i.Id)).toEqual([EMBY_LIBRARY_IDS.movies, EMBY_LIBRARY_IDS.tv]);
    }

    // Latest MUST return a bare array (Infuse / 网易爆米花 contract)
    const latest = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Items/Latest", { token: ownerToken, query: { ParentId: EMBY_LIBRARY_IDS.movies } }),
      ctx,
    );
    expect(statusOf(latest)).toBe(200);
    if (latest.kind === "json") {
      expect(Array.isArray(latest.body)).toBe(true);
      expect((latest.body as Array<{ Id: string }>)[0]?.Id).toBe("mov_550");
    }

    // Multi-drive movie exposes both 115 (direct 302) and Quark (proxy) in MediaSources
    const pb = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/mov_550/PlaybackInfo", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(pb)).toBe(200);
    if (pb.kind === "json") {
      const sources = (pb.body as { MediaSources: Array<{ Name: string; Id: string }> }).MediaSources;
      expect(sources).toHaveLength(2);
      expect(sources[0]?.Name).toContain("主 115");
      expect(sources[0]?.Name).toContain("直链");
      expect(sources[1]?.Name).toContain("夸克盘");
      expect(sources[1]?.Name).toContain("代理");
    }

    // TV episodes span across 115 (E01) and Quark (E02) seamlessly inside one season!
    const eps = await handleVirtualEmbyRequest(
      makeReq("GET", "/Shows/tv_1399/Episodes", { token: ownerToken, query: { Season: "1" } }),
      ctx,
    );
    expect(statusOf(eps)).toBe(200);
    if (eps.kind === "json") {
      const items = (eps.body as { Items: Array<{ Id: string; IndexNumber: number }> }).Items;
      expect(items.map((e) => e.IndexNumber)).toEqual([1, 2]);
    }

    // Poster redirect works without auth header (standard Emby image fetch behavior)
    const poster = await handleVirtualEmbyRequest(makeReq("GET", "/Items/mov_550/Images/Primary"), ctx);
    expect(poster.kind).toBe("redirect");
    if (poster.kind === "redirect") {
      expect(poster.location).toBe("https://image.tmdb.org/t/p/w500/fc-poster.jpg");
    }
  });

  it("permits header-free PikPak original redirects over a public entrance with proxying disabled", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    const source = (await repo.listConnectedStorages(DEFAULT_ACCOUNT_ID)).find(row => row.id === "cs_115")!;
    await repo.upsertConnectedStorage({ ...source, provider: "pikpak", providerUid: "pp",
      payload: { accessToken: "access", refreshToken: "refresh" } });
    const result = await handleVirtualEmbyRequest(
      makeReq("GET", "/Videos/ep_tv_1399_1_1/stream", { token: ownerToken, userAgent: "mpv" }),
      { repository: repo, allowProxyStreams: false, resolveDownloadLink: async ({ storage }) => {
        expect(storage.provider).toBe("pikpak");
        return { url: "https://cdn.example/original", headers: {}, supportsRedirect: true };
      } },
    );
    expect(result).toMatchObject({ kind: "redirect", location: "https://cdn.example/original" });
  });

  it("streams via 302 for 115, proxies for Quark, and lazily marks missing_on_drive + fails over on 404", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);

    // 1. Direct 302 for 115 forwarding player User-Agent
    const resolveDirect = vi.fn(async ({ storage, fileId, userAgent }) => {
      expect(storage.provider).toBe("pan115");
      expect(fileId).toBe("f_S01E01");
      expect(userAgent).toBe("Infuse/8.0");
      return {
        url: "https://cdn.115.example/ep1.mkv",
        headers: { "User-Agent": "Infuse/8.0" },
        supportsRedirect: true,
        userAgentBound: true,
      };
    });
    const r1 = await handleVirtualEmbyRequest(
      makeReq("GET", "/Videos/ep_tv_1399_1_1/stream", { token: ownerToken, userAgent: "Infuse/8.0" }),
      { repository: repo, resolveDownloadLink: resolveDirect },
    );
    expect(r1.kind).toBe("redirect");
    if (r1.kind === "redirect") {
      expect(r1.location).toBe("https://cdn.115.example/ep1.mkv");
    }

    // 2. Proxy directive for Quark
    const resolveQuark = vi.fn(async ({ storage }) => {
      expect(storage.provider).toBe("quark");
      return {
        url: "https://dl.quark.example/ep2.mkv",
        headers: { Cookie: "__puus=fresh", Referer: "https://pan.quark.cn/" },
        supportsRedirect: false,
      };
    });
    const r2 = await handleVirtualEmbyRequest(
      makeReq("GET", "/Videos/ep_tv_1399_1_2/stream", { token: ownerToken }),
      { repository: repo, resolveDownloadLink: resolveQuark },
    );
    expect(r2.kind).toBe("proxy");

    // 3. Lazy invalidation + cross-drive failover on Fight Club (115 deleted -> falls over to Quark!)
    const resolveFailover = vi.fn(async ({ storage, fileId }) => {
      if (storage.id === "cs_115") {
        throw new DriveFileNotFoundError("pan115", fileId, "deleted by user");
      }
      return {
        url: "https://dl.quark.example/fight-club.mkv",
        headers: { Cookie: "__puus=ok" },
        supportsRedirect: false,
      };
    });
    const r3 = await handleVirtualEmbyRequest(
      makeReq("GET", "/Videos/mov_550/stream", {
        token: ownerToken,
        query: { MediaSourceId: encodeEmbyMediaSourceId("cs_115", "f_115_fc") },
      }),
      { repository: repo, resolveDownloadLink: resolveFailover, now: () => "2026-11-28T12:00:00.000Z" },
    );
    expect(r3.kind).toBe("proxy");
    if (r3.kind === "proxy") {
      expect(r3.storage.id).toBe("cs_quark");
    }
    // Verify 115 copy is now marked missing_on_drive while episode_states.obtained stays true!
    const copies = await repo.listEpisodeCopies("tmdb_movie_550_movie");
    expect(copies.find((c) => c.storageId === "cs_115")?.fileStatus).toBe("missing_on_drive");
    expect(copies.find((c) => c.storageId === "cs_quark")?.fileStatus ?? "present").toBe("present");
    const state = await repo.getTrackedSeasonState("tmdb_movie_550_movie", {
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_115",
    });
    expect(state?.episodes[0]?.obtained).toBe(true);
  });

  it("marks only the requested season or visible series and returns the same counts as GET", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken: token, guestToken } = await seedCatalog(repo);
    const first = (await repo.listTrackedSeasonStates(DEFAULT_ACCOUNT_ID)).find(s => s.title.type === "tv")!;
    const trackedSeasonId = "tmdb_tv_1399_s2";
    const now = "2026-11-22T00:00:00.000Z";
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID, connectedStorageId: "cs_115", title: first.title,
      season: { ...first.season, id: trackedSeasonId, seasonNumber: 2, totalEpisodes: 1, latestAiredEpisode: 1 },
      workflowRun: { id: "run_tv2", kind: "type2_init", status: "partial", trackedSeasonId,
        startedAt: now, finishedAt: now, auditEvents: [] },
      episodes: createEpisodeStates({ trackedSeasonId, seasonNumber: 2, totalEpisodes: 1, latestAiredEpisode: 1 })
        .map(ep => ({ ...ep, obtained: true, verifiedFileIds: ["s2_file"] })),
      resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
    });
    // S01E03 has no legacy 115 fallback. Only a private connection can see this copy.
    await repo.upsertEpisodeCopies([{
      trackedSeasonId: first.season.id, episodeCode: "S01E03", storageId: "cs_quark", fileIds: ["private"],
      sizeBytes: null, quality: null, runId: "run_tv1", recordedAt: now,
    }]);
    const catalogCache = new VirtualEmbyCatalogCache();
    const onProgressBoundary = vi.fn();
    const ctx = { repository: repo, catalogCache, onProgressBoundary, resolveDownloadLink: vi.fn() };
    const mark = (id: string, method: string, allowProxyStreams = true) =>
      handleVirtualEmbyRequest(makeReq(method, `/Users/me/PlayedItems/${id}`, { token }), { ...ctx, allowProxyStreams });
    const get = (id: string, allowProxyStreams = true) =>
      handleVirtualEmbyRequest(makeReq("GET", `/Items/${id}`, { token }), { ...ctx, allowProxyStreams });
    const data = (count: number) => ({ Played: count === 0, UnplayedItemCount: count });
    const series = "tv_1399", season = "sea_tv_1399_1";
    expect(await get(series)).toMatchObject({ body: { UserData: data(4) } });
    const library = vi.spyOn(repo, "listTrackedSeasonStates");
    const enrichments = vi.spyOn(repo, "listTmdbEnrichments");
    const progress = vi.spyOn(repo, "listPlaybackProgress");
    const copies = vi.spyOn(repo, "listEpisodeCopiesForSeasons");
    expect(await mark(season, "POST")).toMatchObject({ status: 200, body: data(0) });
    expect(library).not.toHaveBeenCalled();
    expect(enrichments).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    expect(copies).toHaveBeenCalledExactlyOnceWith([first.season.id]);
    expect(onProgressBoundary).toHaveBeenCalledExactlyOnceWith(DEFAULT_ACCOUNT_ID);
    expect(catalogCache.currentVersion(DEFAULT_ACCOUNT_ID)).toBe(1);
    expect(await get(season)).toMatchObject({ body: { UserData: data(0) } });
    expect(await get(series)).toMatchObject({ body: { UserData: data(1) } });
    expect(await get("sea_tv_1399_2")).toMatchObject({ body: { UserData: data(1) } });
    expect(await mark(series, "POST")).toMatchObject({ status: 200, body: data(0) });
    expect(await mark(season, "DELETE")).toMatchObject({ status: 200, body: data(3) });
    expect(await get(series)).toMatchObject({ body: { UserData: data(3) } });
    expect(await get("sea_tv_1399_2")).toMatchObject({ body: { UserData: data(0) } });
    const hidden = { accountId: DEFAULT_ACCOUNT_ID, mediaType: "tv" as const, tmdbId: 1399, seasonNumber: 1, episodeNumber: 3 };
    const before = await repo.getPlaybackProgress(hidden);
    expect(before).toMatchObject({ played: false, playCount: 1 });
    expect(await mark(series, "POST", false)).toMatchObject({ status: 200, body: data(0) });
    expect(await get(series, false)).toMatchObject({ body: { UserData: data(0), RecursiveItemCount: 3 } });
    expect(await get(series)).toMatchObject({ body: { UserData: data(1) } });
    expect(await repo.getPlaybackProgress(hidden)).toEqual(before);
    const privatePlayback = { ...before!, played: true, playCount: 2, lastPlayedAt: now };
    await repo.upsertPlaybackProgress(privatePlayback);
    expect(await mark(series, "DELETE", false)).toMatchObject({ status: 200, body: data(3) });
    expect(await repo.getPlaybackProgress(hidden)).toEqual(privatePlayback);
    expect(await get(series, false)).toMatchObject({ body: { UserData: data(3) } });
    expect(await get("ep_tv_1399_1_1")).toMatchObject({ body: { UserData: { Played: false, PlayCount: 2 } } });
    expect(await mark("sea_tv_1399_9", "POST")).toMatchObject({ status: 404 });
    expect(await mark("sea_tv_1399_01", "POST")).toMatchObject({ status: 404 });
    expect(await handleVirtualEmbyRequest(makeReq("POST", "/Users/owner/PlayedItems/tv_1399", { token: guestToken }), ctx))
      .toMatchObject({ status: 404 });
    expect(await repo.listPlaybackProgress("acct_guest")).toEqual([]);
    expect(onProgressBoundary).toHaveBeenCalledTimes(5);
    expect(catalogCache.currentVersion(DEFAULT_ACCOUNT_ID)).toBe(5);
  });

  it("uses the same missing-file and proxy visibility as GET for targeted series marks", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken: token } = await seedCatalog(repo);
    const playbackSignal = new AbortController().signal;
    const ctx = { repository: repo, resolveDownloadLink: vi.fn(), allowProxyStreams: false, playbackSignal };
    const mark = () => handleVirtualEmbyRequest(makeReq("POST", "/Users/me/PlayedItems/tv_1399", { token }), ctx);
    const get = () => handleVirtualEmbyRequest(makeReq("GET", "/Items/tv_1399", { token }), ctx);
    const missing = (episodeCode: string) => repo.setEpisodeCopyFileStatus({
      trackedSeasonId: "tmdb_tv_1399_s1", episodeCode, storageId: "cs_115",
      fileStatus: "missing_on_drive", verifiedAt: "2026-11-23T00:00:00Z",
    });
    await missing("S01E01");
    expect(await get()).toMatchObject({ status: 200, body: { RecursiveItemCount: 1 } });
    const copies = vi.spyOn(repo, "listEpisodeCopiesForSeasons");
    const commit = vi.spyOn(repo, "markPlaybackEpisodes");
    expect(await mark()).toMatchObject({ status: 200 });
    expect(copies).toHaveBeenCalledExactlyOnceWith(["tmdb_tv_1399_s1"]);
    expect(commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targets: [{ seasonNumber: 1, episodeNumber: 2 }],
    }));
    expect(commit.mock.calls[0]![0].signal).toBe(playbackSignal);
    await missing("S01E02");
    expect(await get()).toMatchObject({ status: 404 });
    expect(await mark()).toMatchObject({ status: 404 });
    expect(commit).toHaveBeenCalledTimes(1);
    ctx.allowProxyStreams = true;
    expect(await get()).toMatchObject({ status: 200, body: { RecursiveItemCount: 1 } });
    expect(await mark()).toMatchObject({ status: 200 });
  });

  it("aborts a group mark when the account's library changes during catalog resolution", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken: token } = await seedCatalog(repo);
    const controller = new AbortController();
    const commit = vi.spyOn(repo, "markPlaybackEpisodes");
    const list = repo.listEpisodeCopiesForSeasons.bind(repo);
    vi.spyOn(repo, "listEpisodeCopiesForSeasons").mockImplementationOnce(ids => {
      controller.abort();
      return list(ids);
    });
    await expect(handleVirtualEmbyRequest(makeReq("DELETE", "/Users/me/PlayedItems/tv_1399", { token }), {
      repository: repo, playbackSignal: controller.signal, resolveDownloadLink: vi.fn(),
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(commit).not.toHaveBeenCalled();
  });

  it("rejects unsupported or failed group writes without invalidating the catalog or waking sync", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken: token } = await seedCatalog(repo);
    const catalogCache = new VirtualEmbyCatalogCache();
    const onProgressBoundary = vi.fn();
    const ctx = { repository: repo, catalogCache, onProgressBoundary, resolveDownloadLink: vi.fn() };
    const mark = () => handleVirtualEmbyRequest(makeReq("POST", "/Users/me/PlayedItems/tv_1399", { token }), ctx);
    for (const capability of ["listPlaybackSeasons", "listPlaybackProgress"] as const) {
      Object.defineProperty(repo, capability, { value: undefined, configurable: true });
      expect(await mark()).toMatchObject({ kind: "json", status: 501 });
      Reflect.deleteProperty(repo, capability);
    }
    Object.defineProperty(repo, "markPlaybackEpisodes", { value: undefined, configurable: true });
    expect(await mark()).toMatchObject({ kind: "json", status: 501 });
    Object.defineProperty(repo, "markPlaybackEpisodes", { value: vi.fn().mockRejectedValue(new Error("write failed")) });
    await expect(mark()).rejects.toThrow("write failed");
    Object.defineProperty(repo, "upsertPlaybackProgress", { value: undefined });
    expect(await mark()).toMatchObject({ kind: "json", status: 501 });
    expect(onProgressBoundary).not.toHaveBeenCalled();
    expect(catalogCache.currentVersion(DEFAULT_ACCOUNT_ID)).toBe(0);
    expect(await repo.listPlaybackProgress(DEFAULT_ACCOUNT_ID)).toEqual([]);
  });

  it("syncs playback progress, Resume, PlayedItems, and NextUp", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    const ctx = {
      repository: repo,
      resolveDownloadLink: vi.fn(),
      now: () => "2026-11-28T12:30:00.000Z",
    };

    // Report mid-movie progress (30 min / 120 min)
    const prog = await handleVirtualEmbyRequest(
      makeReq("POST", "/Sessions/Playing/Progress", {
        token: ownerToken,
        body: {
          ItemId: buildEmbyItemId({ kind: "movie", tmdbId: 550 }),
          PositionTicks: 18_000_000_000,
          RunTimeTicks: 72_000_000_000,
        },
      }),
      ctx,
    );
    expect(statusOf(prog)).toBe(204);

    // Resume returns Fight Club
    const resume = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Items/Resume", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(resume)).toBe(200);
    if (resume.kind === "json") {
      const items = (resume.body as { Items: Array<{ Id: string; UserData: { PlaybackPositionTicks: number } }> }).Items;
      expect(items).toHaveLength(1);
      expect(items[0]?.Id).toBe("mov_550");
      expect(items[0]?.UserData.PlaybackPositionTicks).toBe(18_000_000_000);
    }

    const resumeMovies = () => handleVirtualEmbyRequest(makeReq("GET", "/Users/u1/Items/Resume", { token: ownerToken }), ctx);
    await handleVirtualEmbyRequest(makeReq("POST", "/Users/u1/PlayedItems/mov_550", { token: ownerToken }), ctx);
    await handleVirtualEmbyRequest(makeReq("POST", "/Sessions/Playing/Progress", {
      token: ownerToken, body: { ItemId: "mov_550", PositionTicks: 30_000_000 },
    }), ctx);
    expect(await resumeMovies()).toMatchObject({ body: { Items: [] } });
    await handleVirtualEmbyRequest(makeReq("POST", "/Sessions/Playing/Progress", {
      token: ownerToken, body: { ItemId: "mov_550", PositionTicks: 150_000_000 },
    }), ctx);
    expect(await resumeMovies()).toMatchObject({ body: { Items: [] } });
    await handleVirtualEmbyRequest(makeReq("POST", "/Sessions/Playing/Progress", {
      token: ownerToken, body: { ItemId: "mov_550", PositionTicks: 300_000_000 },
    }), ctx);
    expect(await resumeMovies()).toMatchObject({ body: { Items: [{
      Id: "mov_550", UserData: { Played: false, PlaybackPositionTicks: 300_000_000, PlayCount: 1 },
    }] } });

    // Mark S01E01 played → NextUp returns S01E02!
    const played = await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/u1/PlayedItems/ep_tv_1399_1_1", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(played)).toBe(200);

    const nextUp = await handleVirtualEmbyRequest(
      makeReq("GET", "/Shows/NextUp", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(nextUp)).toBe(200);
    if (nextUp.kind === "json") {
      const items = (nextUp.body as { Items: Array<{ Id: string }> }).Items;
      expect(items.map((i) => i.Id)).toEqual(["ep_tv_1399_1_2"]);
    }

    // Stopped report with explicit Played: true (no RunTimeTicks) marks played and clears position
    const stopDone = await handleVirtualEmbyRequest(
      makeReq("POST", "/Sessions/Playing/Stopped", {
        token: ownerToken,
        body: { ItemId: "ep_tv_1399_1_2", PositionTicks: 500_000, Played: true },
      }),
      ctx,
    );
    expect(statusOf(stopDone)).toBe(204);
    const saved = await repo.getPlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 1399,
      mediaType: "tv",
      seasonNumber: 1,
      episodeNumber: 2,
    });
    expect(saved?.played).toBe(true);
    expect(saved?.positionTicks).toBe(0);
  });

  it("enforces item-scoped playback tokens, login throttle 429, and accurate playable counts", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    const nowIso = "2026-11-28T12:00:00.000Z";
    const nowMs = Date.parse(nowIso);

    const resolveLink = vi.fn(async () => ({
      url: "https://cdn.115.example/movie.mkv",
      headers: {},
      supportsRedirect: true,
    }));

    const scopedTok = createVirtualEmbyPlaybackToken({
      accountId: DEFAULT_ACCOUNT_ID,
      itemId: "mov_550",
      masterToken: ownerToken,
      nowMs,
    });

    // Scoped token works for its exact item stream...
    const okStream = await handleVirtualEmbyRequest(
      makeReq("GET", "/Videos/mov_550/stream", { query: { api_key: scopedTok } }),
      { repository: repo, resolveDownloadLink: resolveLink, now: () => nowIso },
    );
    expect(okStream.kind).toBe("redirect");

    // ...is REJECTED on another item stream...
    const wrongItem = await handleVirtualEmbyRequest(
      makeReq("GET", "/Videos/ep_tv_1399_1_1/stream", { query: { api_key: scopedTok } }),
      { repository: repo, resolveDownloadLink: resolveLink, now: () => nowIso },
    );
    expect(statusOf(wrongItem)).toBe(401);

    // ...is REJECTED on catalog/Views endpoints...
    const wrongRoute = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Views", { query: { api_key: scopedTok } }),
      { repository: repo, resolveDownloadLink: resolveLink, now: () => nowIso },
    );
    expect(statusOf(wrongRoute)).toBe(401);

    // ...and is immediately invalidated when master token rotates!
    await regenerateVirtualEmbyToken(repo, DEFAULT_ACCOUNT_ID);
    const afterRotate = await handleVirtualEmbyRequest(
      makeReq("GET", "/Videos/mov_550/stream", { query: { api_key: scopedTok } }),
      { repository: repo, resolveDownloadLink: resolveLink, now: () => nowIso },
    );
    expect(statusOf(afterRotate)).toBe(401);

    // Login throttle blocks with 429 + Retry-After before verifying password
    const throttled = await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/AuthenticateByName", { body: { Username: "owner", Pw: "bad" } }),
      {
        repository: repo,
        resolveDownloadLink: resolveLink,
        loginThrottle: {
          check: () => ({ allowed: false, retryAfterSec: 45 }),
          recordFailure: vi.fn(),
          recordSuccess: vi.fn(),
        },
      },
    );
    expect(statusOf(throttled)).toBe(429);
    if (throttled.kind === "json") {
      expect(throttled.headers?.["Retry-After"]).toBe("45");
    }

    // Player-token authentication succeeds when allowed, without resetting password failure counters
    const recordSuccessSpy = vi.fn();
    const rotatedTok = (await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, "virtual_emby_token"))!;
    const playerTokenLogin = await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/AuthenticateByName", { body: { Username: "owner", Pw: rotatedTok } }),
      {
        repository: repo,
        resolveDownloadLink: resolveLink,
        loginThrottle: {
          check: () => ({ allowed: true }),
          recordFailure: vi.fn(),
          recordSuccess: recordSuccessSpy,
        },
      },
    );
    expect(statusOf(playerTokenLogin)).toBe(200);
    expect(recordSuccessSpy).not.toHaveBeenCalled();

    // Playable counts exclude tombstoned copies
    expect(await loadVirtualEmbyPlayableCounts(repo, DEFAULT_ACCOUNT_ID)).toEqual({
      movies: 1,
      series: 1,
      episodes: 2,
    });
    await repo.setEpisodeCopyFileStatus({
      trackedSeasonId: "tmdb_movie_550_movie",
      episodeCode: "S01E01",
      storageId: "cs_115",
      fileStatus: "missing_on_drive",
      verifiedAt: nowIso,
    });
    await repo.setEpisodeCopyFileStatus({
      trackedSeasonId: "tmdb_movie_550_movie",
      episodeCode: "S01E01",
      storageId: "cs_quark",
      fileStatus: "missing_on_drive",
      verifiedAt: nowIso,
    });
    expect(await loadVirtualEmbyPlayableCounts(repo, DEFAULT_ACCOUNT_ID)).toEqual({
      movies: 0,
      series: 1,
      episodes: 2,
    });
  });

  it("hides proxy-only drives (Quark / UC) when allowProxyStreams=false (remote Connect access) while keeping 302 drives", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    const resolveLink = vi.fn(async (input: { storage: { provider: string } }) => ({
      url: `https://cdn.${input.storage.provider}.example/file.mkv`,
      headers: {},
      supportsRedirect: input.storage.provider !== "quark" && input.storage.provider !== "uc",
    }));

    // Seed a Quark-only movie (tmdbId 999) in addition to the existing 115+Quark movie (tmdbId 550)
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_quark",
      title: {
        id: "tmdb_movie_999",
        tmdbId: 999,
        type: "movie",
        title: "Quark Only Film",
        originalTitle: "Quark Only Film",
        year: 2025,
        aliases: [],
        releaseDate: "2025-01-01",
        posterPath: "/q.jpg",
        backdropPath: "/qb.jpg",
        overview: "Only on Quark",
      },
      season: {
        id: "tmdb_movie_999_movie",
        mediaTitleId: "tmdb_movie_999",
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "4K",
        storageDirectoryId: "dir_qm",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "manual",
      },
      workflowRun: {
        id: "run_q_only",
        kind: "movie_init",
        status: "succeeded",
        trackedSeasonId: "tmdb_movie_999_movie",
        startedAt: "2026-11-28T00:00:00.000Z",
        finishedAt: "2026-11-28T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: [
        {
          trackedSeasonId: "tmdb_movie_999_movie",
          episodeCode: "S01E01",
          airDate: "2025-01-01",
          title: "Quark Only Film",
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileIds: ["q_only_fid"],
        },
      ],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repo.upsertEpisodeCopies([
      {
        trackedSeasonId: "tmdb_movie_999_movie",
        episodeCode: "S01E01",
        storageId: "cs_quark",
        fileIds: ["q_only_fid"],
        sizeBytes: 3_000_000_000,
        quality: "4K",
        runId: "run_q_only",
        recordedAt: "2026-11-28T00:00:00.000Z",
      },
    ]);

    // LAN (allowProxyStreams=true): both movies visible, mov_550 has 2 sources (115 + Quark)
    expect(await loadVirtualEmbyPlayableCounts(repo, DEFAULT_ACCOUNT_ID, { allowProxyStreams: true })).toEqual({
      movies: 2,
      series: 1,
      episodes: 2,
    });

    // Remote (allowProxyStreams=false): Quark-only movie hidden, mov_550 keeps ONLY 115
    expect(await loadVirtualEmbyPlayableCounts(repo, DEFAULT_ACCOUNT_ID, { allowProxyStreams: false })).toEqual({
      movies: 1,
      series: 1,
      episodes: 2,
    });
    const readCopies = vi.spyOn(repo, "listEpisodeCopiesForSeasons");
    const summary = await loadVirtualEmbySettingsSummary(repo, DEFAULT_ACCOUNT_ID);
    expect(readCopies).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({
      movies: 2, series: 1, episodes: 2,
      publicCounts: { movies: 1, series: 1, episodes: 2 },
    });
    readCopies.mockRestore();

    const remoteMovies = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Items", {
        token: ownerToken,
        query: { ParentId: "lib_movies" },
      }),
      { repository: repo, resolveDownloadLink: resolveLink, allowProxyStreams: false },
    );
    expect(statusOf(remoteMovies)).toBe(200);
    if (remoteMovies.kind === "json") {
      const items = (remoteMovies.body as { Items: Array<{ Id: string }> }).Items;
      expect(items.map((i) => i.Id)).toEqual(["mov_550"]);
    }

    const remotePlaybackInfo = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/mov_550/PlaybackInfo", { token: ownerToken }),
      { repository: repo, resolveDownloadLink: resolveLink, allowProxyStreams: false },
    );
    expect(statusOf(remotePlaybackInfo)).toBe(200);
    if (remotePlaybackInfo.kind === "json") {
      const sources = (remotePlaybackInfo.body as { MediaSources: Array<{ Name: string }> }).MediaSources;
      expect(sources).toHaveLength(1);
      expect(sources[0]?.Name).toContain("直链");
      expect(sources[0]?.Name).not.toContain("代理");
    }

    // A public path cannot proxy the Quark-only movie. The refusal should
    // describe the available private paths without contacting the drive.
    const remoteQuarkStream = await handleVirtualEmbyRequest(
      makeReq("GET", "/Videos/mov_999/stream", { token: ownerToken }),
      { repository: repo, resolveDownloadLink: resolveLink, allowProxyStreams: false },
    );
    expect(statusOf(remoteQuarkStream)).toBe(403);
    expect(remoteQuarkStream).toMatchObject({
      kind: "json", body: { error: expect.stringMatching(/LAN.*Tailscale.*private relay/i) },
    });
    expect(resolveLink).not.toHaveBeenCalled();

    // Belt-and-suspenders: even if a redirect-provider resolver returns supportsRedirect=false on remote, refuse with 403
    const remoteUnexpectedProxy = await handleVirtualEmbyRequest(
      makeReq("GET", "/Videos/mov_550/stream", { token: ownerToken }),
      {
        repository: repo,
        resolveDownloadLink: async () => ({
          url: "https://cdn.example/no-redirect.mkv",
          headers: {},
          supportsRedirect: false,
        }),
        allowProxyStreams: false,
      },
    );
    expect(statusOf(remoteUnexpectedProxy)).toBe(403);

    // Multi-drive item where 115 copy is deleted on drive while Quark copy still exists on LAN -> 403 (not false 404)
    const remote115GoneQuarkStillPresent = await handleVirtualEmbyRequest(
      makeReq("GET", "/Videos/mov_550/stream", { token: ownerToken }),
      {
        repository: repo,
        resolveDownloadLink: async (input) => {
          throw new DriveFileNotFoundError(input.storage.provider, input.fileId, "deleted on 115");
        },
        allowProxyStreams: false,
      },
    );
    expect(statusOf(remote115GoneQuarkStillPresent)).toBe(403);
  });

  it("exposes exact Bitrate when duration is known, Thumb artwork, and O(1) HMAC-tagged library covers without leaking untagged covers", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    const ctx = {
      repository: repo,
      resolveDownloadLink: vi.fn(),
      tmdbImageBaseUrl: "https://tmdb-proxy.mediaryscout.app/img/t/p",
    };

    // 1. Without real durationTicks, PlaybackInfo omits Container, Bitrate, and fabricated MediaStreams
    const pbBefore = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/mov_550/PlaybackInfo", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(pbBefore)).toBe(200);
    if (pbBefore.kind === "json") {
      const sources = (pbBefore.body as { MediaSources: Array<Record<string, unknown>> }).MediaSources;
      expect(sources[0]?.["Container"]).toBeUndefined();
      expect(sources[0]?.["Bitrate"]).toBeUndefined();
      expect(sources[0]?.["MediaStreams"]).toEqual([]);
    }

    // Once real durationTicks is recorded, Bitrate is computed from exact (sizeBytes, durationTicks)
    await repo.upsertPlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 550,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
      positionTicks: 10_000_000,
      durationTicks: 72_000_000_000, // 7200s = 2h
      played: false,
      playCount: 0,
      lastPlayedAt: "2026-11-28T00:00:00.000Z",
    });
    const pbAfter = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/mov_550/PlaybackInfo", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(pbAfter)).toBe(200);
    if (pbAfter.kind === "json") {
      const sources = (pbAfter.body as { MediaSources: Array<Record<string, unknown>> }).MediaSources;
      expect(sources[0]?.["Bitrate"]).toBe(Math.round((12_000_000_000 * 8) / 7200));
    }

    // 2. Movie DTO carries ImageTags.Thumb and /Images/Thumb resolves to w1280 backdrop
    const movie = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/mov_550", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(movie)).toBe(200);
    if (movie.kind === "json") {
      const tags = (movie.body as { ImageTags: Record<string, string> }).ImageTags;
      expect(tags["Primary"]).toBeTruthy();
      expect(tags["Thumb"]).toBeTruthy();
    }
    const thumb = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/mov_550/Images/Thumb"),
      ctx,
    );
    expect(thumb.kind).toBe("redirect");
    if (thumb.kind === "redirect") {
      expect(thumb.location).toBe("https://tmdb-proxy.mediaryscout.app/img/t/p/w1280/fc-bg.jpg");
    }

    // 3. Views issue a stateless HMAC-authenticated library cover tag; matching tag resolves 302 in O(1),
    //    while untagged, tampered, or wrong-library requests return 404 without DB scanning.
    const views = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Views", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(views)).toBe(200);
    let movieLibTag = "";
    if (views.kind === "json") {
      const items = (views.body as { Items: Array<{ Id: string; ImageTags: Record<string, string> }> }).Items;
      const movLib = items.find((i) => i.Id === "lib_movies");
      movieLibTag = movLib?.ImageTags["Primary"] ?? "";
      expect(movieLibTag).toMatch(/^[A-Za-z0-9_-]+\.[0-9a-f]{16}$/);
    }
    const libCover = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/lib_movies/Images/Primary", { query: { tag: movieLibTag } }),
      ctx,
    );
    expect(libCover.kind).toBe("redirect");
    if (libCover.kind === "redirect") {
      expect(libCover.location).toBe("https://tmdb-proxy.mediaryscout.app/img/t/p/w1280/fc-bg.jpg");
    }
    const untaggedLibCover = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/lib_movies/Images/Primary"),
      ctx,
    );
    expect(statusOf(untaggedLibCover)).toBe(404);
    const wrongLibTag = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/lib_tv/Images/Primary", { query: { tag: movieLibTag } }),
      ctx,
    );
    expect(statusOf(wrongLibTag)).toBe(404);
    const tamperedTag = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/lib_movies/Images/Primary", {
        query: { tag: `${Buffer.from("/evil.jpg").toString("base64url")}.0000000000000000` },
      }),
      ctx,
    );
    expect(statusOf(tamperedTag)).toBe(404);
  });

  it("merges local persistent-volume subtitles across all drives and serves local tracks with 0 cloud drive API calls", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    await repo.upsertLocalSubtitle({
      id: "lsub_111122223333444455556666",
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 550,
      mediaType: "movie",
      seasonNumber: 0,
      episodeCode: "MOVIE",
      fileName: "Fight.Club.1999.chs&eng.ass",
      storageKey: "acct/movie_550/movie/lsub_111122223333444455556666.ass",
      ext: "ass",
      codec: "ass",
      language: "chi",
      title: "简英双语",
      isForced: false,
      isHearingImpaired: false,
      sizeBytes: 42000,
      sha256: "deadbeef",
      source: "assrt",
      sourceRef: "assrt:123",
      createdAt: "2026-11-29T00:00:00.000Z",
    });

    let treeCalls = 0;
    const ctx: VirtualEmbyContext = {
      repository: repo,
      resolveDownloadLink: async () => ({
        url: "https://cdn.example/video.mkv",
        headers: {},
        supportsRedirect: true,
        expiresAtMs: Date.now() + 60_000,
      }),
      listDirectoryTree: async () => {
        treeCalls += 1;
        return [];
      },
    };

    // 1. PlaybackInfo exposes the local subtitle on BOTH 115 AND Quark media sources even with empty drive tree.
    const pb = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/mov_550/PlaybackInfo", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(pb)).toBe(200);
    let deliveryUrl = "";
    const quarkMsId = encodeEmbyMediaSourceId("cs_quark", "f_qk_fc");
    if (pb.kind === "json") {
      const sources = (pb.body as { MediaSources: Array<{ Id: string; MediaStreams: Array<{ Index: number; DeliveryUrl: string; DisplayTitle: string; IsDefault: boolean }> }> }).MediaSources;
      expect(sources.length).toBeGreaterThanOrEqual(2);
      for (const ms of sources) {
        expect(ms.MediaStreams).toHaveLength(1);
        expect(ms.MediaStreams[0]!.DisplayTitle).toBe("简英双语 (ASS)");
        expect(ms.MediaStreams[0]!.IsDefault).toBe(true);
        expect(ms.MediaStreams[0]!.DeliveryUrl).toContain("subFileId=local%3Alsub_111122223333444455556666");
      }
      deliveryUrl = sources[0]!.MediaStreams[0]!.DeliveryUrl;
      expect(sources.some((s) => s.Id === encodeEmbyMediaSourceId("cs_115", "f_115_fc"))).toBe(true);
      expect(sources.some((s) => s.Id === quarkMsId)).toBe(true);
    }

    // 2. Fast-path local subtitle delivery makes ZERO drive listTree calls!
    const scan = vi.spyOn(repo, "listTrackedSeasonStates");
    const targeted = vi.spyOn(repo, "listPlaybackSeasons");
    treeCalls = 0;
    const parsedUrl = new URL(deliveryUrl, "http://localhost");
    const subRes = await handleVirtualEmbyRequest(
      makeReq("GET", parsedUrl.pathname.replace(/^\/emby/, ""), {
        query: Object.fromEntries(parsedUrl.searchParams.entries()),
      }),
      ctx,
    );
    expect(subRes.kind).toBe("local-subtitle");
    expect(scan).not.toHaveBeenCalled();
    expect(targeted).toHaveBeenCalledWith({ accountId: DEFAULT_ACCOUNT_ID, mediaType: "movie", tmdbId: 550 });
    expect(treeCalls).toBe(0);
    if (subRes.kind === "local-subtitle") {
      expect(subRes.subtitle.id).toBe("lsub_111122223333444455556666");
      expect(subRes.contentType).toContain("text/x-ssa");
    }

    // 3. Mismatched format returns 406; cross-item subFileId returns 404.
    const badFmt = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/mov_550/${encodeURIComponent(quarkMsId)}/Subtitles/1/0/Stream.srt`, {
        token: ownerToken,
        query: { subFileId: "local:lsub_111122223333444455556666" },
      }),
      ctx,
    );
    expect(statusOf(badFmt)).toBe(406);

    const crossItem = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/ep_tv_1399_1_1/${encodeURIComponent(encodeEmbyMediaSourceId("cs_115", "f_S01E01"))}/Subtitles/1/0/Stream.ass`, {
        token: ownerToken,
        query: { subFileId: "local:lsub_111122223333444455556666" },
      }),
      ctx,
    );
    expect(statusOf(crossItem)).toBe(404);

    // 4. Index-only request (without subFileId) still resolves the local subtitle cleanly.
    const indexOnly = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/mov_550/${encodeURIComponent(quarkMsId)}/Subtitles/1/0/Stream.ass`, {
        token: ownerToken,
      }),
      ctx,
    );
    expect(indexOnly.kind).toBe("local-subtitle");

    // 5. Out-of-range subtitleIndex on local subFileId fast-path returns 404.
    const outOfRange = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/mov_550/${encodeURIComponent(quarkMsId)}/Subtitles/25/0/Stream.ass`, {
        token: ownerToken,
        query: { subFileId: "local:lsub_111122223333444455556666" },
      }),
      ctx,
    );
    expect(statusOf(outOfRange)).toBe(404);

    // 6. Drive listing failure on index-only request returns 502 (never silently shifts indexes).
    const pan115MsId = encodeEmbyMediaSourceId("cs_115", "f_115_fc");
    const brokenDriveCtx: VirtualEmbyContext = {
      ...ctx,
      listDirectoryTree: async () => {
        throw new Error("drive temporary error");
      },
    };
    const indexWhileDriveDown = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/mov_550/${encodeURIComponent(pan115MsId)}/Subtitles/1/0/Stream.ass`, {
        token: ownerToken,
      }),
      brokenDriveCtx,
    );
    expect(statusOf(indexWhileDriveDown)).toBe(502);

    // 7. DB failure on listLocalSubtitles returns 503 on subtitle stream (never shifts indexes),
    // while PlaybackInfo gracefully falls back to drive tracks.
    const failingRepo = Object.create(repo) as InMemoryWorkflowRepository;
    failingRepo.listLocalSubtitles = async () => {
      throw new Error("db unreachable");
    };
    const brokenDbCtx: VirtualEmbyContext = {
      ...ctx,
      repository: failingRepo,
    };
    const streamWhileDbDown = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/mov_550/${encodeURIComponent(quarkMsId)}/Subtitles/1/0/Stream.ass`, {
        token: ownerToken,
        query: { subFileId: "local:lsub_111122223333444455556666" },
      }),
      brokenDbCtx,
    );
    expect(statusOf(streamWhileDbDown)).toBe(503);
    const pbWhileDbDown = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/mov_550/PlaybackInfo", { token: ownerToken }),
      brokenDbCtx,
    );
    expect(statusOf(pbWhileDbDown)).toBe(200);
  });

  it("honors persisted account_settings subtitle_defaults for IsDefault and DefaultSubtitleStreamIndex on PlaybackInfo and Item detail", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);

    await repo.upsertLocalSubtitle({
      id: "lsub_aaaa11112222333344445555",
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 550,
      mediaType: "movie",
      seasonNumber: 0,
      episodeCode: "MOVIE",
      fileName: "Fight.Club.1999.chs.ass",
      storageKey: "abc/movie_550/movie/lsub_aaaa11112222333344445555.ass",
      ext: "ass",
      codec: "ass",
      language: "chi",
      title: "简体中文",
      isForced: false,
      isHearingImpaired: false,
      sizeBytes: 32000,
      sha256: "sha_chi",
      source: "assrt",
      createdAt: "2026-11-29T00:00:00.000Z",
    });
    await repo.upsertLocalSubtitle({
      id: "lsub_bbbb11112222333344445555",
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 550,
      mediaType: "movie",
      seasonNumber: 0,
      episodeCode: "MOVIE",
      fileName: "Fight.Club.1999.en.sup",
      storageKey: "abc/movie_550/movie/lsub_bbbb11112222333344445555.sup",
      ext: "sup",
      codec: "pgssub",
      language: "eng",
      title: "English",
      isForced: false,
      isHearingImpaired: false,
      sizeBytes: 120000,
      sha256: "sha_sup",
      source: "upload",
      createdAt: "2026-11-29T00:01:00.000Z",
    });

    // Persist explicit preference for the English .sup track (overrides auto Chinese heuristic!)
    await repo.setAccountSetting(
      DEFAULT_ACCOUNT_ID,
      subtitleDefaultsSettingKey("movie", 550),
      JSON.stringify({
        [normalizeSubtitleScopeKey(0, "MOVIE")]: "lsub_bbbb11112222333344445555",
      }),
    );

    const ctx: VirtualEmbyContext = {
      repository: repo,
      resolveDownloadLink: async () => ({
        url: "https://cdn.example/video.mkv",
        headers: {},
        supportsRedirect: true,
        expiresAtMs: Date.now() + 60_000,
      }),
    };

    type StreamCheck = { Index: number; DeliveryUrl: string; IsDefault: boolean };
    type SourceCheck = { DefaultSubtitleStreamIndex?: number; MediaStreams: StreamCheck[] };

    const pb = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/mov_550/PlaybackInfo", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(pb)).toBe(200);
    if (pb.kind === "json") {
      const sources = (pb.body as { MediaSources: SourceCheck[] }).MediaSources;
      expect(sources.length).toBeGreaterThanOrEqual(1);
      for (const ms of sources) {
        const supTrack = ms.MediaStreams.find((s) =>
          s.DeliveryUrl.includes("lsub_bbbb11112222333344445555"),
        );
        const chiTrack = ms.MediaStreams.find((s) =>
          s.DeliveryUrl.includes("lsub_aaaa11112222333344445555"),
        );
        expect(supTrack?.IsDefault).toBe(true);
        expect(chiTrack?.IsDefault).toBe(false);
        expect(ms.DefaultSubtitleStreamIndex).toBe(supTrack?.Index);
      }
    }

    // Item detail endpoint also reflects the persisted default
    const detail = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/mov_550", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(detail)).toBe(200);
    if (detail.kind === "json") {
      const sources = (detail.body as { MediaSources: SourceCheck[] }).MediaSources;
      const ms = sources[0]!;
      const supTrack = ms.MediaStreams.find((s) =>
        s.DeliveryUrl.includes("lsub_bbbb11112222333344445555"),
      );
      const chiTrack = ms.MediaStreams.find((s) =>
        s.DeliveryUrl.includes("lsub_aaaa11112222333344445555"),
      );
      expect(supTrack?.IsDefault).toBe(true);
      expect(chiTrack?.IsDefault).toBe(false);
      expect(ms.DefaultSubtitleStreamIndex).toBe(supTrack?.Index);
    }

    // If the saved default ID no longer exists, gracefully falls back to Chinese heuristic
    await repo.setAccountSetting(
      DEFAULT_ACCOUNT_ID,
      subtitleDefaultsSettingKey("movie", 550),
      JSON.stringify({
        [normalizeSubtitleScopeKey(0, "MOVIE")]: "lsub_deleted_missing_00000000",
      }),
    );
    const pbFallback = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/mov_550/PlaybackInfo", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(pbFallback)).toBe(200);
    if (pbFallback.kind === "json") {
      const sources = (pbFallback.body as { MediaSources: SourceCheck[] }).MediaSources;
      const ms = sources[0]!;
      const chiTrack = ms.MediaStreams.find((s) =>
        s.DeliveryUrl.includes("lsub_aaaa11112222333344445555"),
      );
      const supTrack = ms.MediaStreams.find((s) =>
        s.DeliveryUrl.includes("lsub_bbbb11112222333344445555"),
      );
      expect(chiTrack?.IsDefault).toBe(true);
      expect(supTrack?.IsDefault).toBe(false);
      expect(ms.DefaultSubtitleStreamIndex).toBe(chiTrack?.Index);
    }
  });

  it.each([
    { posterPath: "/got-poster.jpg", backdropPath: "/got-bg.jpg", primary: "db58cabd6875", thumb: "fc1eb6cee327" },
    { posterPath: "/got-poster.jpg", backdropPath: null, primary: "db58cabd6875", thumb: "db58cabd6875" },
    { posterPath: null, backdropPath: "/got-bg.jpg", primary: null, thumb: "fc1eb6cee327" },
    { posterPath: null, backdropPath: null, primary: null, thumb: null },
  ])("keeps series artwork separate from the season poster and episode still ($posterPath, $backdropPath)",
    async ({ posterPath, backdropPath, primary, thumb }) => {
      const repo = new InMemoryWorkflowRepository();
      const { ownerToken: token } = await seedCatalog(repo, { posterPath, backdropPath });
      await repo.upsertTmdbEnrichment({
        tmdbKind: "tv", tmdbId: 1399, seasonNumber: 1, fetchedAt: "2026-11-22T00:00:00.000Z",
        seasonData: {
          seasonNumber: 1, name: "第一季", overview: "", airDate: null, posterPath: "/got-s1-poster.jpg",
          episodes: [{ episodeNumber: 1, name: "第一集", overview: "", airDate: null,
            runtimeMinutes: null, stillPath: "/got-s1e1-still.jpg", voteAverage: null }],
        },
      });
      for (const [id, ownTag] of [["sea_tv_1399_1", "8b96d7bb84b3"], ["ep_tv_1399_1_1", "84eed3168b94"]]) {
        const result = await handleVirtualEmbyRequest(makeReq("GET", `/Items/${id}`, { token }),
          { repository: repo, resolveDownloadLink: vi.fn() });
        expect(result).toMatchObject({ kind: "json", status: 200, body: { ImageTags: { Primary: ownTag } } });
        const body = (result as { body: Record<string, unknown> }).body;
        const parent = Object.fromEntries(Object.entries(body).filter(([key]) =>
          key === "SeriesPrimaryImageTag" || key.startsWith("ParentThumb") || key.startsWith("ParentBackdrop")));
        expect(parent).toStrictEqual({
          ...(primary ? { SeriesPrimaryImageTag: primary } : {}),
          ...(thumb ? { ParentThumbItemId: "tv_1399", ParentThumbImageTag: thumb } : {}),
          ...(backdropPath ? { ParentBackdropItemId: "tv_1399", ParentBackdropImageTags: ["fc1eb6cee327"] } : {}),
        });
      }
    });

  it("exposes cinema-grade TMDB metadata, pre-play duration/bitrate, per-episode stills, season posters, and HMAC-signed person portraits with zero live TMDB calls on library browse", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);

    const warmCalls: Array<{ tmdbKind: string; tmdbId: number; seasonNumber: number }> = [];
    const ctx: VirtualEmbyContext = {
      repository: repo,
      tmdbImageBaseUrl: "https://tmdb-proxy.mediaryscout.app/img/t/p",
      resolveDownloadLink: async () => ({
        url: "https://cdn.example/video.mkv",
        headers: {},
        supportsRedirect: true,
        expiresAtMs: Date.now() + 60_000,
      }),
      ensureTmdbEnrichment: async (targets) => {
        for (const t of targets) {
          warmCalls.push(t);
          if (t.tmdbKind === "movie" && t.tmdbId === 550 && t.seasonNumber === 0) {
            await repo.upsertTmdbEnrichment({
              tmdbKind: "movie",
              tmdbId: 550,
              seasonNumber: 0,
              titleData: {
                tagline: "搏击俱乐部的第一条规则",
                voteAverage: 8.4,
                runtimeMinutes: 139,
                genres: ["剧情", "惊悚"],
                studios: ["Fox 2000 Pictures"],
                people: [
                  { id: 7467, name: "大卫·芬奇", role: "导演", type: "Director", profilePath: "/fincher.jpg" },
                  { id: 819, name: "爱德华·诺顿", role: "Narrator", type: "Actor", profilePath: "/norton.jpg" },
                ],
              },
              fetchedAt: new Date().toISOString(),
            });
          } else if (t.tmdbKind === "tv" && t.tmdbId === 1399 && t.seasonNumber === 0) {
            await repo.upsertTmdbEnrichment({
              tmdbKind: "tv",
              tmdbId: 1399,
              seasonNumber: 0,
              titleData: {
                voteAverage: 8.5,
                runtimeMinutes: 55,
                status: "Ended",
                releaseDate: "2011-04-17",
                genres: ["奇幻", "剧情"],
                studios: ["HBO"],
                people: [
                  { id: 22970, name: "彼得·丁拉基", role: "Tyrion Lannister", type: "Actor", profilePath: "/tyrion.jpg" },
                ],
              },
              fetchedAt: new Date().toISOString(),
            });
          } else if (t.tmdbKind === "tv" && t.tmdbId === 1399 && t.seasonNumber === 1) {
            await repo.upsertTmdbEnrichment({
              tmdbKind: "tv",
              tmdbId: 1399,
              seasonNumber: 1,
              seasonData: {
                seasonNumber: 1,
                name: "权力的游戏 第一季",
                overview: "凛冬将至。",
                airDate: "2011-04-17",
                posterPath: "/got-s1-poster.jpg",
                episodes: [
                  {
                    episodeNumber: 1,
                    name: "凛冬将至",
                    overview: "北境之王迎接国王到访。",
                    airDate: "2011-04-17",
                    runtimeMinutes: 62,
                    stillPath: "/got-s1e1-still.jpg",
                    voteAverage: 8.1,
                  },
                ],
              },
              fetchedAt: new Date().toISOString(),
            });
          }
        }
      },
    };

    // 1. Library browse, series folder listing, and unknown season ParentId NEVER trigger live TMDB calls!
    const browseRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items", { token: ownerToken, query: { ParentId: "lib_movies" } }),
      ctx,
    );
    expect(statusOf(browseRes)).toBe(200);
    const seriesFolderRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items", { token: ownerToken, query: { ParentId: "tv_1399" } }),
      ctx,
    );
    expect(statusOf(seriesFolderRes)).toBe(200);
    const unknownSeasonRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items", { token: ownerToken, query: { ParentId: "sea_tv_999999_1" } }),
      ctx,
    );
    expect(statusOf(unknownSeasonRes)).toBe(200);
    expect(warmCalls).toHaveLength(0);

    // 2. Opening a single Movie warms once and immediately returns rich cinema metadata + pre-play duration/bitrate!
    const movRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/mov_550", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(movRes)).toBe(200);
    expect(warmCalls).toHaveLength(1);
    let personImageTag = "";
    if (movRes.kind === "json") {
      const m = movRes.body as Record<string, unknown>;
      expect(m["CommunityRating"]).toBe(8.4);
      expect(m["Genres"]).toEqual(["剧情", "惊悚"]);
      expect(m["Taglines"]).toEqual(["搏击俱乐部的第一条规则"]);
      expect((m["Studios"] as Array<{ Name: string }>).map((s) => s.Name)).toEqual(["Fox 2000 Pictures"]);
      expect(m["RunTimeTicks"]).toBe(139 * 60 * 10_000_000);
      const sources = m["MediaSources"] as Array<Record<string, unknown>>;
      expect(sources[0]?.["RunTimeTicks"]).toBe(139 * 60 * 10_000_000);
      expect(sources[0]?.["Bitrate"]).toBe(Math.round((12_000_000_000 * 8) / (139 * 60)));
      const people = m["People"] as Array<{ Id: string; Name: string; Type: string; PrimaryImageTag?: string }>;
      expect(people[0]?.Id).toBe("person_7467");
      expect(people[1]?.Name).toBe("爱德华·诺顿");
      personImageTag = people[1]?.PrimaryImageTag ?? "";
      expect(personImageTag).toMatch(/^[A-Za-z0-9_-]+\.[0-9a-f]{16}$/);
    }

    // 3. Person portrait redirect works ONLY with a valid HMAC tag bound to that personId.
    const personImg = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/person_819/Images/Primary", { query: { tag: personImageTag } }),
      ctx,
    );
    expect(personImg.kind).toBe("redirect");
    if (personImg.kind === "redirect") {
      expect(personImg.location).toBe("https://tmdb-proxy.mediaryscout.app/img/t/p/w342/norton.jpg");
    }
    const wrongPersonImg = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/person_7467/Images/Primary", { query: { tag: personImageTag } }),
      ctx,
    );
    expect(statusOf(wrongPersonImg)).toBe(404);
    const untaggedPersonImg = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/person_819/Images/Primary"),
      ctx,
    );
    expect(statusOf(untaggedPersonImg)).toBe(404);

    // 4. Opening Series + Seasons + Episodes returns Status, Season poster/overview, and Episode title/overview/still!
    const seriesRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/tv_1399", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(seriesRes)).toBe(200);
    if (seriesRes.kind === "json") {
      const s = seriesRes.body as Record<string, unknown>;
      expect(s["Status"]).toBe("Ended");
      expect(s["CommunityRating"]).toBe(8.5);
      expect((s["Studios"] as Array<{ Name: string }>).map((st) => st.Name)).toEqual(["HBO"]);
    }

    const epsRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Shows/tv_1399/Episodes", { token: ownerToken, query: { Season: "1" } }),
      ctx,
    );
    expect(statusOf(epsRes)).toBe(200);
    if (epsRes.kind === "json") {
      const items = (epsRes.body as { Items: Array<Record<string, unknown>> }).Items;
      expect(items[0]?.["Name"]).toBe("凛冬将至");
      expect(items[0]?.["Overview"]).toBe("北境之王迎接国王到访。");
      expect(items[0]?.["CommunityRating"]).toBe(8.1);
      expect(items[0]?.["RunTimeTicks"]).toBe(62 * 60 * 10_000_000);
    }

    // 5. Season poster redirects to w500 and episode Primary redirects to w1280 still_path!
    const seasonPoster = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/sea_tv_1399_1/Images/Primary"),
      ctx,
    );
    expect(seasonPoster.kind).toBe("redirect");
    if (seasonPoster.kind === "redirect") {
      expect(seasonPoster.location).toBe("https://tmdb-proxy.mediaryscout.app/img/t/p/w500/got-s1-poster.jpg");
    }

    const epStill = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/ep_tv_1399_1_1/Images/Primary"),
      ctx,
    );
    expect(epStill.kind).toBe("redirect");
    if (epStill.kind === "redirect") {
      expect(epStill.location).toBe("https://tmdb-proxy.mediaryscout.app/img/t/p/w1280/got-s1e1-still.jpg");
    }

    // 6. Untracked TMDB ID cannot leak cached images (returns 404).
    const untrackedStill = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/ep_tv_888888_1_1/Images/Primary"),
      ctx,
    );
    expect(statusOf(untrackedStill)).toBe(404);
  });

  it("supports root-level Emby/网易爆米花 compatibility endpoints, dual auth headers, Filters/Filters2, and facet filtering", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    await repo.upsertTmdbEnrichment({
      tmdbKind: "movie",
      tmdbId: 550,
      seasonNumber: 0,
      titleData: {
        tagline: "Rule #1",
        voteAverage: 8.4,
        runtimeMinutes: 139,
        genres: ["剧情", "惊悚"],
        studios: ["Fox 2000 Pictures"],
        people: [{ id: 819, name: "爱德华·诺顿", role: "Narrator", type: "Actor", profilePath: "/n.jpg" }],
      },
      fetchedAt: new Date().toISOString(),
    });
    const ctx: VirtualEmbyContext = {
      repository: repo,
      resolveDownloadLink: vi.fn(),
      allowProxyStreams: false,
    };

    // 1. System/Info/Public reports root origin (no /emby suffix) and mediabrowser prefix normalizes cleanly
    const pub = await handleVirtualEmbyRequest(makeReq("GET", "/mediabrowser/System/Info/Public"), ctx);
    expect(statusOf(pub)).toBe(200);
    if (pub.kind === "json") {
      const body = pub.body as Record<string, unknown>;
      expect(body["LocalAddress"]).toBe("http://192.168.1.10:3000");
      expect(body["WanAddress"]).toBe("http://192.168.1.10:3000");
      expect(body["LocalAddresses"]).toEqual(["http://192.168.1.10:3000"]);
    }

    // 2. Branding/Configuration is public; AuthenticateByName accepts trimmed token and populates SessionInfo
    const branding = await handleVirtualEmbyRequest(makeReq("GET", "/Branding/Configuration"), ctx);
    expect(statusOf(branding)).toBe(200);
    const authRes = await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/AuthenticateByName", {
        authHeader: 'MediaBrowser Client="Filmly", Device="Android", DeviceId="dev1", Version="2.3.0"',
        body: { Username: "owner", Pw: `  ${ownerToken}  ` },
      }),
      ctx,
    );
    expect(statusOf(authRes)).toBe(200);
    if (authRes.kind === "json") {
      const session = (authRes.body as { SessionInfo: Record<string, unknown> }).SessionInfo;
      expect(session["Client"]).toBe("Filmly");
      expect(session["ApplicationVersion"]).toBe("2.3.0");
      expect(session["PlayState"]).toBeTruthy();
    }

    // 3. When X-Emby-Authorization omits Token, extractEmbyToken falls through to Authorization header
    const dualHeaders = new Headers({
      "X-Emby-Authorization": 'MediaBrowser Client="Filmly", Device="Android", DeviceId="dev1"',
      Authorization: `Emby Token="${ownerToken}"`,
    });
    const endpointRes = await handleVirtualEmbyRequest(
      {
        method: "GET",
        pathSegments: ["System", "Endpoint"],
        query: new URLSearchParams(),
        headers: dualHeaders,
        origin: "https://dirtyfancy.mediaryconnect.app",
      },
      ctx,
    );
    expect(statusOf(endpointRes)).toBe(200);
    if (endpointRes.kind === "json") {
      expect(endpointRes.body).toEqual({ IsLocal: false, IsInNetwork: false });
    }

    // 4. Users list returns ONLY the authenticated user; DisplayPreferences POST & Playing/Ping return 204
    const usersRes = await handleVirtualEmbyRequest(makeReq("GET", "/Users", { token: ownerToken }), ctx);
    expect(statusOf(usersRes)).toBe(200);
    if (usersRes.kind === "json") {
      const users = usersRes.body as Array<{ Name: string }>;
      expect(users).toHaveLength(1);
      expect(users[0]?.Name).toBe("owner");
    }
    expect(
      statusOf(
        await handleVirtualEmbyRequest(makeReq("POST", "/DisplayPreferences/usersettings", { token: ownerToken }), ctx),
      ),
    ).toBe(204);
    expect(
      statusOf(
        await handleVirtualEmbyRequest(makeReq("POST", "/Sessions/Playing/Ping", { token: ownerToken }), ctx),
      ),
    ).toBe(204);

    // 5. User-scoped PlaybackInfo + detail-screen probe routes all return valid 200 payloads
    const userPb = await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/u1/Items/mov_550/PlaybackInfo", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(userPb)).toBe(200);
    for (const probePath of [
      "/Items/mov_550/ThemeMedia",
      "/Users/u1/Items/mov_550/ThemeMedia",
      "/Users/u1/Items/mov_550/Similar",
      "/Items/mov_550/Intros",
      "/Users/u1/Items/mov_550/LocalTrailers",
      "/Items/mov_550/SpecialFeatures",
      "/Items/mov_550/Ancestors",
      "/Movies/mov_550/Similar",
      "/Movies/Recommendations",
      "/Shows/Upcoming",
    ]) {
      const r = await handleVirtualEmbyRequest(makeReq("GET", probePath, { token: ownerToken }), ctx);
      expect(statusOf(r), probePath).toBe(200);
    }

    // 6. Items/Filters & Items/Filters2 return catalog facets; Items honors Genres/Years/PersonIds
    const filters1 = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Filters", { token: ownerToken, query: { ParentId: "lib_movies" } }),
      ctx,
    );
    expect(statusOf(filters1)).toBe(200);
    if (filters1.kind === "json") {
      const b = filters1.body as { Genres: string[]; Years: number[] };
      expect(b.Genres).toEqual(["惊悚", "剧情"]);
      expect(b.Years).toEqual([1999]);
    }
    // Item-scoped ParentId resolves to that item's facets; unknown ParentId returns empty facets.
    const filtersMovie = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Filters", { token: ownerToken, query: { ParentId: "mov_550" } }),
      ctx,
    );
    expect(statusOf(filtersMovie)).toBe(200);
    if (filtersMovie.kind === "json") {
      expect((filtersMovie.body as { Genres: string[] }).Genres).toEqual(["惊悚", "剧情"]);
    }
    const filtersUnknown = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Filters", { token: ownerToken, query: { ParentId: "unknown_parent" } }),
      ctx,
    );
    expect(statusOf(filtersUnknown)).toBe(200);
    if (filtersUnknown.kind === "json") {
      expect((filtersUnknown.body as { Genres: string[]; Years: number[] }).Genres).toEqual([]);
      expect((filtersUnknown.body as { Genres: string[]; Years: number[] }).Years).toEqual([]);
    }
    const filters2 = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Filters2", { token: ownerToken, query: { ParentId: "lib_movies" } }),
      ctx,
    );
    expect(statusOf(filters2)).toBe(200);
    let genreId = "";
    if (filters2.kind === "json") {
      const b = filters2.body as { Genres: Array<{ Name: string; Id: string }> };
      genreId = b.Genres.find((g) => g.Name === "剧情")?.Id ?? "";
      expect(genreId).toMatch(/^genre_/);
    }
    const byGenre = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Items", {
        token: ownerToken,
        query: { ParentId: "lib_movies", GenreIds: genreId, Years: "1999", PersonIds: "person_819" },
      }),
      ctx,
    );
    expect(statusOf(byGenre)).toBe(200);
    if (byGenre.kind === "json") {
      expect((byGenre.body as { Items: Array<{ Id: string }> }).Items.map((i) => i.Id)).toEqual(["mov_550"]);
    }
    const missYear = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Items", {
        token: ownerToken,
        query: { ParentId: "lib_movies", Years: "2025" },
      }),
      ctx,
    );
    if (missYear.kind === "json") {
      expect((missYear.body as { Items: unknown[] }).Items).toHaveLength(0);
    }
  });

  it("coalesces concurrent catalog loads via VirtualEmbyCatalogCache, invalidates on writes, uses cacheOnly on detail GET, and tags tmdbImage refs", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    const catalogCache = new VirtualEmbyCatalogCache({ ttlMs: 8_000 });
    const listSpy = vi.spyOn(repo, "listTrackedSeasonStates");
    const listDirCalls: Array<{ cacheOnly?: boolean }> = [];
    const ctx: VirtualEmbyContext = {
      repository: repo,
      resolveDownloadLink: vi.fn(),
      catalogCache,
      listDirectoryTree: async (input) => {
        listDirCalls.push({ ...(input.cacheOnly !== undefined ? { cacheOnly: input.cacheOnly } : {}) });
        return null;
      },
    };

    // 1. Burst of concurrent sync calls coalesces into ONE DB catalog load.
    await Promise.all([
      handleVirtualEmbyRequest(makeReq("GET", "/Users/u1/Views", { token: ownerToken }), ctx),
      handleVirtualEmbyRequest(makeReq("GET", "/Users/u1/Items/Latest", { token: ownerToken }), ctx),
      handleVirtualEmbyRequest(makeReq("GET", "/Users/u1/Items", { token: ownerToken, query: { ParentId: "lib_movies" } }), ctx),
      handleVirtualEmbyRequest(makeReq("GET", "/Items/Counts", { token: ownerToken }), ctx),
    ]);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // 2. Marking an item played immediately invalidates the catalog cache so the next read sees Played: true.
    await handleVirtualEmbyRequest(makeReq("POST", "/Users/u1/PlayedItems/mov_550", { token: ownerToken }), ctx);
    const afterPlayed = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Items/mov_550", { token: ownerToken }),
      ctx,
    );
    expect(listSpy).toHaveBeenCalledTimes(2);
    if (afterPlayed.kind === "json") {
      expect((afterPlayed.body as { UserData: { Played: boolean } }).UserData.Played).toBe(true);
    }

    // 3. Detail GET passes cacheOnly: true (never blocks on live drive listTree), while PlaybackInfo allows live listing.
    expect(listDirCalls.length).toBeGreaterThan(0);
    expect(listDirCalls.every((c) => c.cacheOnly === true)).toBe(true);
    listDirCalls.length = 0;
    await handleVirtualEmbyRequest(makeReq("POST", "/Items/mov_550/PlaybackInfo", { token: ownerToken }), ctx);
    expect(listDirCalls.length).toBeGreaterThan(0);
    expect(listDirCalls.every((c) => c.cacheOnly === undefined)).toBe(true);

    // 4. Image redirects include structured `tmdbImage` refs for zero-redirect local disk serving.
    const poster = await handleVirtualEmbyRequest(makeReq("GET", "/Items/mov_550/Images/Primary"), ctx);
    expect(poster.kind).toBe("redirect");
    if (poster.kind === "redirect") {
      expect(poster.tmdbImage).toEqual({ size: "w500", fileName: "fc-poster.jpg" });
    }
  });

  it("applies the same resume floor to Filters=IsResumable as Resume for movies and episodes", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    const ctx: VirtualEmbyContext = { repository: repo, resolveDownloadLink: vi.fn() };
    const ticks = 10_000_000;
    // Sub-floor movie (3s / 7200s) and resumable episode (120s / 1440s)
    await repo.upsertPlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 550,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
      positionTicks: 3 * ticks,
      durationTicks: 7200 * ticks,
      played: false,
      playCount: 0,
      lastPlayedAt: "2026-12-01T00:00:00.000Z",
    });
    await repo.upsertPlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 1399,
      mediaType: "tv",
      seasonNumber: 1,
      episodeNumber: 1,
      positionTicks: 120 * ticks,
      durationTicks: 1440 * ticks,
      played: false,
      playCount: 0,
      lastPlayedAt: "2026-12-01T00:01:00.000Z",
    });

    const filtered = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Items", {
        token: ownerToken,
        query: { Recursive: "true", Filters: "IsResumable" },
      }),
      ctx,
    );
    const resume = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Items/Resume", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(filtered)).toBe(200);
    expect(statusOf(resume)).toBe(200);
    const filteredIds = filtered.kind === "json"
      ? (filtered.body as { Items: Array<{ Id: string }> }).Items.map((i) => i.Id)
      : [];
    const resumeIds = resume.kind === "json"
      ? (resume.body as { Items: Array<{ Id: string }> }).Items.map((i) => i.Id)
      : [];
    expect(resumeIds).toEqual(["ep_tv_1399_1_1"]);
    expect(filteredIds).toEqual(resumeIds);
  });

  it("persists manual PlayedItems toggles even when repo omits getPlaybackProgress", async () => {
    const base = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(base);
    const repoWithoutGet = Object.create(base) as InMemoryWorkflowRepository;
    Object.defineProperty(repoWithoutGet, "getPlaybackProgress", { value: undefined });
    const ctx: VirtualEmbyContext = { repository: repoWithoutGet, resolveDownloadLink: vi.fn() };

    const mark = await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/u1/PlayedItems/mov_550", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(mark)).toBe(200);
    expect(await base.getPlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 550,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
    })).toMatchObject({ played: true, playCount: 1 });

    const unmark = await handleVirtualEmbyRequest(
      makeReq("DELETE", "/Users/u1/PlayedItems/mov_550", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(unmark)).toBe(200);
    expect(await base.getPlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 550,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
    })).toMatchObject({ played: false, positionTicks: 0 });
  });

  it("emits base-relative /Videos/ DirectStreamUrl, Path, and DeliveryUrl to prevent /emby/emby duplication (EMBY-TICKET-02)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);
    const localSub: LocalSubtitle = {
      id: "lsub_emby02_0000111122223333",
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 550,
      mediaType: "movie",
      seasonNumber: 0,
      episodeCode: "MOVIE",
      fileName: "Fight.Club.1999.zh-Hans.srt",
      storageKey: "sub_emby02.srt",
      ext: "srt",
      codec: "subrip",
      language: "chi",
      title: "简体中文",
      isForced: false,
      isHearingImpaired: false,
      sizeBytes: 128,
      sha256: "e".repeat(64),
      source: "upload",
      createdAt: "2026-12-28T00:00:00.000Z",
    };
    const origListLocal = repo.listLocalSubtitles?.bind(repo);
    repo.listLocalSubtitles = async (input) => {
      if (input.tmdbId === 550 && input.mediaType === "movie") return [localSub];
      return origListLocal ? origListLocal(input) : [];
    };

    const resolveDownloadLink = vi.fn(async ({ storage, fileId, userAgent }: { storage: ConnectedStorage; fileId: string; userAgent?: string }) => ({
      url: `https://cdn.example.invalid/${storage.provider}/${fileId}`,
      headers: userAgent ? { "User-Agent": userAgent } : {},
      supportsRedirect: storage.provider === "pan115",
    }));
    const ctx: VirtualEmbyContext = { repository: repo, resolveDownloadLink };

    const pb = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/mov_550/PlaybackInfo", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(pb)).toBe(200);
    const detail = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Items/mov_550", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(detail)).toBe(200);

    type SourceDto = {
      DirectStreamUrl: string;
      Path: string;
      MediaStreams: Array<{ DeliveryUrl: string }>;
    };
    const pbSources = (pb.kind === "json" ? (pb.body as { MediaSources: SourceDto[] }).MediaSources : []);
    const detailSources = (detail.kind === "json" ? (detail.body as { MediaSources: SourceDto[] }).MediaSources : []);
    expect(pbSources.length).toBeGreaterThan(0);
    expect(detailSources.length).toBeGreaterThan(0);

    for (const ms of [...pbSources, ...detailSources]) {
      expect(ms.DirectStreamUrl).toMatch(/^\/Videos\/mov_550\/stream\?/);
      expect(ms.DirectStreamUrl).not.toContain("/emby/");
      expect(ms.Path).toBe(ms.DirectStreamUrl);
      expect(ms.MediaStreams.length).toBeGreaterThan(0);
      for (const stream of ms.MediaStreams) {
        expect(stream.DeliveryUrl).toMatch(/^\/Videos\/mov_550\/.+\/Subtitles\/\d+\/0\/Stream\.srt\?/);
        expect(stream.DeliveryUrl).not.toContain("/emby/");
      }
      // Client configured with `http://nas:3300/emby` concatenates baseUrl + DirectStreamUrl cleanly without /emby/emby/.
      const joined = new URL(`http://nas:3300/emby${ms.DirectStreamUrl}`);
      expect(joined.pathname).toBe("/emby/Videos/mov_550/stream");
      expect(joined.pathname).not.toContain("/emby/emby");
      const streamRes = await handleVirtualEmbyRequest(
        {
          method: "GET",
          pathSegments: joined.pathname.split("/").filter(Boolean),
          query: joined.searchParams,
          headers: new Headers({ "user-agent": "Filmly/1.2.7" }),
        },
        ctx,
      );
      expect(["redirect", "proxy"]).toContain(streamRes.kind);
    }

    // Legacy duplicated /emby/emby/Videos/:id/stream still normalizes cleanly for cached client URLs.
    const firstUrl = new URL(`http://nas:3300/emby/emby${pbSources[0]!.DirectStreamUrl}`);
    const legacyRes = await handleVirtualEmbyRequest(
      {
        method: "GET",
        pathSegments: firstUrl.pathname.split("/").filter(Boolean),
        query: firstUrl.searchParams,
        headers: new Headers({ "user-agent": "Filmly/1.2.7" }),
      },
      ctx,
    );
    expect(legacyRes.kind).toBe("redirect");
  });

  it("handles POST /Users/{uid}/Items/{itemId}/UserData as non-mutating readback preserving R6.01 writer/close guards (EMBY-TICKET-02)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken, guestToken } = await seedCatalog(repo);
    const onProgressBoundary = vi.fn();
    const ctx: VirtualEmbyContext = {
      repository: repo,
      resolveDownloadLink: vi.fn(),
      onProgressBoundary,
    };

    // Start an active named playback session and advance to 300s.
    await handleVirtualEmbyRequest(
      makeReq("POST", "/Sessions/Playing", {
        token: ownerToken,
        body: { ItemId: "mov_550", PlaySessionId: "sess-emby02", PositionTicks: 0, RunTimeTicks: 7200 * 10_000_000 },
      }),
      ctx,
    );
    await handleVirtualEmbyRequest(
      makeReq("POST", "/Sessions/Playing/Progress", {
        token: ownerToken,
        body: {
          ItemId: "mov_550",
          PlaySessionId: "sess-emby02",
          SequenceNumber: 1,
          PositionTicks: 300 * 10_000_000,
          RunTimeTicks: 7200 * 10_000_000,
        },
      }),
      ctx,
    );
    onProgressBoundary.mockClear();

    // Filmly-style 60s UserData heartbeats with stale/conflicting fields must NOT mutate progress or retire the writer.
    for (const body of [
      { Played: true, PlaybackPositionTicks: 0, PlayCount: 5 },
      { Played: false, PlaybackPositionTicks: 100 * 10_000_000, IsFavorite: true },
      {},
    ]) {
      const res = await handleVirtualEmbyRequest(
        makeReq("POST", "/Users/u1/Items/mov_550/UserData", { token: ownerToken, body }),
        ctx,
      );
      expect(statusOf(res)).toBe(200);
      expect(res.kind).toBe("json");
      if (res.kind === "json") {
        expect(res.body).toMatchObject({
          PlaybackPositionTicks: 300 * 10_000_000,
          Played: false,
          PlayCount: 0,
        });
      }
    }
    expect(onProgressBoundary).not.toHaveBeenCalled();

    // Unknown item returns 404; another account cannot read owner's item (404); scoped pt_ token rejected (401).
    expect(statusOf(await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/u1/Items/mov_999999/UserData", { token: ownerToken, body: {} }),
      ctx,
    ))).toBe(404);
    expect(statusOf(await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/u2/Items/mov_550/UserData", { token: guestToken, body: {} }),
      ctx,
    ))).toBe(404);
    const scopedToken = createVirtualEmbyPlaybackToken({
      accountId: DEFAULT_ACCOUNT_ID,
      itemId: "mov_550",
      masterToken: ownerToken,
    });
    expect(statusOf(await handleVirtualEmbyRequest(
      makeReq("POST", "/Users/u1/Items/mov_550/UserData", { token: scopedToken, body: {} }),
      ctx,
    ))).toBe(401);

    // The active writer remains intact: a subsequent progress update advances to 360s,
    // and an isolated Stopped from another session still cannot clear/overwrite it.
    await handleVirtualEmbyRequest(
      makeReq("POST", "/Sessions/Playing/Stopped", {
        token: ownerToken,
        body: { ItemId: "mov_550", PlaySessionId: "stale-other", PositionTicks: 0, RunTimeTicks: 7200 * 10_000_000 },
      }),
      ctx,
    );
    await handleVirtualEmbyRequest(
      makeReq("POST", "/Sessions/Playing/Progress", {
        token: ownerToken,
        body: {
          ItemId: "mov_550",
          PlaySessionId: "sess-emby02",
          SequenceNumber: 2,
          PositionTicks: 360 * 10_000_000,
          RunTimeTicks: 7200 * 10_000_000,
        },
      }),
      ctx,
    );
    expect(await repo.getPlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 550,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
    })).toMatchObject({ positionTicks: 360 * 10_000_000, played: false });

    // Works for episodes, series, seasons, and library folders as well.
    for (const itemId of ["ep_tv_1399_1_1", "tv_1399", "sea_tv_1399_1", EMBY_LIBRARY_IDS.movies]) {
      const r = await handleVirtualEmbyRequest(
        makeReq("POST", `/Users/u1/Items/${itemId}/UserData`, { token: ownerToken, body: {} }),
        ctx,
      );
      expect(statusOf(r)).toBe(200);
    }
  });

  it("serves full Virtual Emby Genres endpoints, zero-HTTP TMDB_GENRES_ZH_V1 fallback, TV EN-to-ZH normalization, signed genre covers, and folder drill-down (issue #409)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { ownerToken } = await seedCatalog(repo);

    // Add an un-enriched movie with portable numeric title.genres ([878, 12] -> 科幻, 冒险)
    const unEnrichedMovie: MediaTitle = {
      id: "tmdb_movie_157336",
      tmdbId: 157336,
      type: "movie",
      title: "星际穿越",
      originalTitle: "Interstellar",
      year: 2014,
      aliases: [],
      genres: [878, 12, 999999], // 999999 unknown future ID silently skipped
      posterPath: "/interstellar-p.jpg",
      backdropPath: "/interstellar-bg.jpg",
    };
    const unEnrichedSeason: TrackedSeason = {
      id: "tmdb_movie_157336_movie",
      mediaTitleId: unEnrichedMovie.id,
      seasonNumber: 1,
      status: "completed",
      qualityPreference: "4K",
      storageDirectoryId: "dir_interstellar",
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      latestAiredSource: "manual",
    };
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_115",
      title: unEnrichedMovie,
      season: unEnrichedSeason,
      workflowRun: {
        id: "run_interstellar",
        kind: "movie_init",
        status: "succeeded",
        trackedSeasonId: unEnrichedSeason.id,
        startedAt: "2026-12-01T00:00:00.000Z",
        finishedAt: "2026-12-01T00:00:00.000Z",
        auditEvents: [],
      },
      episodes: createEpisodeStates({
        trackedSeasonId: unEnrichedSeason.id,
        seasonNumber: 1,
        totalEpisodes: 1,
        latestAiredEpisode: 1,
      }).map((ep) => ({ ...ep, obtained: true, verifiedFileIds: ["fid_interstellar"] })),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    // Enrich TV 1399 with TMDB's untranslated English TV labels ("Sci-Fi & Fantasy", "Action & Adventure", "War & Politics")
    await repo.upsertTmdbEnrichment({
      tmdbKind: "tv",
      tmdbId: 1399,
      seasonNumber: 0,
      titleData: {
        genres: ["Sci-Fi & Fantasy", "Action & Adventure", "War & Politics", "剧情"],
        studios: ["HBO"],
        people: [],
      },
      fetchedAt: "2026-12-01T00:00:00.000Z",
    });

    // Direct unit check on resolveTitleGenres: zero HTTP, preserves order, normalizes 10759/10765/10768
    expect(resolveTitleGenres(unEnrichedMovie, null)).toEqual(["科幻", "冒险"]);
    expect(
      resolveTitleGenres(
        { id: "tmdb_tv_1", tmdbId: 1, type: "tv", title: "T", originalTitle: "T", year: 2025, aliases: [], genres: [10765, 10759, 10768] },
        null,
      ),
    ).toEqual(["科幻奇幻", "动作冒险", "战争政治"]);

    const ensureTmdbSpy = vi.fn();
    const ctx: VirtualEmbyContext = {
      repository: repo,
      resolveDownloadLink: vi.fn(),
      tmdbImageBaseUrl: "https://tmdb-proxy.mediaryscout.app/img/t/p",
      ensureTmdbEnrichment: ensureTmdbSpy,
    };

    // 1. Un-enriched movie DTO carries Genres + GenreItems from title.genres with 0 TMDB calls
    const allMoviesRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items", { token: ownerToken, query: { ParentId: "lib_movies" } }),
      ctx,
    );
    expect(statusOf(allMoviesRes)).toBe(200);
    expect(ensureTmdbSpy).not.toHaveBeenCalled();
    const movieItems = allMoviesRes.kind === "json"
      ? (allMoviesRes.body as { Items: Array<Record<string, unknown>> }).Items
      : [];
    const interstellarDto = movieItems.find((m) => m["Id"] === "mov_157336")!;
    // Repository persistence normalizes title.genres in ascending ID order ([12, 878] -> ["冒险", "科幻"])
    expect(interstellarDto["Genres"]).toEqual(["冒险", "科幻"]);
    const sciFiGenreItem = (interstellarDto["GenreItems"] as Array<{ Name: string; Id: string }>).find(
      (g) => g.Name === "科幻",
    )!;
    expect(sciFiGenreItem.Id).toMatch(/^genre_[0-9a-f]{12}$/);

    // 2. GET /Items/Filters & Filters2 include un-enriched genres AND normalized TV Chinese genres
    const rootFilters2 = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Filters2", { token: ownerToken }),
      ctx,
    );
    expect(statusOf(rootFilters2)).toBe(200);
    const filterGenres = rootFilters2.kind === "json"
      ? (rootFilters2.body as { Genres: Array<{ Name: string; Id: string }> }).Genres
      : [];
    expect(filterGenres.map((g) => g.Name)).toEqual(
      expect.arrayContaining(["科幻", "冒险", "科幻奇幻", "动作冒险", "战争政治", "剧情"]),
    );
    expect(filterGenres.some((g) => g.Name === "Sci-Fi & Fantasy")).toBe(false);
    expect(filterGenres.find((g) => g.Name === "科幻")?.Id).toBe(sciFiGenreItem.Id);

    // 3. GET /Genres and GET /Users/{uid}/Genres return full Genre DTOs with counts & signed cover tags
    const genresRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Genres", { token: ownerToken }),
      ctx,
    );
    const userGenresRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Genres", {
        token: ownerToken,
        query: { ParentId: "lib_movies", IncludeItemTypes: "Movie,Genre" },
      }),
      ctx,
    );
    expect(statusOf(genresRes)).toBe(200);
    expect(statusOf(userGenresRes)).toBe(200);
    const rootGenres = genresRes.kind === "json"
      ? (genresRes.body as { Items: Array<Record<string, unknown>>; TotalRecordCount: number })
      : { Items: [], TotalRecordCount: 0 };
    expect(rootGenres.TotalRecordCount).toBe(6);
    const sciFiDto = rootGenres.Items.find((g) => g["Name"] === "科幻")!;
    expect(sciFiDto).toMatchObject({
      Id: sciFiGenreItem.Id,
      Name: "科幻",
      Type: "Genre",
      IsFolder: true,
      MovieCount: 1,
      SeriesCount: 0,
      ChildCount: 1,
    });
    const movieScopedGenres = userGenresRes.kind === "json"
      ? (userGenresRes.body as { Items: Array<{ Name: string }> }).Items.map((g) => g.Name)
      : [];
    expect(movieScopedGenres).toEqual(["科幻", "冒险"]);

    // 4. Signed genre cover artwork redirects to w1280 (tmdb-proxy allowlist) and rejects wrong/missing tags
    const coverTag = (sciFiDto["ImageTags"] as { Primary?: string }).Primary!;
    expect(coverTag).toMatch(/^[A-Za-z0-9_-]+\.[0-9a-f]{16}$/);
    const imgOk = await handleVirtualEmbyRequest(
      makeReq("GET", `/Items/${sciFiGenreItem.Id}/Images/Primary`, { query: { tag: coverTag } }),
      ctx,
    );
    expect(imgOk).toMatchObject({
      kind: "redirect",
      status: 302,
      location: "https://tmdb-proxy.mediaryscout.app/img/t/p/w1280/interstellar-bg.jpg",
    });
    const otherGenreId = (rootGenres.Items.find((g) => g["Name"] === "剧情")?.["Id"] as string)!;
    expect(
      statusOf(
        await handleVirtualEmbyRequest(
          makeReq("GET", `/Items/${otherGenreId}/Images/Primary`, { query: { tag: coverTag } }),
          ctx,
        ),
      ),
    ).toBe(404);
    expect(
      statusOf(
        await handleVirtualEmbyRequest(makeReq("GET", `/Items/${sciFiGenreItem.Id}/Images/Primary`), ctx),
      ),
    ).toBe(404);

    // 5. GET /Genres/{genreName}, GET /Users/{uid}/Genres/{genreName}, GET /Items/{genreId}, /Items?IncludeItemTypes=Genre, and /Items?ParentId=genre_...
    const byNameRes = await handleVirtualEmbyRequest(
      makeReq("GET", `/Genres/${encodeURIComponent("科幻奇幻")}`, { token: ownerToken }),
      ctx,
    );
    expect(statusOf(byNameRes)).toBe(200);
    if (byNameRes.kind === "json") {
      expect((byNameRes.body as Record<string, unknown>)["SeriesCount"]).toBe(1);
    }
    const byUserGenreIdRes = await handleVirtualEmbyRequest(
      makeReq("GET", `/Users/u1/Genres/${sciFiGenreItem.Id}`, { token: ownerToken }),
      ctx,
    );
    expect(statusOf(byUserGenreIdRes)).toBe(200);
    expect(
      statusOf(
        await handleVirtualEmbyRequest(makeReq("GET", "/Genres/不存在的分类", { token: ownerToken }), ctx),
      ),
    ).toBe(404);

    const singleItemGenreRes = await handleVirtualEmbyRequest(
      makeReq("GET", `/Users/u1/Items/${sciFiGenreItem.Id}`, { token: ownerToken }),
      ctx,
    );
    expect(statusOf(singleItemGenreRes)).toBe(200);

    const itemsTypeGenreRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items", {
        token: ownerToken,
        query: { ParentId: "lib_tv", IncludeItemTypes: "Genre", Recursive: "true" },
      }),
      ctx,
    );
    expect(statusOf(itemsTypeGenreRes)).toBe(200);
    if (itemsTypeGenreRes.kind === "json") {
      const names = (itemsTypeGenreRes.body as { Items: Array<{ Name: string }> }).Items.map((i) => i.Name);
      expect(names).toEqual(["动作冒险", "剧情", "科幻奇幻", "战争政治"]);
    }

    const folderDrillRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items", {
        token: ownerToken,
        query: { ParentId: sciFiGenreItem.Id },
      }),
      ctx,
    );
    expect(statusOf(folderDrillRes)).toBe(200);
    if (folderDrillRes.kind === "json") {
      const ids = (folderDrillRes.body as { Items: Array<{ Id: string }> }).Items.map((i) => i.Id);
      expect(ids).toEqual(["mov_157336"]);
    }

    // Recursive drill-down under a TV genre expands matching Series into Seasons and Episodes
    const tvFantasyGenreId = (rootGenres.Items.find((g) => g["Name"] === "科幻奇幻")?.["Id"] as string)!;
    const recursiveEpisodesRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items", {
        token: ownerToken,
        query: { ParentId: tvFantasyGenreId, Recursive: "true", IncludeItemTypes: "Episode" },
      }),
      ctx,
    );
    expect(statusOf(recursiveEpisodesRes)).toBe(200);
    if (recursiveEpisodesRes.kind === "json") {
      const epItems = (recursiveEpisodesRes.body as { Items: Array<{ Id: string; Type: string }> }).Items;
      expect(epItems.length).toBeGreaterThan(0);
      expect(epItems.every((i) => i.Type === "Episode")).toBe(true);
      expect(epItems.map((i) => i.Id)).toContain("ep_tv_1399_1_1");
    }
    const recursiveSeasonsRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items", {
        token: ownerToken,
        query: { ParentId: tvFantasyGenreId, Recursive: "true", IncludeItemTypes: "Season" },
      }),
      ctx,
    );
    expect(statusOf(recursiveSeasonsRes)).toBe(200);
    if (recursiveSeasonsRes.kind === "json") {
      const seaItems = (recursiveSeasonsRes.body as { Items: Array<{ Id: string; Type: string }> }).Items;
      expect(seaItems.map((i) => i.Id)).toEqual(["sea_tv_1399_1"]);
    }
    expect(ensureTmdbSpy).not.toHaveBeenCalled();
  });
});
