import fc from "fast-check";
import { expect, it } from "vitest";
import { createEpisodeStates, episodeCode, reconcileVerifiedFiles, type TrackedSeason } from "../src/domain.js";

it("clears stale metadata when the broadcast catches up, even without a new file", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 99 }), fc.boolean(), (n, repeat) => {
    const season: TrackedSeason = {
      id: "s1", mediaTitleId: "title", seasonNumber: 1, status: "active", qualityPreference: "4K",
      storageDirectoryId: "dir", totalEpisodes: n + 1, latestAiredEpisode: n - 1, latestAiredSource: "metadata",
    };
    const files = [n, n + 1].map(k => ({
      id: String(k), providerFileId: String(k), storageDirectoryId: "dir", name: "show.mkv",
      sizeBytes: 100, episodeCode: episodeCode(1, k),
    }));
    const episodes = reconcileVerifiedFiles({
      season, episodes: createEpisodeStates({ ...season, trackedSeasonId: season.id }), files,
    });
    const updated = reconcileVerifiedFiles({
      season: { ...season, latestAiredEpisode: n }, episodes, files: repeat ? files : [],
    });
    expect(updated[n - 1]).toMatchObject({ airStatus: "aired", metadataStatus: "confirmed", verifiedFileIds: [String(n)] });
    expect(updated[n]).toMatchObject({ airStatus: "unaired", metadataStatus: "provider_ahead" });
    expect(episodes[n - 1]?.metadataStatus).toBe("provider_ahead");
    const corrected = reconcileVerifiedFiles({ season, episodes: updated, files: [] });
    expect(corrected[n - 1]).toMatchObject({ airStatus: "unaired", metadataStatus: "provider_ahead" });
  }));
});

it("respects dated releases on either side of a stale count even during an empty scan", () => {
  const season: TrackedSeason = {
    id: "s1", mediaTitleId: "title", seasonNumber: 1, status: "active", qualityPreference: "4K",
    storageDirectoryId: "dir", totalEpisodes: 2, latestAiredEpisode: 1, latestAiredSource: "metadata",
  };
  const episodes = createEpisodeStates({ ...season, trackedSeasonId: season.id }).map((ep, i) => ({
    ...ep, obtained: true, metadataStatus: "provider_ahead" as const, airDate: i ? "2000-01-02" : "2099-01-01",
  }));
  expect(reconcileVerifiedFiles({ season, episodes, files: [] })).toMatchObject([
    { airStatus: "unaired", metadataStatus: "provider_ahead" },
    { airStatus: "aired", metadataStatus: "confirmed" },
  ]);
});
