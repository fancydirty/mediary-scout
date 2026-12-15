import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  DRIVE_ORDER_SETTING_KEY,
  InMemoryWorkflowRepository,
  VirtualEmbyCatalogCache,
  buildEmbyItemId,
  createEpisodeStates,
  decodeEmbyMediaSourceId,
  encodeEmbyMediaSourceId,
  ensureVirtualEmbyToken,
  episodeCode,
  handleVirtualEmbyRequest,
  isDirectRedirectProvider,
  setVirtualEmbyEnabled,
  type EpisodeCopy,
  type VirtualEmbyContext,
  type VirtualEmbyRequest,
  type VirtualEmbyResult,
} from "../src/index.js";

const NOW = "2026-12-15T12:00:00.000Z",
  ORIGIN = "http://100.64.0.10:3000";
const DIRECT = ["pan115", "pan123", "guangya", "tianyi"] as const,
  PROXY = ["quark", "uc"] as const;
const ALL = [...DIRECT, ...PROXY] as const;
type Provider = (typeof ALL)[number];
const TV_SEASON = "tmdb_tv_353_s1",
  MOV_SEASON = "tmdb_movie_353_m";
const MOV_ID = buildEmbyItemId({ kind: "movie", tmdbId: 353 });
const TV_ID = buildEmbyItemId({ kind: "series", mediaType: "tv", tmdbId: 353 });
const MIX_ID = buildEmbyItemId({
  kind: "episode",
  mediaType: "tv",
  tmdbId: 353,
  seasonNumber: 1,
  episodeNumber: 7,
});
const EP_ID = Object.fromEntries(
  ALL.map((p, i) => [
    p,
    buildEmbyItemId({ kind: "episode", mediaType: "tv", tmdbId: 353, seasonNumber: 1, episodeNumber: i + 1 }),
  ]),
) as Record<Provider, string>;

const routeArb = fc.record({
  prefix: fc.constantFrom<readonly string[]>(
    [],
    ["emby"],
    ["EMBY"],
    ["emby", "emby"],
    ["jellyfin"],
    ["mediabrowser"],
  ),
  variant: fc.constantFrom("stream", "stream.mkv", "original", "original.mp4", "download"),
  method: fc.constantFrom("GET", "HEAD"),
  auth: fc.constantFrom("pt-query", "pt-header", "master-header", "master-auth", "master-query"),
  msKey: fc.constantFrom("MediaSourceId", "mediaSourceId"),
});
type RouteSpec = typeof routeArb extends fc.Arbitrary<infer T> ? T : never;

const req = (method: string, path: string, token: string, query?: Record<string, string>): VirtualEmbyRequest => ({
  method,
  pathSegments: path.replace(/^\/+/, "").split("/").filter(Boolean),
  query: new URLSearchParams(query ?? {}),
  headers: new Headers({ "X-Emby-Token": token, "User-Agent": "Infuse/8.0" }),
  origin: ORIGIN,
});

function replayUrl(rawUrl: string, stripEmby = false): VirtualEmbyRequest {
  const url = new URL(rawUrl, ORIGIN);
  const path = stripEmby ? url.pathname.replace(/^\/emby(?=\/|$)/i, "") : url.pathname;
  return {
    method: "GET",
    pathSegments: path.replace(/^\/+/, "").split("/").filter(Boolean),
    query: url.searchParams,
    headers: new Headers({ "User-Agent": "Infuse/8.0" }),
    origin: ORIGIN,
  };
}

