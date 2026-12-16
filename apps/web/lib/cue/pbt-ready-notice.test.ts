import { expect, it, vi } from "vitest";
import fc from "fast-check";
import { type EpisodeCopy, type TrackedSeasonState } from "@media-track/workflow";
import { reminderPath, reminderText, type CueReminder } from "@media-track/workflow/sync";
import { readyCueNotice } from "./ready-notice";

vi.mock("server-only", () => ({}));

const show = { mediaType: "tv", title: "海边", tmdbId: 45, seasonNumber: 2, condition: "complete" } as const;
const movie = { ...show, mediaType: "movie", seasonNumber: 0, condition: "uhd" } as const;
const copy: EpisodeCopy = { trackedSeasonId: "season", episodeCode: "S01E01", storageId: "direct",
  fileIds: ["f"], sizeBytes: 1_000_000, runId: "indexed", recordedAt: "2026-12-16", quality: "4K" };

function read(request: CueReminder, copies: EpisodeCopy[], allowProxy = false, locked = false) {
  const isMovie = request.mediaType === "movie";
  const state: TrackedSeasonState = {
    accountId: "test", connectedStorageId: "direct",
    title: { type: request.mediaType, tmdbId: 45, id: "t", title: show.title, originalTitle: show.title, year: 2026, aliases: [] },
    season: { id: "season", mediaTitleId: "t", seasonNumber: isMovie ? 1 : 2, qualityPreference: "4K", storageDirectoryId: "d",
      status: "completed", totalEpisodes: isMovie ? 1 : 2, latestAiredEpisode: isMovie ? 1 : 2, latestAiredSource: "metadata" },
    episodes: [],
  };
  const rawStorages = [["direct", "pan115"], ["local", "quark"], ["frozen", "guangya"]].map(([id, provider]) => ({
    id: id!, provider: provider!, status: id === "frozen" ? "frozen" as const : "active" as const,
    accountId: "test", providerUid: id!, label: "", createdAt: "2026-12-16", payload: {},
    rootCid: "r", moviesCid: "m", tvCid: "t", animeCid: "a", frozenAt: null, frozenReason: null,
  }));
  const doc = { path: reminderPath(request), readToken: "r", locked, content: "# 海边\n\n" + reminderText(request) };
  return readyCueNotice({ rawTrackedStates: [state], rawEpisodeCopies: copies, rawStorages, rawProgressRows: [] }, [doc], allowProxy);
}

it("matches one playable copy of each requested episode across drives, without querying the cloud", () => {
  const first = { ...copy, episodeCode: "S02E01" };
  const last = { ...copy, episodeCode: "S02E02", storageId: "local" };
  expect(read(show, [first, last], true)?.reason).toBe("第 2 季 2 集已收齐");
  expect(read(show, [first, last])).toBeNull();
  expect(read(show, [first, last], true, true)).toBeNull();
  fc.assert(fc.property(fc.constantFrom("frozen", "another-account", "local", "direct"), fc.boolean(), fc.boolean(),
    fc.constantFrom("S02E02", "S01E02", "S02E01", "MOVIE"), (storageId, missing, empty, code) => {
      const row = { ...last, storageId, episodeCode: code, fileIds: empty ? [] : ["video"],
        fileStatus: missing ? "missing_on_drive" as const : "present" as const };
      const expected = storageId === "direct" && !missing && !empty && code === "S02E02";
      expect(!!read(show, [row, first, first])).toBe(expected);
    }));
});

it("ignores extras, old quality requests and tombstones even when their label is 4K", () => {
  expect(read(movie, [copy])?.reason).toContain("4K");
  for (const change of [{ runId: "virtual_emby_backfill" }, { episodeCode: "EXTRA" }, { trackedSeasonId: "other" },
    { fileStatus: "missing_on_drive" as const }, { fileIds: [] }, { quality: "1080P" }]) {
    expect(read(movie, [{ ...copy, ...change }])).toBeNull();
  }
});
