import fc from "fast-check";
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

  it("binds drive-scoped queries and answers to the same portable driveKey and preserves partial without leaking setup fields", () => {
    const scoped = { ...request, driveKey: "quark:uid_quark_1" };
    expect(parseCueQuery(JSON.stringify(scoped), scoped.hostId, scoped.sentAt)).toEqual(scoped);

    // Malformed or non-portable driveKey must fail closed (never drop driveKey to widen search)
    for (const badDriveKey of ["", " ", "pan115:1", "cs_quark_local", "quark:", "quark: ", "quark:a\nb", "quark:\0", "quark:" + "x".repeat(200), null, 123]) {
      expect(parseCueQuery(JSON.stringify({ ...request, driveKey: badDriveKey }), request.hostId, request.sentAt)).toBeNull();
    }

    // Matching scoped answer passes and preserves driveKey + partial, while stripping setup/sensitive fields
    const scopedReply = { ...reply, driveKey: scoped.driveKey, partial: true as const, sourceSetup: "repair", url: "https://private.invalid" };
    const parsed = readCueAnswer(JSON.stringify(scopedReply), scoped);
    expect(parsed).toEqual({
      tmdbId: scoped.tmdbId,
      mediaType: scoped.mediaType,
      seasonNumber: scoped.seasonNumber,
      episodeNumber: scoped.episodeNumber,
      status: "found",
      aired: true,
      obtained: false,
      playable: false,
      busy: false,
      count: 1,
      checkedAt: reply.checkedAt,
      driveKey: scoped.driveKey,
      partial: true,
    });
    expect(parsed).not.toHaveProperty("sourceSetup");
    expect(parsed).not.toHaveProperty("url");

    // Unbound legacy reply (no driveKey) or wrong driveKey must be rejected for a scoped request
    expect(readCueAnswer(JSON.stringify(reply), scoped)).toBeNull();
    expect(readCueAnswer(JSON.stringify({ ...reply, driveKey: "115:uid_115_1" }), scoped)).toBeNull();
    // Scoped reply must also be rejected for an unscoped request
    expect(readCueAnswer(JSON.stringify({ ...reply, driveKey: scoped.driveKey }), request)).toBeNull();
    // Error replies obey the same driveKey binding
    const scopedError = { ...scoped, checkedAt: scoped.sentAt + 50, error: "unavailable" as const };
    expect(readCueAnswer(JSON.stringify(scopedError), scoped)).toEqual({ error: "unavailable" });
    expect(readCueAnswer(JSON.stringify({ ...request, checkedAt: request.sentAt + 50, error: "unavailable" }), scoped)).toBeNull();
    expect(readCueAnswer(JSON.stringify(scopedError), request)).toBeNull();

    // partial is only valid when true on a "found" result
    expect(readCueAnswer(JSON.stringify({ ...reply, partial: false }), request)).toBeNull();
    expect(readCueAnswer(JSON.stringify({ ...reply, status: "empty", count: 0, partial: true }), request)).toBeNull();
  });

  it("property: readCueAnswer never accepts an answer whose driveKey differs from the request or carries invalid partial", () => {
    const brandArb = fc.constantFrom("115", "123", "quark", "uc", "guangya", "tianyi");
    const uidArb = fc.stringMatching(/^[A-Za-z0-9._-]{1,24}$/);
    const driveKeyArb = fc.tuple(brandArb, uidArb).map(([b, u]) => `${b}:${u}`);
    const maybeDriveKeyArb = fc.option(driveKeyArb, { nil: undefined });

    fc.assert(fc.property(
      maybeDriveKeyArb,
      maybeDriveKeyArb,
      fc.constantFrom("found", "empty", "inconclusive", "unconfigured", "unavailable") as fc.Arbitrary<"found" | "empty" | "inconclusive" | "unconfigured" | "unavailable">,
      fc.option(fc.constant(true as const), { nil: undefined }),
      (reqDrive, ansDrive, status, partial) => {
        const q = parseCueQuery(JSON.stringify({
          ...request,
          ...(reqDrive !== undefined ? { driveKey: reqDrive } : {}),
        }), request.hostId, request.sentAt);
        expect(q).not.toBeNull();

        const rawAnswer = JSON.stringify({
          ...reply,
          status,
          count: status === "found" ? 2 : 0,
          ...(ansDrive !== undefined ? { driveKey: ansDrive } : {}),
          ...(partial !== undefined ? { partial } : {}),
          sourceSetup: "configure",
        });

        const result = readCueAnswer(rawAnswer, q!);
        const expectedValid = reqDrive === ansDrive && (partial === undefined || status === "found");
        if (!expectedValid) {
          expect(result).toBeNull();
        } else {
          expect(result).not.toBeNull();
          expect(result).not.toHaveProperty("sourceSetup");
          if (reqDrive !== undefined) {
            expect((result as { driveKey?: string }).driveKey).toBe(reqDrive);
          } else {
            expect(result).not.toHaveProperty("driveKey");
          }
          if (partial === true) {
            expect((result as { partial?: boolean }).partial).toBe(true);
          } else {
            expect(result).not.toHaveProperty("partial");
          }
        }
      },
    ), { numRuns: 100 });
  });
});
