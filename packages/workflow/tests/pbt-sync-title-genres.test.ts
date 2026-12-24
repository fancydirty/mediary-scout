import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  advanceHlcLocal, canonicalJsonStringify, MAX_TITLE_GENRES, mergeSyncEnvelope,
  normalizeGenreIds, normalizeTitleEnvelope, withTitleGenres, type SyncEnvelope, type TitlePayload,
} from "../src/sync/index.js";

type Title = SyncEnvelope<TitlePayload>;
function title(at: number, genres?: unknown): Title {
  return { logicalKey: "tv:32", deviceId: "host", hlc: advanceHlcLocal(null, at, "host"), deleted: false,
    payload: { title: `标题 ${at}`, ...(genres !== undefined ? { genres } : {}) } as TitlePayload };
}
const join = (a: Title, b: Title) => mergeSyncEnvelope("title", a, b);
const ids = fc.array(fc.integer({ min: 1, max: 100000 }), { maxLength: MAX_TITLE_GENRES });
const arbitrary = fc.tuple(fc.integer({ min: 1, max: 7 }), fc.oneof(ids, fc.constant([]), fc.constant(undefined), fc.constant(["剧情"])));

describe("title numeric genre register", () => {
  it("rejects malformed fields as a whole, including mixed lists, without turning them into []", () => {
    for (const bad of [undefined, null, {}, 16, "16", [0], [-1], [NaN], [Infinity], [1.25], [2 ** 53], [true],
      [16, "剧情"], [16, "18"], Array(MAX_TITLE_GENRES + 1).fill(16)]) {
      expect(normalizeGenreIds(bad)).toBeUndefined();
      expect(withTitleGenres({ genres: bad })).not.toHaveProperty("genres");
      expect(withTitleGenres({ genres: bad }, [99])).toEqual({ genres: [99] });
    }
    expect(normalizeGenreIds([])).toEqual([]);
    expect(normalizeGenreIds([999999, 35, 16, 35])).toEqual([16, 35, 999999]);
    expect(normalizeGenreIds(Array(MAX_TITLE_GENRES).fill(16))).toEqual([16]);
  });

  it("retains the witness through old-client edits but lets a later [] dominate it", () => {
    const old = join(title(1, [35, 16]), title(3));
    expect(old.mergeState).toHaveLength(2);
    expect(old.payload).toEqual({ title: "标题 3", genres: [16, 35] });
    const cleared = join(old, title(2, []));
    expect(cleared.payload).toEqual({ title: "标题 3", genres: [] });
    expect(join(cleared, title(4, []))).toEqual(title(4, []));
    const bad = { ...title(3, "动画"), mergeState: [title(3, ["动画"]), title(1, [16, 16])] };
    const normalized = normalizeTitleEnvelope(bad);
    expect(normalized.payload).not.toHaveProperty("genres");
    expect(normalized.mergeState?.[0]?.payload).not.toHaveProperty("genres");
    expect(normalized.mergeState?.[1]?.payload).toHaveProperty("genres", [16]);
    expect(join(bad, bad)).toEqual({ ...normalized, payload: { title: "标题 3", genres: [16] } });
  });

  it("recomputes a stale title head from retained mergeState witnesses even on the identical-envelope path", () => {
    const olderWithGenre = title(1, [16]);
    const newerWithoutGenre = title(3);
    const stale: Title = {
      ...newerWithoutGenre,
      mergeState: [newerWithoutGenre, olderWithGenre],
    };
    expect(stale.payload).not.toHaveProperty("genres");
    expect(join(stale, stale)).toEqual({
      ...stale,
      payload: { title: "标题 3", genres: [16] },
    });
  });

  it("types normalizeTitleEnvelope output with optional numeric genres", () => {
    const strictInput: SyncEnvelope<{ title: string; genres: number[] }> = {
      logicalKey: "tv:32", deviceId: "host", hlc: advanceHlcLocal(null, 1, "host"),
      deleted: false, payload: { title: "Test", genres: [35, 16] },
    };
    const normalized = normalizeTitleEnvelope(strictInput);
    const optionalGenres: number[] | undefined = normalized.payload?.genres;
    expect(optionalGenres).toEqual([16, 35]);
    const invalidInput: SyncEnvelope<{ title: string; genres: string[] }> = {
      logicalKey: "tv:32", deviceId: "host", hlc: advanceHlcLocal(null, 1, "host"),
      deleted: false, payload: { title: "Test", genres: ["动画"] },
    };
    const stripped = normalizeTitleEnvelope(invalidInput);
    const strippedGenres: number[] | undefined = stripped.payload?.genres;
    expect(strippedGenres).toBeUndefined();
  });

  it("a legacy edit cannot erase the most recent verified list or resurrect IDs after a clear", () => {
    fc.assert(fc.property(ids, ids, (first, next) => {
      const latest = join(join(title(1, first), title(3)), title(2, next));
      expect(latest.payload?.genres).toEqual([...new Set(next)].sort((a, b) => a - b));
      expect(join(latest, title(4, [])).payload?.genres).toEqual([]);
    }));
  });

  it("canonicalizes round trips and joins commutatively, associatively and idempotently, even on ties", () => {
    fc.assert(fc.property(arbitrary, arbitrary, arbitrary, (x, y, z) => {
      const a = title(...x), b = title(...y), c = title(...z);
      const clean = normalizeTitleEnvelope(a);
      expect(normalizeTitleEnvelope(clean)).toEqual(clean);
      expect(join(a, a)).toEqual(clean);
      expect(join(a, b)).toEqual(join(b, a));
      const result = join(join(a, b), c);
      expect(result).toEqual(join(a, join(b, c)));
      expect(join(result, result)).toEqual(result);
      expect(normalizeTitleEnvelope(JSON.parse(canonicalJsonStringify(result)))).toEqual(result);
    }), { numRuns: 300 });
  });
});
