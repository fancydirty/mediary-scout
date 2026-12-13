import { beforeEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import type { EpisodePlaybackInfo, MediaSheetResponse } from "../app/api/media/[tmdbId]/route";
import type { TitleHubSeason, TitleHubView } from "./library-catalog";
import { resolveNextConsecutivePlayableEpisode, resolvePrimaryPlaybackTarget } from "../components/media-sheet/playback-target";
import { getCinemaLibraryData } from "./cinema-library";

const states: unknown[] = [];
const history: unknown[] = [];
const copies: unknown[] = [];
const title = { tmdbId: 283428, title: "冰之城墙", type: "anime" };
vi.mock("./library-catalog", () => ({
  getLibraryWall: async () => [{ ...title, obtainedEpisodes: 5, state: "partial", seasonCount: 2 }],
  getInProgressTitles: async () => [],
}));
vi.mock("./workflow-runtime", () => ({
  getCurrentAccountId: async () => "acct",
  getActiveWorkspaceScope: async () => ({ accountId: "acct", connectedStorageId: null }),
  ensureDemoSeeded: async () => undefined,
  notificationWindowSince: () => "",
  getWorkflowRepository: () => ({
    listPlaybackProgress: async () => history, listTrackedSeasonStates: async () => states,
    listEpisodeCopiesForSeasons: async () => copies, listConnectedStorages: async () => [], listNotifications: async () => [],
  }),
}));

function progress(s: number, e: number, played: boolean, day = 2): EpisodePlaybackInfo {
  return { seasonNumber: s, episodeNumber: e, played, positionTicks: played ? 0 : 750_000_000, durationTicks: 2_400_000_000,
    progressPercent: played ? 100 : 31, remainingMinutes: played ? 0 : 3, lastPlayedAt: `2026-10-0${day}T02:00:00Z` };
}

function season(s: number, numbers: number[], total = 12, missing?: number): TitleHubSeason {
  return {
    seasonNumber: s, tracked: true, trackedSeasonId: `s${s}`, status: "active",
    totalEpisodes: total, latestAiredEpisode: Math.max(...numbers), obtainedCount: numbers.length, missingAiredCount: 0,
    episodes: numbers.map(n => ({
      episodeCode: `S0${s}E${String(n).padStart(2, "0")}`, obtained: true, displayState: "obtained",
      airStatus: "aired", metadataStatus: "confirmed", verifiedFileCount: 1,
      allMissingOnDrive: n === missing, embyItemId: `ep_${s}_${n}`,
    })),
  };
}

function fixture(seasons: TitleHubSeason[], rows: EpisodePlaybackInfo[]) {
  states.length = copies.length = history.length = 0;
  const playbackTokens: Record<string, string> = {};
  for (const s of seasons) {
    const id = s.trackedSeasonId;
    states.push({ title, season: { ...s, id }, episodes: s.episodes });
    for (const ep of s.episodes) {
      playbackTokens[ep.embyItemId!] = "t";
      copies.push({ trackedSeasonId: id, episodeCode: ep.episodeCode, storageId: "d", fileIds: ["f"],
        fileStatus: ep.allMissingOnDrive ? "missing_on_drive" : "present" });
    }
  }
  history.push(...rows.map(row => ({ ...row, tmdbId: title.tmdbId, mediaType: "anime" })));
  const view = { ...title, kind: "tv", mediaType: "anime", seasons } as unknown as TitleHubView;
  const payload = { view, playbackTokens, virtualEmbyEnabled: true, playbackIndex: { repairable: false },
    progressByEpisode: Object.fromEntries(rows.map(r => [`${r.seasonNumber}:${r.episodeNumber}`, r])) } as MediaSheetResponse;
  return { payload, view, next: (s: number, n: number) => resolveNextConsecutivePlayableEpisode(view, playbackTokens, payload.progressByEpisode, s, n) };
}

beforeEach(() => vi.clearAllMocks());

it("the rail and the sheet never resurrect an older season or skip an absent, missing or already watched episode", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 9 }), fc.constantFrom("absent", "removed", "played", "resume-removed", "ready"),
    async (n, kind) => {
      const finished = kind !== "resume-removed";
      const missing = kind === "removed" ? n + 1 : !finished ? n : undefined;
      const second = season(2, kind === "absent" ? [n, n + 2] : [n, n + 1, n + 2], 14, missing);
      const rows = [progress(1, 1, false, 1), progress(2, n, finished)];
      if (kind === "played") rows.push(progress(2, n + 1, true, 1));
      const { payload, next } = fixture([season(1, [1]), second], rows);
      const lib = await getCinemaLibraryData();
      const target = resolvePrimaryPlaybackTarget(payload);
      if (kind === "ready") {
        expect(lib.continueWatching).toMatchObject([{ seasonNumber: 2, episodeNumber: n + 1, isUpNext: true }]);
        expect(target).toMatchObject({ status: "playable", seasonNumber: 2, episodeNumber: n + 1 });
      } else {
        expect(lib.continueWatching).toHaveLength(0);
        expect(lib.posterEntries[0]).toMatchObject({ chooseEpisode: true });
        expect(target?.status).toBe("choose_episode");
        if (kind === "absent" || kind === "removed") expect(next(2, n)).toBeNull();
      }
    }), { numRuns: 60, examples: [[3, "removed"], [3, "ready"], [3, "absent"], [3, "played"], [3, "resume-removed"]] });
});

