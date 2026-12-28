import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { syncSeasonNeed } from "../src/acquisition-v2/sync-need.js";
import { bridgeV2WorkflowToResult } from "../src/acquisition-v2/workflow-v2-bridge.js";
import type { RunAcquisitionV2WorkflowResult } from "../src/acquisition-v2/workflow-v2.js";
import { createEpisodeStates, type MediaTitle, type TrackedSeason } from "../src/domain.js";
import { syncSeasonAgainstMetadata } from "../src/season-sync.js";
import { prepareTrackingTarget, TmdbMetadataProvider, TmdbNotFoundError } from "../src/tmdb-provider.js";

const runs = { numRuns: 150, seed: 0x2508 };
const now = new Date("2026-09-30T23:59:59.999Z");
const nowIso = () => now.toISOString();
const title: MediaTitle = {
  id: "tmdb_tv_100", tmdbId: 100, type: "tv", title: "Example", originalTitle: "Example", year: 2026, aliases: [],
};
const episodeCodes = (season: number, count: number) =>
  Array.from({ length: count }, (_, i) => `S${String(season).padStart(2, "0")}E${String(i + 1).padStart(2, "0")}`);

const seasonInventory = fc.record({
  files: fc.array(fc.boolean(), { minLength: 1, maxLength: 14 }),
  unaired: fc.nat(16),
  staleCompleted: fc.boolean(),
  ahead: fc.array(fc.boolean(), { maxLength: 4 }),
});

function bridgedFacts(facts: Pick<RunAcquisitionV2WorkflowResult, "obtained" | "providerAhead" | "stillMissing" | "missingBefore">): RunAcquisitionV2WorkflowResult {
  return {
    ...facts,
    directories: { showDirectoryId: "show", seasonDirectoryIds: {}, stagingDirectoryId: "staging" },
    outcome: { resourceSnapshots: [], decisions: [], transferAttempts: [] },
    agentText: "",
    auditEvents: [],
  };
}

describe("season need and bridge properties", () => {
  it("partitions each season's aired episodes and ignores out-of-scope inventory", () => {
    fc.assert(fc.property(fc.array(seasonInventory, { minLength: 2, maxLength: 5 }), (inventories) => {
      const seasons = inventories.map(({ files, unaired, ahead }, i) => ({
        seasonNumber: 2 * i + 1,
        latestAiredEpisode: Math.max(files.length - unaired, 0),
        files: [...files, ...ahead],
      }));
      const rows = seasons.flatMap((season) => episodeCodes(season.seasonNumber, season.files.length).map((code, i) => ({
        code, have: season.files[i]!, aired: i < season.latestAiredEpisode,
      })));
      const known = rows.filter((row) => row.have).map((row) => row.code);
      const result = syncSeasonNeed({ seasons, obtained: [...known, ...known, "S02E01"] });
      expect(result.missing).toEqual(rows.filter((row) => row.aired && !row.have).map((row) => row.code));
      expect(result.obtained).toEqual(rows.filter((row) => row.aired && row.have).map((row) => row.code));
      expect(result.providerAhead).toEqual(rows.filter((row) => !row.aired && row.have).map((row) => row.code));
    }), runs);
  });

  it("graduates only fully aired seasons with every episode obtained, even with stale status or extra copies", () => {
    const completeOrOneGap = fc.integer({ min: 1, max: 20 }).chain((total) => fc.record({
      total: fc.constant(total),
      missingEpisode: fc.integer({ min: 0, max: total }), // zero = no gap; otherwise head, middle, or tail
      notAired: fc.integer({ min: 0, max: total }),
      aheadCount: fc.integer({ min: 0, max: 4 }),
      staleCompleted: fc.boolean(),
    }));
    fc.assert(fc.property(fc.array(completeOrOneGap, { minLength: 2, maxLength: 5 }), (scenarios) => {
      const seasons = scenarios.map((scenario, i) => ({
        seasonNumber: i + 1,
        totalEpisodes: scenario.total,
        latestAiredEpisode: scenario.total - scenario.notAired,
        qualityPreference: "1080p",
        status: scenario.staleCompleted ? "completed" as const : "active" as const,
      }));
      const obtained: string[] = [];
      const providerAhead: string[] = [];
      const stillMissing: string[] = [];
      scenarios.forEach(({ total, missingEpisode, notAired, aheadCount }, i) => {
        episodeCodes(i + 1, total + aheadCount).forEach((code, j) => {
          if (j < total - notAired) (j + 1 === missingEpisode ? stillMissing : obtained).push(code);
          else if (j + 1 !== missingEpisode) providerAhead.push(code);
        });
      });
      const result = bridgeV2WorkflowToResult({
        title, mode: "series", seasons, workflowRunId: "patrol", now: nowIso,
        v2: bridgedFacts({ obtained, providerAhead, stillMissing, missingBefore: stillMissing }),
      });
      expect(result.seasons.map(({ season }) => [season.seasonNumber, season.status])).toEqual(
        scenarios.map(({ missingEpisode, notAired }, i) => [i + 1, missingEpisode === 0 && notAired === 0 ? "completed" : "active"]),
      );
    }), runs);
  });

  it("suppresses a completion notification iff already durably announced and nothing new landed", () => {
    // Test the bridge boundary: the worker resolves durable tracking_completed history to this bool.
    fc.assert(fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }), fc.option(fc.boolean(), { nil: undefined }), (newlyLanded, prior) => {
      const obtained = episodeCodes(1, newlyLanded.length);
      const missingBefore = obtained.filter((_, i) => newlyLanded[i]);
      const result = bridgeV2WorkflowToResult({
        title, mode: "type3", workflowRunId: "other-drive-patrol", now: nowIso,
        ...(prior === undefined ? {} : { completionAlreadyNotified: prior }),
        seasons: [{ seasonNumber: 1, totalEpisodes: obtained.length, latestAiredEpisode: obtained.length, qualityPreference: "4K", status: "active" }],
        v2: bridgedFacts({ obtained, providerAhead: [], stillMissing: [], missingBefore }),
      });
      expect(result.seasons[0]?.season.status).toBe("completed");
      expect(result.notification.kind).toBe("tracking_completed");
      expect(result.notification.report?.newlyObtained).toEqual(missingBefore.map((code) => code.slice(3)));
      expect(result.notifications).toEqual(prior && missingBefore.length === 0 ? [] : [result.notification]);
    }), runs);
  });
});

