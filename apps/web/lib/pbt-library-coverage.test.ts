import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { TrackedSeasonState } from "@media-track/workflow";
import { filterAndSortLibraryPosters, posterSummary } from "./library-wall";
import { getLibraryWall } from "./library-catalog";

const states: TrackedSeasonState[] = [];
vi.mock("server-only", () => ({}));
vi.mock("./workflow-runtime", () => ({
  getWorkflowRepository: () => ({ listTrackedSeasonStates: async () => states }),
  ensureDemoSeeded: async () => {},
  getActiveWorkspaceScope: async () => ({ accountId: "family", connectedStorageId: null }),
}));

describe("多盘片库的缺集和追更状态", () => {
  it("同一集的多个副本、当季或另一季的超前集不能抵消已经播出的缺集", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 24 }), fc.integer({ min: 1, max: 12 }), fc.boolean(),
      async (aired, gap, nextSeason) => {
        states.length = 0;
        const absent = 1 + gap % aired;
        const title = { id: "tmdb_tv_42", type: "tv" as const, tmdbId: 42, title: "家庭影院", posterPath: "/sample.jpg" };
        for (const seasonNumber of [1, 2]) {
          const id = title.id + "_s" + seasonNumber;
          for (const drive of [0, 1]) {
            const episodes = Array.from({ length: aired + 1 }, (_, index) => {
              const n = index + 1;
              const inLibrary = n <= aired ? seasonNumber !== 1 || n !== absent : seasonNumber === (nextSeason ? 2 : 1);
              const obtained = inLibrary && (n === aired || n % 2 === drive);
              return { obtained, episodeCode: `S0${seasonNumber}E${String(n).padStart(2, "0")}` };
            });
            states.push({ title, connectedStorageId: "drive_" + drive,
              season: { id, status: "active", latestAiredEpisode: aired, totalEpisodes: aired + 1, seasonNumber },
              episodes } as TrackedSeasonState);
          }
        }
        const wall = await getLibraryWall();
        expect(wall).toHaveLength(1);
        const entry = { ...wall[0]!, backdropPath: null, overview: "" };
        expect(entry.obtainedEpisodes).toBe(aired * 2);
        expect(entry.state).toBe("partial");
        expect(posterSummary(entry)).toContain("缺 1 集");
        for (const state of ["airing", "missing", "complete"] as const) {
          expect(filterAndSortLibraryPosters([entry], { type: "tv", state, sort: "added" }))
            .toHaveLength(state === "complete" ? 0 : 1);
        }
      }), { examples: [[2, 2, false], [2, 2, true]], numRuns: 40 });
  });
});
