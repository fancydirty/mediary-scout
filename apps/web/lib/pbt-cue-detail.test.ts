import fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEpisodeStates, InMemoryWorkflowRepository, setVirtualEmbyEnabled, TmdbMetadataProvider, type MediaTitle } from "@media-track/workflow";
import { EpisodeGuide } from "../components/media-sheet/episode-guide";
import { getDetailView } from "./library-catalog";
import { updateCueAvailability } from "./cue/pick-availability";
import type { CueChoiceCardItem } from "./cue/shared";

vi.mock("server-only", () => ({}));
const accountId = "tester", connectedStorageId = "one";
let repo: InMemoryWorkflowRepository;
vi.mock("./workflow-runtime", async importOriginal => ({
  ...await importOriginal<typeof import("./workflow-runtime")>(),
  getWorkflowRepository: () => repo, getActiveWorkspaceScope: async () => ({ accountId, connectedStorageId }),
  movieTargetFromTmdbId: vi.fn(async () => null),
}));
afterEach(() => { vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "fake");
  repo = new InMemoryWorkflowRepository();
});
const now = "2026-12-12T00:00:00Z";
async function save(id: number, type: MediaTitle["type"], active = false, files: string[] = [], posterPath?: string) {
  const title = { id: "tmdb_" + type + "_" + id, type, tmdbId: id, title: type, originalTitle: type, year: 2008, aliases: [], ...(posterPath ? { posterPath } : {}) };
  const season = { id: title.id + "_s1", mediaTitleId: title.id, seasonNumber: 1, status: "active" as const,
    qualityPreference: "HD", storageDirectoryId: type, totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata" as const };
  const episodes = createEpisodeStates({ ...season, trackedSeasonId: season.id }).map(ep => ({ ...ep, obtained: true, verifiedFileIds: files }));
  await repo.saveWorkflowRunSnapshot({ accountId, connectedStorageId, title, season, episodes, decisions: [], notifications: [],
    transferAttempts: [], resourceSnapshots: [], workflowRun: { id: "run" + title.id, kind: "type2_init", trackedSeasonId: season.id,
      status: active ? "queued" : "succeeded", startedAt: now, finishedAt: active ? null : now, auditEvents: [] } });
}
it("keeps movie and TV details and in-flight states isolated even at the same TMDB number", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 8_000_000, max: 9_000_000 }), fc.boolean(), fc.boolean(), async (id, anime, busy) => {
    repo = new InMemoryWorkflowRepository();
    const kind = anime ? "anime" as const : "tv" as const;
    await save(id, "movie", busy);
    expect(await getDetailView(id, undefined, kind)).toBeNull();
    await save(id, kind, !busy);
    expect(await getDetailView(id, undefined, "tv")).toMatchObject({ kind: "tv", title: kind, acquiring: !busy });
    expect(await getDetailView(id, undefined, "anime")).toMatchObject({ kind: "tv", title: kind, acquiring: !busy });
    expect(await getDetailView(id, undefined, "movie")).toMatchObject({ kind: "movie", title: "movie", acquiring: busy });
    repo = new InMemoryWorkflowRepository();
    await save(id, kind);
    expect(await getDetailView(id, undefined, "movie")).toBeNull();
  }), { numRuns: 24 });
});

it("never starts external discovery for a missing playback target in either namespace", async () => {
  const { movieTargetFromTmdbId } = await import("./workflow-runtime");
  vi.mocked(movieTargetFromTmdbId).mockClear();
  for (const type of ["movie", "tv", "anime", undefined] as const) {
    expect(await getDetailView(1399, undefined, type, { playbackOnly: true })).toBeNull();
  }
  expect(movieTargetFromTmdbId).not.toHaveBeenCalled();
});