const dates = { past: "2026-09-30", today: "2026-10-01", future: "2026-10-02", missing: null };
const day = fc.constantFrom<keyof typeof dates>("past", "today", "future", "missing");
const schedule = fc.array(day, { minLength: 1, maxLength: 12 });
const tvPath = `/3/tv/${title.tmdbId}`;
const tvDetails = {
  id: title.tmdbId, name: title.title, original_name: title.originalTitle, first_air_date: "2026-01-01",
  number_of_episodes: 99, overview: "", poster_path: null, backdrop_path: null,
  seasons: [{ season_number: 1, episode_count: 99 }],
};

function prepareSeason(seasonNumber: number, reply: (path: string) => unknown) {
  const provider = new TmdbMetadataProvider({
    readToken: "test-token",
    fetchJson: async (url) => reply(new URL(url).pathname),
  });
  return prepareTrackingTarget({ tmdbId: title.tmdbId, mediaType: "tv", seasonNumber, qualityPreference: "1080p", metadataProvider: provider, now });
}

const latestAiredFromSchedule = (days: ReadonlyArray<keyof typeof dates>) =>
  days.reduce((latest, date, i) => date === "past" || date === "today" ? i + 1 : latest, 0);

describe("metadata reconciliation properties", () => {
  it("uses the latest episode dated on or before today in Shanghai without a same-season cursor", async () => {
    await fc.assert(fc.asyncProperty(schedule, fc.boolean(), async (days, otherSeasonCursor) => {
      const result = await prepareSeason(2, (path) => {
        if (path === tvPath) return {
          ...tvDetails, last_episode_to_air: otherSeasonCursor ? { season_number: 1, episode_number: 99 } : null,
        };
        if (path === `${tvPath}/season/2`) return {
          season_number: 2, episodes: days.map((day, i) => ({ episode_number: i + 1, air_date: dates[day] })),
        };
        throw new Error(`unexpected fixture path: ${path}`);
      });
      expect(result.season.latestAiredEpisode).toBe(latestAiredFromSchedule(days));
    }), runs);
  });

  it("retains obtained episode metadata and file bindings through metadata rollbacks", () => {
    const rollback = fc.integer({ min: 1, max: 18 }).chain((total) => fc.record({
      total: fc.constant(total),
      latest: fc.integer({ min: 1, max: total }),
      freshTotal: fc.integer({ min: 0, max: total - 1 }),
      obtained: fc.subarray(episodeCodes(3, total + 2), { minLength: 1 }),
      status: fc.constantFrom("active" as const, "completed" as const),
      cursorRoll: fc.nat(18),
    }));
    fc.assert(fc.property(rollback, ({ total, latest, freshTotal, obtained, status, cursorRoll }) => {
      const freshAired = cursorRoll % latest;
      const season: TrackedSeason = {
        id: `${title.id}_s3`, mediaTitleId: title.id, seasonNumber: 3, qualityPreference: "1080p", storageDirectoryId: "season-3",
        status, totalEpisodes: total, latestAiredEpisode: latest, latestAiredSource: "metadata",
      };
      const held = new Set(obtained);
      const episodes = createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 3, totalEpisodes: total + 2, latestAiredEpisode: latest })
        .filter((episode, i) => i < total || held.has(episode.episodeCode))
        .map((episode, i) => ({
          ...episode, obtained: held.has(episode.episodeCode), title: `Episode ${i + 1}`, airDate: dates.past,
          metadataStatus: i >= latest && held.has(episode.episodeCode) ? "provider_ahead" as const : episode.metadataStatus,
          verifiedFileIds: held.has(episode.episodeCode) ? [`video-${episode.episodeCode}`, `sub-${episode.episodeCode}`] : [],
        }));
      const before = episodes.filter((episode) => episode.obtained).map(({ airStatus: _airStatus, ...retained }) => ({
        ...retained, verifiedFileIds: [...retained.verifiedFileIds],
      }));
      const result = syncSeasonAgainstMetadata({ season, episodes, latestAiredEpisode: freshAired, totalEpisodes: freshTotal });
      expect(result.season).toMatchObject({ totalEpisodes: total, status });
      expect(result.season.latestAiredEpisode).toBeLessThanOrEqual(latest);
      expect(result.season.latestAiredEpisode).toBeGreaterThanOrEqual(freshAired);
      expect(result.episodes.filter((episode) => episode.obtained).map(({ airStatus: _airStatus, ...retained }) => retained)).toEqual(before);
    }), runs);
  });

  it("restores a 404 season only when one matching named subgroup exists across all episode groups", async () => {
    const group = fc.record({
      type: fc.constantFrom(1, 2, 3, 6, 7),
      subgroups: fc.array(fc.record({ name: fc.constantFrom("english", "chinese", "other-season", "order-only"), days: schedule }), { maxLength: 3 }),
    });
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 12 }), fc.array(group, { maxLength: 4 }), async (season, groups) => {
      const originalError = new TmdbNotFoundError("episode season deleted");
      const names = { english: `Season ${season}`, chinese: `第 ${season} 季`, "other-season": `Season ${season + 1}`, "order-only": "Part 1" };
      const matches = groups.flatMap(({ subgroups }) => subgroups.filter(({ name }) => name === "english" || name === "chinese"));
      const result = prepareSeason(season, (path) => {
        if (path === tvPath) return tvDetails;
        if (path === `${tvPath}/season/${season}`) throw originalError;
        if (path === `${tvPath}/episode_groups`) return { results: groups.map(({ type }, i) => ({ id: `group-${i}`, type })) };
        for (const [i, { type, subgroups }] of groups.entries()) {
          if (path !== `/3/tv/episode_group/group-${i}`) continue;
          return {
            id: `group-${i}`, type,
            groups: subgroups.map(({ name, days }, j) => ({
              id: `subgroup-${i}-${j}`, name: names[name], order: season,
              episodes: days.map((day, k) => ({ episode_number: 100 + k, order: k, air_date: dates[day] })).reverse(),
            })),
          };
        }
        throw new Error(`unexpected fixture path: ${path}`);
      });
      if (matches.length === 1) {
        const { days } = matches[0]!;
        await expect(result).resolves.toMatchObject({ season: {
          seasonNumber: season, totalEpisodes: days.length, latestAiredEpisode: latestAiredFromSchedule(days),
        } });
      } else {
        await expect(result).rejects.toBeInstanceOf(TmdbNotFoundError);
      }
    }), runs);
  });
});
