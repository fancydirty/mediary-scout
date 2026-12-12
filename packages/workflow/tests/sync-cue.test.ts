import { describe, expect, it } from "vitest";
import { cueDecisionPrompt, cueTitleKey, parseCueIntent, parseCueQuery, readCueAnswer } from "../src/sync/cue.js";

const ice = { tmdbId: 283428, title: "冰之城墙", mediaType: "anime" as const, year: 2026 };
const movie = { ...ice, mediaType: "movie" as const };
const episode = { seasonNumber: 2, episodeNumber: 1 };
const context = { current: "把第 1 集换了", titles: [ice, movie], focused: { ...ice, seasonNumber: 2, overview: "不可传给判断模型" } };
const request = { tmdbId: ice.tmdbId, mediaType: ice.mediaType, ...episode, requestId: "request_example", hostId: "host", sentAt: 12345678 };
const reply = { ...request, count: 1, status: "found", aired: true, obtained: false, playable: false, busy: false, checkedAt: request.sentAt + 100 };

describe("portable Cue contracts", () => {
  it("matches namespace, episode scope and a concrete decision without passing arbitrary movie text", () => {
    const decision = { action: "replace", key: cueTitleKey(ice), conditional: false, ...episode };
    expect(parseCueIntent(JSON.stringify(decision), context)).toEqual({ action: "replace", key: "tv:283428", conditional: false, episode });
    expect(cueDecisionPrompt(context)).not.toContain("不可传给判断模型");
    expect(parseCueIntent(JSON.stringify({ ...decision, seasonNumber: null }), context)).toEqual({ action: "clarify", question: "哪一季？" });
    for (const altered of [{ action: "delete" }, { action: "acquire" }, { key: cueTitleKey(movie) }, { key: "tv:3" }, { conditional: "yes" }]) {
      expect(parseCueIntent(JSON.stringify({ ...decision, ...altered }), context)).toEqual({ action: "none" });
    }
    expect(parseCueIntent("不是结构化结果", context)).toEqual({ action: "none" });
  });
  it("lets only the primary resolve the latest episode and preserves an unknown state", () => {
    const { episodeNumber: _, ...latest } = request;
    expect(parseCueQuery(JSON.stringify(latest), request.hostId, request.sentAt)).toEqual(latest);
    expect(parseCueQuery(JSON.stringify({ ...request, episodeNumber: 0 }), request.hostId, request.sentAt)).toBeNull();
    const result = JSON.stringify({ ...reply, episodeNumber: 11 });
    expect(readCueAnswer(result, latest)).toMatchObject({ episodeNumber: 11, count: 1 });
    expect(readCueAnswer(result, request)).toBeNull();
    for (const other of [{ seasonNumber: 1 }, { episodeNumber: 0 }, { episodeNumber: undefined }, { obtained: false, playable: true }]) {
      expect(readCueAnswer(JSON.stringify({ ...reply, ...other }), latest)).toBeNull();
    }
    const error = { ...latest, checkedAt: request.sentAt + 80, error: "unavailable" };
    expect(readCueAnswer(JSON.stringify(error), latest)).toEqual({ error: "unavailable" });
    expect(readCueAnswer(JSON.stringify(error), request)).toBeNull();
  });
  it("checks host, freshness, episode and request binding and projects only safe result fields", () => {
    const raw = JSON.stringify({ ...request, notes: "不能离开本机" });
    expect(parseCueQuery(raw, request.hostId, request.sentAt)).toEqual(request);
    expect(parseCueQuery(raw, "unknown", request.sentAt)).toBeNull();
    expect(parseCueQuery(raw, request.hostId, request.sentAt + 60_001)).toBeNull();
    expect(readCueAnswer(JSON.stringify({ ...reply, url: "private" }), request)).not.toHaveProperty("url");
    for (const invalid of [{ episodeNumber: 2 }, { mediaType: "movie" }, { tmdbId: 1 }, { requestId: "tampered" },
      { count: 0 }, { status: "empty" }, { busy: null }, { checkedAt: 1 }]) {
      expect(readCueAnswer(JSON.stringify({ ...reply, ...invalid }), request)).toBeNull();
    }
  });
});
