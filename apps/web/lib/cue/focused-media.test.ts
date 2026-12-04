import { InMemoryWorkflowRepository, type EpisodeState, type TrackedSeasonState } from "@media-track/workflow";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCueFocusedMediaSnapshot } from "./focused-media";
import { PostgresMediaSearchCache } from "../tmdb-cache";

vi.mock("server-only", () => ({}));
const accountId = "acct_default";
const now = "2026-12-03T00:00:00.000Z";
const snapshotJson = (prompt: string) => JSON.parse(/<focused_media_context>\n([^\n]+)\n<\/focused_media_context>/.exec(prompt)![1]!);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("focused Cue library snapshot", () => {
  it.each(["movie", "anime"] as const)("includes the detail sheet's verified-file fallback for %s without reviving tombstones", async (mediaType) => {
    const repo = new InMemoryWorkflowRepository();
    const tmdbId = 12;
    const seasonId = "tracked-season";
    const episode: EpisodeState = { trackedSeasonId: seasonId, episodeCode: "S01E01", airDate: null, title: "第1集",
      airStatus: "aired", metadataStatus: "confirmed", obtained: true, verifiedFileIds: ["non-public-file"] };
    const state: TrackedSeasonState = {
      accountId, connectedStorageId: "drive-a",
      title: { id: "tracked-title", tmdbId, type: mediaType, title: "片库片名", originalTitle: "Database title", year: 2014, aliases: [] },
      season: { id: seasonId, mediaTitleId: "tracked-title", seasonNumber: 1, status: "completed", qualityPreference: "4K", storageDirectoryId: "dir", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata" },
      episodes: [episode],
    };
    const drive = { accountId, provider: "quark", payload: {}, createdAt: now };
    await repo.upsertConnectedStorage({ ...drive, id: "drive-a", providerUid: "uid-a" });
    await repo.upsertConnectedStorage({ ...drive, id: "drive-b", providerUid: "uid-b" });
    vi.spyOn(repo, "listTrackedSeasonStates").mockResolvedValue([
      state, { ...state, connectedStorageId: "drive-b" },
    ]);
    const selection = { tmdbId, mediaType, title: "伪造名称" };
    const fallbackOnly = await buildCueFocusedMediaSnapshot(repo, accountId, selection, []);
    expect(snapshotJson(fallbackOnly.systemPrompt)).toMatchObject({ driveCopyGroupCount: 2 });

    await repo.upsertEpisodeCopies([{
      trackedSeasonId: seasonId, episodeCode: episode.episodeCode, storageId: "drive-b", fileIds: ["non-public-tombstone"],
      sizeBytes: 9000, quality: "4K", recordedAt: now, runId: "run-1", fileStatus: "missing_on_drive",
    }]);
    const focused = await buildCueFocusedMediaSnapshot(repo, accountId, selection, []);
    expect(snapshotJson(focused.systemPrompt)).toMatchObject({
      title: "片库片名", driveCopyGroupCount: 1,
      driveCopies: [{ storageId: "drive-a", episodeCount: 1, episodesWithKnownSize: 0, sizeBytes: null }],
    });
    expect(focused.systemPrompt).not.toMatch(/non-public|drive-b|伪造名称/);
  });

  it("trusts cached TMDB metadata only when its ID and namespace match", async () => {
    vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "tmdb");
    vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", "");
    vi.stubEnv("MEDIA_TRACK_POSTGRES_URL", "postgres://127.0.0.1:1/test");
    const repo = new InMemoryWorkflowRepository();
    const wrongId = { tmdbId: 13, mediaType: "movie", title: "不同影片" };
    const wrongNamespace = { tmdbId: 12, mediaType: "tv", title: "不同节目" };
    const canonical = { tmdbId: 12, mediaType: "movie", title: "缓存片名", year: 1999, posterPath: "/poster.jpg" };
    const search = vi.spyOn(PostgresMediaSearchCache.prototype, "get").mockResolvedValue([
      wrongId, wrongNamespace, canonical,
    ] as Awaited<ReturnType<PostgresMediaSearchCache["get"]>>);
    const selection = { tmdbId: 12, mediaType: "movie" as const, title: "客户端线索", year: 2026 };
    const fromCache = await buildCueFocusedMediaSnapshot(repo, accountId, selection, []);
    expect(search).toHaveBeenCalledWith("客户端线索");
    expect(fromCache.media).toMatchObject({ title: "缓存片名", year: 1999, posterPath: "/poster.jpg" });
    expect(snapshotJson(fromCache.systemPrompt)).toMatchObject({ title: "缓存片名", year: 1999 });
    expect(fromCache.untrustedContext).toBeUndefined();

    search.mockResolvedValue([wrongId, wrongNamespace] as Awaited<ReturnType<PostgresMediaSearchCache["get"]>>);
    const cacheMiss = await buildCueFocusedMediaSnapshot(repo, accountId, selection, []);
    expect(cacheMiss.media.title).toBeUndefined();
    expect(cacheMiss.systemPrompt).not.toContain("客户端线索");
    expect(cacheMiss.untrustedContext).toContain("客户端线索");
  });
});