it("crosses a season only at a confirmed finale, into the immediately following SxxE01", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 2, max: 4 }),
    fc.integer({ min: 1, max: 3 }), fc.boolean(), async (n, s, e, finale) => {
      const { payload, next } = fixture([season(1, [n], n + Number(!finale)), season(s, [e])], [progress(1, n, true)]);
      const advance = s === 2 && e === 1 && finale;
      expect(!!next(1, n)).toBe(advance);
      expect(resolvePrimaryPlaybackTarget(payload)?.status === "playable").toBe(advance);
      expect((await getCinemaLibraryData()).continueWatching).toHaveLength(advance ? 1 : 0);
    }), { numRuns: 50, examples: [[10, 2, 1, true], [10, 2, 1, false], [10, 3, 1, true]] });
});

it("uses the selected season and resumes a partially viewed next episode at its saved offset", async () => {
  const { payload } = fixture([season(1, [1,2]), season(2, [1,2])], [progress(1, 1, true), progress(1, 2, false, 1)]);
  expect(resolvePrimaryPlaybackTarget(payload, { seasonNumber: 2 })).toMatchObject({ seasonNumber: 2, episodeNumber: 1 });
  expect(resolvePrimaryPlaybackTarget(payload)).toMatchObject({ seasonNumber: 1, episodeNumber: 2, startSeconds: 75 });
  expect((await getCinemaLibraryData()).continueWatching[0]).toMatchObject({ seasonNumber: 1, episodeNumber: 2 });
});

it("a single feed episode is independent of the rail and never silently changes to another file", () => {
  fc.assert(fc.property(fc.integer({ min: 2, max: 14 }), fc.boolean(), (n, missing) => {
    const { payload } = fixture([season(1, [1]), season(2, [1, n], 14, missing ? n : undefined)], [progress(1, 1, false)]);
    const targeted = resolvePrimaryPlaybackTarget(payload, { seasonNumber: 2, timelineEpisode: n });
    expect(targeted).toMatchObject({ status: missing ? "choose_episode" : "playable", seasonNumber: 2, episodeNumber: n });
    if (!missing) expect(targeted).toMatchObject({ embyItemId: `ep_2_${n}` });
    expect(resolvePrimaryPlaybackTarget(payload, { seasonNumber: 2, timelineEpisode: null })?.status).toBe("choose_episode");
    expect(resolvePrimaryPlaybackTarget(payload)).toMatchObject({ seasonNumber: 1, episodeNumber: 1, startSeconds: 75 });
  }));
});

it("offers episode one to a first-time viewer from the library and unnumbered batches, even with a zero-position timestamp", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 7 }), fc.integer({ min: 2, max: 100 }),
    fc.constantFrom("empty", "timestamp", "preview"), async (s, n, kind) => {
      const rows = kind === "empty" ? [] : [{ ...progress(s, 1, false), positionTicks: kind === "preview" ? 30_000_000 : 0 }];
      const { payload } = fixture([season(s, [n, 1])], rows);
      const expected = { status: "playable", seasonNumber: s, episodeNumber: 1, embyItemId: `ep_${s}_1`, startSeconds: 0 };
      expect(resolvePrimaryPlaybackTarget(payload)).toMatchObject(expected);
      expect(resolvePrimaryPlaybackTarget(payload, { seasonNumber: s, timelineEpisode: null })).toMatchObject(expected);
      expect(resolvePrimaryPlaybackTarget(payload, { seasonNumber: s, timelineEpisode: n })).toMatchObject({ episodeNumber: n });
      const lib = await getCinemaLibraryData();
      expect(lib.posterEntries[0]?.chooseEpisode).not.toBe(true);
      expect(lib.continueWatching).toHaveLength(0);
    }), { numRuns: 32 });
});

it("does not substitute a later episode for a missing premiere", () => {
  fc.assert(fc.property(fc.integer({ min: 2, max: 150 }), fc.boolean(), (n, absent) => {
    const { payload } = fixture([season(1, absent ? [n] : [1, n], n, 1)], []);
    expect(resolvePrimaryPlaybackTarget(payload)?.status).toBe("choose_episode");
    expect(resolvePrimaryPlaybackTarget(payload, { seasonNumber: 1, timelineEpisode: n })).toMatchObject({ episodeNumber: n });
  }));
});
