import fc from "fast-check";
import { expect, it } from "vitest";
import { parseCueQuery, readCueAnswer } from "../src/sync/cue.js";

it("binds a movie answer to its own request without inventing a season, episode or air date", () => {
  const sentAt = 1_790_000_000_000;
  fc.assert(fc.property(fc.integer({ min: 1 }), fc.integer({ min: 1, max: 100 }), fc.boolean(), (tmdbId, count, scoped) => {
    const movie = { hostId: "home", sentAt, requestId: "movie-001", tmdbId, mediaType: "movie", seasonNumber: 0,
      ...(scoped ? { driveKey: "quark:ab" } : {}) } as const;
    const request = parseCueQuery(JSON.stringify(movie), "home", sentAt, { strictKeys: true });
    expect(request).toEqual(movie);
    const result = { tmdbId, mediaType: "movie", seasonNumber: 0, status: "found", count, fourKCount: 1,
      obtained: false, playable: false, busy: false, checkedAt: sentAt, ...(scoped ? { driveKey: movie.driveKey } : {}) };
    const read = (patch: object) => readCueAnswer(JSON.stringify({ ...result, requestId: movie.requestId, ...patch }), request!);
    expect(read({ title: "secret", url: "private" })).toEqual(result);
    for (const patch of [{ mediaType: "tv" }, { tmdbId: tmdbId + 1 }, { seasonNumber: 1 }, { episodeNumber: 0 },
      { episodeNumber: 2 }, { aired: false }, { requestId: "other" }, { checkedAt: sentAt + 60_001 },
      { driveKey: "115:foreign" }, { fourKCount: count + 1 }, { fourKCount: -1 }, { fourKCount: "1" }, { playable: true }]) {
      expect(read(patch)).toBeNull();
    }
    expect(readCueAnswer(JSON.stringify({ ...movie, checkedAt: sentAt, error: "unavailable" }), request!))
      .toEqual({ error: "unavailable" });
  }), { numRuns: 40 });
});