function streamReq(
  itemId: string,
  route: RouteSpec,
  tokens: { master: string; pt: string },
  mediaSourceId?: string,
  excludeCopyKeys?: ReadonlySet<string>,
): VirtualEmbyRequest {
  const tail = route.variant === "download" ? ["Items", itemId, "Download"] : ["Videos", itemId, route.variant];
  const headers = new Headers({ "User-Agent": "Infuse/8.0" });
  const query = new URLSearchParams(mediaSourceId ? { [route.msKey]: mediaSourceId } : {});
  if (route.auth === "pt-query") query.set("api_key", tokens.pt);
  else if (route.auth === "pt-header") headers.set("X-Emby-Token", tokens.pt);
  else if (route.auth === "master-header") headers.set("X-Emby-Token", tokens.master);
  else if (route.auth === "master-auth")
    headers.set("Authorization", `MediaBrowser Client="Infuse", Token="${tokens.master}"`);
  else query.set("api_key", tokens.master);
  return {
    method: route.method,
    pathSegments: [...route.prefix, ...tail],
    query,
    headers,
    origin: ORIGIN,
    ...(excludeCopyKeys ? { excludeCopyKeys } : {}),
  };
}

function readSources(res: VirtualEmbyResult) {
  expect(res).toMatchObject({ kind: "json", status: 200 });
  if (res.kind !== "json") return [];
  return (res.body as { MediaSources: Array<{ Id: string; DirectStreamUrl: string }> }).MediaSources.map((s) => {
    const decoded = decodeEmbyMediaSourceId(s.Id);
    expect(decoded).not.toBeNull();
    return {
      id: s.Id,
      provider: decoded!.storageId.replace(/^cs_/, ""),
      fileId: decoded!.fileId,
      url: s.DirectStreamUrl,
      pt: new URL(s.DirectStreamUrl, ORIGIN).searchParams.get("api_key") ?? "",
    };
  });
}

