import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { cueTitleKey, parseCueIntent, verifiedCuePicks } from "../src/sync/cue.js";

const a = { tmdbId: 1, mediaType: "movie" as const, title: "同名", year: 1991 };
const b = { ...a, mediaType: "anime" as const, year: 2026 };
const c = { ...a, tmdbId: 2, year: 2022 };
const byId = ({ tmdbId, mediaType }: typeof a | typeof b) => ({ tmdbId, mediaType, subtitle: "只说为什么合适" });

describe("Cue binds a spoken choice to the last list actually shown", () => {
  it("keeps the same namespace and rank after reordering the search results, never adopting free-form identity or status", () => {
    fc.assert(fc.property(fc.shuffledSubarray([a, b, c], { minLength: 3 }), fc.integer({ min: 1, max: 3 }), (ordered, rank) => {
      const items = ordered.map(row => ({ ...byId(row), title: "假片名", playable: true, poster: "http://wrong" }));
      const actual = verifiedCuePicks(items, [c, a, b]);
      expect(actual?.map(pick => pick.title)).toEqual(ordered);
      const picked = ordered[rank - 1]!;
      const previous = actual!.map(pick => pick.title);
      expect(verifiedCuePicks([{ rank, subtitle: "只看这部" }], [], previous)).toEqual([{ title: picked, reason: "只看这部" }]);
      const intent = { current: "选中的这部帮我收了", titles: [a, b, c], presented: previous.map(cueTitleKey) };
      for (const title of previous) {
        const result = parseCueIntent(JSON.stringify({ action: "acquire", key: cueTitleKey(title), conditional: false, rank }), intent);
        expect(result.action).toBe(title === picked ? "acquire" : "none");
      }
    }));
  });

  it("never shifts the next title into the hole left by an unverified, duplicate or contradictory suggestion", () => {
    for (const bad of [null, {}, byId(c), { ...byId(b), mediaType: "tv" }, { ...byId(b), tmdbId: 0 },
      { ...byId(a), rank: 2 }, { rank: 3, subtitle: "第三部" }, { ...byId(a), subtitle: "" }]) {
      expect(verifiedCuePicks([bad, byId(b)], [a, b], [a, b])).toBeNull();
    }
    expect(verifiedCuePicks([byId(a), byId(c)], [a], [a, c])).toBeNull();
    expect(verifiedCuePicks([{ ...byId(b), mediaType: "tv" }], [a, b])?.[0]?.title).toEqual(b);
    expect(verifiedCuePicks([byId(a), byId(b), byId(c), byId(a), byId(b)], [a,b,c])).toBeNull();
    const choose = JSON.stringify({ action: "acquire", key: "movie:1", rank: 1, conditional: false });
    expect(parseCueIntent(choose, { current: "帮我获取第一部", titles: [a, b] })).toEqual({ action: "none" });
  });
});