it.each([true, false])("shows an untracked ongoing S2 from a partially tracked show's fresh cache (legacy=%s)", async legacy => {
  vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "tmdb");
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  const id = legacy ? 70704 : 70705;
  await save(id, "tv", false, ["sample"], "/cached.jpg");
  const details = {
    id, name: "Weekly", status: "Returning Series",
    seasons: [{ season_number: 1, episode_count: 1 }, { season_number: 2, episode_count: 5 }],
    last_episode_to_air: { season_number: 2, episode_number: 5, air_date: "2026-06-10" },
  };
  const provider = new TmdbMetadataProvider({ readToken: "test", fetchJson: async () => details });
  const titleData = await provider.getTvEnrichment(id);
  if (legacy) titleData.seasonSummaries = [
    { seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 },
    { seasonNumber: 2, totalEpisodes: 5, latestAiredEpisode: 5 },
  ];
  await repo.upsertTmdbEnrichment({ tmdbKind: "tv", tmdbId: id, seasonNumber: 0, fetchedAt: new Date().toISOString(), titleData });
  const fetch = vi.fn(async () => Response.json(details));
  vi.stubGlobal("fetch", fetch);
  try {
    const view = await getDetailView(id, undefined, "tv");
    expect(fetch).toHaveBeenCalledTimes(legacy ? 1 : 0);
    if (view?.kind !== "tv") throw new Error("Expected a series preview");
    const currentSeason = view.seasons[1]!;
    expect(currentSeason).toMatchObject({ seasonNumber: 2, tracked: false, broadcastStatus: "ongoing" });
    const html = renderToStaticMarkup(createElement(EpisodeGuide, {
      showTitle: view.title, seasons: view.seasons, currentSeason, acquiring: false, busyAction: null,
      playbackTokens: {}, progressByEpisode: {}, isDemo: false, playbackEnabled: false,
      playbackIndexRepairable: false, isIndexingPlayback: false,
      onSelectSeason: vi.fn(), onAcquireSeason: vi.fn(), onPlayEpisode: vi.fn(),
    }));
    expect(html).toContain("已播 5");
    expect(html).not.toContain("共 5 集");
  } finally { vi.unstubAllGlobals(); }
});

it.each([true, false])("keeps persisted seasons for an ended series and requests missing artwork only (poster=%s)", async hasPoster => {
  vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "tmdb");
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  const id = hasPoster ? 70702 : 70703;
  await save(id, "anime", false, ["sample"], hasPoster ? "/cached.jpg" : undefined);
  await repo.upsertTmdbEnrichment({ tmdbKind: "tv", tmdbId: id, seasonNumber: 0,
    fetchedAt: new Date().toISOString(), titleData: { status: "Ended", genres: [], studios: [], people: [],
      seasonSummaries: [{ seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 },
        { seasonNumber: 2, totalEpisodes: 6, latestAiredEpisode: 2 }] } });
  const fetch = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", fetch);
  try {
    const details = await getDetailView(id, undefined, "anime");
    expect(details).toMatchObject({ untrackedSeasonNumbers: [2], seasons: [
      { tracked: true, seasonNumber: 1 }, { tracked: false, seasonNumber: 2, totalEpisodes: 6, latestAiredEpisode: 2 },
    ] });
    if (hasPoster) expect(fetch).not.toHaveBeenCalled();
    else expect(fetch).toHaveBeenCalledOnce();
    fetch.mockClear();
    expect(await getDetailView(id, undefined, "anime", { playbackOnly: true })).toMatchObject({ untrackedSeasonNumbers: [] });
    expect(fetch).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it("applies actual playback constraints to current and older recommendations in a single batch", async () => {
  await repo.upsertConnectedStorage({ id: connectedStorageId, provider: "quark", providerUid: "one", accountId, createdAt: now, payload: {} });
  await save(77, "anime", false, ["verified"]);
  await save(77, "movie", false);
  const options: CueChoiceCardItem[] = (["movie","tv"] as const).map(mediaType => ({ mediaType, tmdbId: 77, title: mediaType,
    year: 2008, posterPath: null, subtitle: "", meta: "", inLibrary: false, playable: true }));
  async function verify(lan: boolean, expected: boolean) {
    await updateCueAvailability(repo, accountId, options, lan);
    expect(options.map(item => [item.inLibrary, item.playable])).toEqual([[true, false], [true, expected]]);
    expect(JSON.stringify(options)).not.toMatch(/verified|fileId|token/);
  }
  await verify(true, false);
  await setVirtualEmbyEnabled(repo, true);
  await verify(true, true);
  await verify(false, false);
  await repo.setConnectedStorageStatus(connectedStorageId, "frozen", "expired", now);
  await verify(true, false);
  await repo.setConnectedStorageStatus(connectedStorageId, "active", null, null);
  await verify(true, true);
  await repo.upsertEpisodeCopies([{ trackedSeasonId: "tmdb_anime_77_s1", episodeCode: "S01E01", storageId: connectedStorageId,
    fileStatus: "missing_on_drive", fileIds: ["verified"], runId: "one", quality: "HD", sizeBytes: 8, recordedAt: now }]);
  await verify(true, false);
});