async function createEnv(
  customOrder: readonly Provider[] | null,
  mixedDirect: readonly (typeof DIRECT)[number][],
  mixedProxy: readonly (typeof PROXY)[number][],
) {
  const repo = new InMemoryWorkflowRepository();
  await repo.createAccount({
    id: DEFAULT_ACCOUNT_ID,
    username: "owner",
    passwordHash: "",
    groupId: null,
    isOwner: true,
    createdAt: NOW,
  });
  for (const [i, provider] of ALL.entries())
    await repo.upsertConnectedStorage({
      id: `cs_${provider}`,
      accountId: DEFAULT_ACCOUNT_ID,
      provider,
      providerUid: `uid_${provider}`,
      label: provider,
      payload: { cookie: `k=${provider}` },
      createdAt: `2026-01-0${i + 1}T00:00:00.000Z`,
    });
  if (customOrder)
    await repo.setAccountSetting(
      DEFAULT_ACCOUNT_ID,
      DRIVE_ORDER_SETTING_KEY,
      JSON.stringify(customOrder.map((p) => `cs_${p}`)),
    );
  const empty = { resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [] };
  const run = (id: string, kind: "type2_init" | "movie_init", trackedSeasonId: string) => ({
    id,
    kind,
    status: "succeeded" as const,
    trackedSeasonId,
    startedAt: NOW,
    finishedAt: NOW,
    auditEvents: [],
  });
  await repo.saveWorkflowRunSnapshot({
    ...empty,
    accountId: DEFAULT_ACCOUNT_ID,
    connectedStorageId: "cs_pan115",
    workflowRun: run("run_tv", "type2_init", TV_SEASON),
    title: {
      id: "tmdb_tv_353",
      tmdbId: 353,
      type: "tv",
      title: "私网样本剧",
      originalTitle: "Tailnet Show",
      year: 2026,
      aliases: [],
    },
    season: {
      id: TV_SEASON,
      mediaTitleId: "tmdb_tv_353",
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "dir_tv",
      totalEpisodes: 7,
      latestAiredEpisode: 7,
      latestAiredSource: "metadata",
    },
    episodes: createEpisodeStates({
      trackedSeasonId: TV_SEASON,
      seasonNumber: 1,
      totalEpisodes: 7,
      latestAiredEpisode: 7,
    }).map((ep) => ({ ...ep, obtained: true })),
  });
  await repo.saveWorkflowRunSnapshot({
    ...empty,
    accountId: DEFAULT_ACCOUNT_ID,
    connectedStorageId: `cs_${mixedProxy[0]!}`,
    workflowRun: run("run_mov", "movie_init", MOV_SEASON),
    title: {
      id: "tmdb_movie_353",
      tmdbId: 353,
      type: "movie",
      title: "仅代理样片",
      originalTitle: "Proxy Film",
      year: 2026,
      aliases: [],
    },
    season: {
      id: MOV_SEASON,
      mediaTitleId: "tmdb_movie_353",
      seasonNumber: 1,
      status: "completed",
      qualityPreference: "4K",
      storageDirectoryId: "dir_mov",
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      latestAiredSource: "manual",
    },
    episodes: [
      {
        trackedSeasonId: MOV_SEASON,
        episodeCode: "S01E01",
        airDate: "2026-01-01",
        title: "Proxy Film",
        airStatus: "aired",
        obtained: true,
        metadataStatus: "confirmed",
        verifiedFileIds: [],
      },
    ],
  });
  const copy = (trackedSeasonId: string, code: string, provider: Provider, fileId: string): EpisodeCopy => ({
    trackedSeasonId,
    episodeCode: code,
    storageId: `cs_${provider}`,
    fileIds: [fileId],
    sizeBytes: 2_000_000_000,
    quality: "4K",
    runId: `run_${provider}`,
    recordedAt: NOW,
    verifiedAt: NOW,
  });
  await repo.upsertEpisodeCopies([
    ...ALL.map((p, i) => copy(TV_SEASON, episodeCode(1, i + 1), p, `f_${p}`)),
    ...mixedDirect.map((p) => copy(TV_SEASON, "S01E07", p, `f_mix_${p}`)),
    ...mixedProxy.map((p) => copy(TV_SEASON, "S01E07", p, `f_mix_${p}`)),
    ...mixedProxy.map((p) => copy(MOV_SEASON, "S01E01", p, `f_mov_${p}`)),
  ]);
  await setVirtualEmbyEnabled(repo, true);
  const token = await ensureVirtualEmbyToken(repo, DEFAULT_ACCOUNT_ID);
  const beforeCopies = await repo.listEpisodeCopiesForSeasons([TV_SEASON, MOV_SEASON]);
  const catalogLoads = vi.spyOn(repo, "listPlaybackProgress");
  const catalogCache = new VirtualEmbyCatalogCache({ ttlMs: 60_000 });
  const resolved: string[] = [];
  const ctxFor = (allowProxyStreams: boolean | undefined, forceNoRedirect = false): VirtualEmbyContext => ({
    repository: repo,
    catalogCache,
    now: () => NOW,
    ...(allowProxyStreams !== undefined ? { allowProxyStreams } : {}),
    resolveDownloadLink: async ({ storage, fileId }) => {
      resolved.push(storage.provider);
      return {
        url: `https://cdn.${storage.provider}.example/${fileId}`,
        headers: {},
        supportsRedirect: forceNoRedirect ? false : isDirectRedirectProvider(storage.provider),
      };
    },
  });
  const expectCounts = async (ctx: VirtualEmbyContext, MovieCount: number, EpisodeCount: number) =>
    expect(await handleVirtualEmbyRequest(req("GET", "/Items/Counts", token), ctx)).toMatchObject({
      kind: "json",
      status: 200,
      body: { MovieCount, SeriesCount: 1, EpisodeCount },
    });
  const expectEndpoint = async (ctx: VirtualEmbyContext, isLocal: boolean) =>
    expect(await handleVirtualEmbyRequest(req("GET", "/System/Endpoint", token), ctx)).toMatchObject({
      kind: "json",
      status: 200,
      body: { IsLocal: isLocal, IsInNetwork: isLocal },
    });
  return { repo, token, beforeCopies, catalogCache, catalogLoads, resolved, ctxFor, expectCounts, expectEndpoint };
}

describe("tailnet direct vs restricted playback invariants (3.5.3)", () => {
  it("keeps 6 drives direct, enforces 4-drive 302 and zero Quark/UC proxy when restricted, and restores untainted inventory", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(fc.shuffledSubarray([...ALL], { minLength: 6, maxLength: 6 }), { nil: null }),
        fc.subarray([...DIRECT], { minLength: 1, maxLength: 4 }),
        fc.subarray([...PROXY], { minLength: 1, maxLength: 2 }),
        fc.constantFrom<boolean | undefined>(true, undefined),
        routeArb,
        async (customOrder, mixedDirect, mixedProxy, directFlag, route) => {
          const {
            repo,
            token,
            beforeCopies,
            catalogCache,
            catalogLoads,
            resolved,
            ctxFor,
            expectCounts,
            expectEndpoint,
          } = await createEnv(customOrder, mixedDirect, mixedProxy);
          const directCtx = ctxFor(directFlag),
            restrictedCtx = ctxFor(false);

          // 1. Direct (tailnet / LAN): all 6 drives visible & playable; capture real playback tokens & URLs
          await expectEndpoint(directCtx, true);
          await expectCounts(directCtx, 1, 7);
          const captured = new Map(
            [...Object.values(EP_ID), MIX_ID, MOV_ID].map((id) => [id, [] as ReturnType<typeof readSources>]),
          );
          for (const id of captured.keys())
            captured.set(
              id,
              readSources(
                await handleVirtualEmbyRequest(req("POST", `/Items/${id}/PlaybackInfo`, token), directCtx),
              ),
            );
          expect(catalogLoads).toHaveBeenCalledTimes(1);
          expect(captured.get(MIX_ID)).toHaveLength(mixedDirect.length + mixedProxy.length);
          for (const p of DIRECT)
            expect(
              await handleVirtualEmbyRequest(replayUrl(captured.get(EP_ID[p])![0]!.url, true), directCtx),
            ).toMatchObject({ kind: "redirect", status: 302, location: `https://cdn.${p}.example/f_${p}` });
          for (const p of PROXY)
            expect(
              await handleVirtualEmbyRequest(replayUrl(captured.get(EP_ID[p])![0]!.url, true), directCtx),
            ).toMatchObject({ kind: "proxy", storage: { provider: p }, fileId: `f_${p}` });

          // 2. Restricted on SAME shared cache: 4 direct 302 stay; Quark/UC never output video proxy
          resolved.length = 0;
          await expectEndpoint(restrictedCtx, false);
          await expectCounts(restrictedCtx, 0, 5);
          expect(
            await handleVirtualEmbyRequest(
              req("GET", `/Shows/${TV_ID}/Episodes`, token, { Season: "1" }),
              restrictedCtx,
            ),
          ).toMatchObject({ kind: "json", status: 200, body: { TotalRecordCount: 5 } });
          expect(catalogLoads).toHaveBeenCalledTimes(2);
          for (const p of DIRECT) {
            const src = captured.get(EP_ID[p])![0]!;
            expect(
              await handleVirtualEmbyRequest(
                streamReq(EP_ID[p], route, { master: token, pt: src.pt }, src.id),
                restrictedCtx,
              ),
            ).toMatchObject({ kind: "redirect", status: 302, location: `https://cdn.${p}.example/f_${p}` });
          }
          for (const id of [EP_ID.quark, EP_ID.uc, MOV_ID]) {
            const src = captured.get(id)![0]!;
            expect(await handleVirtualEmbyRequest(req("GET", `/Items/${id}`, token), restrictedCtx)).toMatchObject(
              { kind: "json", status: 404 },
            );
            expect(
              await handleVirtualEmbyRequest(req("POST", `/Items/${id}/PlaybackInfo`, token), restrictedCtx),
            ).toMatchObject({ kind: "json", status: 404 });
            for (const r of [
              replayUrl(src.url),
              replayUrl(src.url, true),
              streamReq(id, route, { master: token, pt: src.pt }, src.id),
            ])
              expect(await handleVirtualEmbyRequest(r, restrictedCtx)).toMatchObject({
                kind: "json",
                status: 403,
              });
          }
          expect(
            readSources(
              await handleVirtualEmbyRequest(req("POST", `/Items/${MIX_ID}/PlaybackInfo`, token), restrictedCtx),
            )
              .map((s) => s.provider)
              .sort(),
          ).toEqual([...mixedDirect].sort());
          const directUrls = new Set(mixedDirect.map((p) => `https://cdn.${p}.example/f_mix_${p}`));
          const mixReqs: VirtualEmbyRequest[] = [
            streamReq(MIX_ID, route, { master: token, pt: captured.get(MIX_ID)![0]!.pt }),
            ...mixedProxy.flatMap((p) => {
              const src = captured.get(MIX_ID)!.find((s) => s.provider === p)!;
              return [replayUrl(src.url, true), streamReq(MIX_ID, route, { master: token, pt: src.pt }, src.id)];
            }),
          ];
          for (const r of mixReqs) {
            const res = await handleVirtualEmbyRequest(r, restrictedCtx);
            expect(res.kind).toBe("redirect");
            if (res.kind === "redirect") expect(directUrls.has(res.location)).toBe(true);
          }
          const excludeDirect = new Set(mixedDirect.map((p) => `cs_${p}::f_mix_${p}`));
          expect(
            await handleVirtualEmbyRequest(
              streamReq(
                MIX_ID,
                route,
                { master: token, pt: captured.get(MIX_ID)![0]!.pt },
                encodeEmbyMediaSourceId(`cs_${mixedProxy[0]!}`, `f_mix_${mixedProxy[0]!}`),
                excludeDirect,
              ),
              restrictedCtx,
            ),
          ).toMatchObject({ kind: "json", status: 403 });
          expect(resolved.filter((p) => !isDirectRedirectProvider(p))).toEqual([]);

          // 3. Back to Direct (warm shared cache + cold reload): 6 drives recover with zero inventory taint
          await expectEndpoint(directCtx, true);
          await expectCounts(directCtx, 1, 7);
          expect(catalogLoads).toHaveBeenCalledTimes(2);
          for (const p of mixedProxy)
            expect(
              await handleVirtualEmbyRequest(
                req("GET", `/Videos/${MIX_ID}/stream`, token, {
                  MediaSourceId: encodeEmbyMediaSourceId(`cs_${p}`, `f_mix_${p}`),
                }),
                directCtx,
              ),
            ).toMatchObject({ kind: "proxy", storage: { provider: p }, fileId: `f_mix_${p}` });
          expect(await repo.listEpisodeCopiesForSeasons([TV_SEASON, MOV_SEASON])).toEqual(beforeCopies);
          expect(
            (
              await repo.getTrackedSeasonState(TV_SEASON, {
                accountId: DEFAULT_ACCOUNT_ID,
                connectedStorageId: "cs_pan115",
              })
            )?.episodes.every((e) => e.obtained),
          ).toBe(true);
          catalogCache.invalidate(DEFAULT_ACCOUNT_ID);
          await expectCounts(directCtx, 1, 7);
          expect(catalogLoads).toHaveBeenCalledTimes(3);
          for (const p of PROXY)
            expect(
              await handleVirtualEmbyRequest(req("GET", `/Videos/${EP_ID[p]}/stream`, token), directCtx),
            ).toMatchObject({ kind: "proxy", storage: { provider: p }, fileId: `f_${p}` });
        },
      ),
      { numRuns: 50 },
    );
  });

  it("isolates concurrent and interleaved direct/restricted flips on one shared cache and blocks non-redirect links", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 4, maxLength: 8 }),
        fc.constantFrom(...DIRECT),
        fc.constantFrom(...PROXY),
        fc.boolean(),
        async (flips, directDrive, proxyDrive, stripEmby) => {
          const { repo, token, beforeCopies, resolved, ctxFor, expectCounts } = await createEnv(
            ["uc", "quark", ...DIRECT],
            [directDrive],
            [proxyDrive],
          );
          await Promise.all([expectCounts(ctxFor(true), 1, 7), expectCounts(ctxFor(false), 0, 5)]);
          const prefix = stripEmby ? "" : "/emby";
          for (const allowProxy of flips) {
            resolved.length = 0;
            const proxyRes = await handleVirtualEmbyRequest(
              req("GET", `${prefix}/Videos/${EP_ID[proxyDrive]}/stream`, token),
              ctxFor(allowProxy),
            );
            const directRes = await handleVirtualEmbyRequest(
              req("GET", `${prefix}/Videos/${EP_ID[directDrive]}/stream`, token),
              ctxFor(allowProxy),
            );
            expect(directRes).toMatchObject({ kind: "redirect", status: 302 });
            if (allowProxy) expect(proxyRes).toMatchObject({ kind: "proxy", storage: { provider: proxyDrive } });
            else {
              expect(proxyRes).toMatchObject({ kind: "json", status: 403 });
              expect(resolved).toEqual([directDrive]);
            }
          }
          expect(
            await handleVirtualEmbyRequest(
              req("GET", `${prefix}/Videos/${EP_ID[directDrive]}/stream`, token),
              ctxFor(false, true),
            ),
          ).toMatchObject({ kind: "json", status: 403 });
          expect(await repo.listEpisodeCopiesForSeasons([TV_SEASON, MOV_SEASON])).toEqual(beforeCopies);
        },
      ),
      { numRuns: 30 },
    );
  });
});

it("never continues a byte range from a different file after a private path falls back to DERP", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...PROXY),
      fc.constantFrom(...DIRECT),
      fc.integer({ min: 1, max: 1000000 }),
      async (proxy, redirect, position) => {
        const { ctxFor, token, resolved } = await createEnv(null, [redirect], [proxy]);
        const sources = readSources(
          await handleVirtualEmbyRequest(req("POST", "/Items/" + MIX_ID + "/PlaybackInfo", token), ctxFor(true)),
        );
        const stream = replayUrl(sources.find((s) => s.provider === proxy)!.url, false);
        stream.headers.set("range", "bytes=" + position + "-");
        expect(await handleVirtualEmbyRequest(stream, ctxFor(false))).toMatchObject({ kind: "json", status: 403 });
        expect(resolved).toHaveLength(0);
        expect(await handleVirtualEmbyRequest(stream, ctxFor(true))).toMatchObject({
          kind: "proxy",
          storage: { provider: proxy },
        });
      },
    ),
    { numRuns: 12 },
  );
});

it("rejects a ranged restart of a proxy copy and a source-less resume if the original default is now blocked", async () => {
  for (const proxy of PROXY) {
    const { ctxFor, token, resolved } = await createEnv(
      [proxy, ...ALL.filter((p) => p !== proxy)],
      ["pan115"],
      [proxy],
    );
    const info = readSources(
      await handleVirtualEmbyRequest(req("POST", "/Items/" + MIX_ID + "/PlaybackInfo", token), ctxFor(true)),
    );
    expect(info[0]!.provider).toBe(proxy);
    const request = replayUrl(info[0]!.url, true);
    request.headers.set("Range", "bytes=0-");
    expect(await handleVirtualEmbyRequest(request, ctxFor(false))).toMatchObject({ kind: "json", status: 403 });
    request.query.delete("MediaSourceId");
    request.headers.set("Range", "bytes=1024-");
    expect(await handleVirtualEmbyRequest(request, ctxFor(false))).toMatchObject({ kind: "json", status: 403 });
    expect(resolved).toEqual([]);
    request.headers.delete("Range");
    expect(await handleVirtualEmbyRequest(request, ctxFor(false))).toMatchObject({
      kind: "redirect",
      status: 302,
    });
  }
});
