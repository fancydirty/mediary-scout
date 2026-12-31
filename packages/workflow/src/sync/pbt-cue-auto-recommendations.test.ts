import { describe, expect, it } from "vitest";
import {
  CUE_AUTO_RECOMMENDATIONS_PREFERENCE, advanceHlcLocal, cinemaPreferenceKey, isCueAutoRecommendationsEnabled,
  isCueAutoRecommendationsKey, resolveCueAutoRecommendations, supportsCuePreferenceV1, type SyncEnvelope,
} from "./index.js";

const host = "h".repeat(43), desk = "d".repeat(43), phone = "p".repeat(43);

function seat(slot: string, value: "0" | "1" | null, at: number): SyncEnvelope {
  return { logicalKey: cinemaPreferenceKey(slot, "cue_auto_recommendations"), deviceId: slot,
    hlc: advanceHlcLocal(null, at, slot), deleted: value === null, payload: value === null ? null : { value } };
}

describe("cue_auto_recommendations portable rules", () => {
  it("is on unless a seat explicitly wrote 0 or false", () => {
    for (const raw of [null, undefined, "", "1", "true", "yes", 0, {}]) expect(isCueAutoRecommendationsEnabled(raw)).toBe(true);
    for (const raw of ["0", "false", " FALSE ", "0 "]) expect(isCueAutoRecommendationsEnabled(raw)).toBe(false);
  });

  it("recognises only a well-formed seat key", () => {
    expect(CUE_AUTO_RECOMMENDATIONS_PREFERENCE).toBe("cue_auto_recommendations");
    expect(isCueAutoRecommendationsKey(cinemaPreferenceKey(phone, "cue_auto_recommendations"))).toBe(true);
    for (const key of ["cue_auto_recommendations", "personal:short:cue_auto_recommendations",
      cinemaPreferenceKey(phone, "preferred_language"), cinemaPreferenceKey(phone, "cue_auto_recommendations") + "x"]) {
      expect(isCueAutoRecommendationsKey(key)).toBe(false);
    }
  });

  it("takes the newest seat by HLC in any delivery order, ignoring unrelated keys", () => {
    const rows = [seat(host, "1", 1_000), seat(desk, "0", 2_000), seat(phone, "1", 3_000),
      { ...seat(phone, "0", 9_000), logicalKey: cinemaPreferenceKey(phone, "preferred_language") }];
    for (const order of [rows, [...rows].reverse(), [rows[2]!, rows[0]!, rows[3]!, rows[1]!]]) {
      expect(resolveCueAutoRecommendations(order)).toBe(true);
    }
    expect(resolveCueAutoRecommendations([seat(host, "1", 1_000), seat(phone, "0", 4_000)])).toBe(false);
    expect(resolveCueAutoRecommendations([])).toBeNull();
    expect(resolveCueAutoRecommendations([seat(desk, null, 2_000)])).toBeNull();
  });

  it("never lets a newer tombstone from a cleared seat mask another seat's live value", () => {
    const live = seat(host, "0", 1_000), tomb = seat(desk, null, 2_000);
    expect(resolveCueAutoRecommendations([live, tomb])).toBe(false);
    expect(resolveCueAutoRecommendations([tomb, live])).toBe(false);
    expect(resolveCueAutoRecommendations([seat(host, "1", 1_000), seat(phone, null, 5_000), seat(desk, "0", 500)])).toBe(true);
  });

  it("skips malformed rows instead of throwing", () => {
    const junk = [null, undefined, 0, "x", { logicalKey: 1 }] as unknown as SyncEnvelope[];
    expect(() => resolveCueAutoRecommendations(junk)).not.toThrow();
    expect(resolveCueAutoRecommendations(junk)).toBeNull();
    expect(resolveCueAutoRecommendations([...junk, seat(phone, "0", 1_000)])).toBe(false);
  });

  it("lets a viewer write only after the current host negotiated cuePreferenceVersion 1", () => {
    const ticket = { holderDeviceId: host, hostEpoch: 3, cuePreferenceVersion: 1 };
    expect(supportsCuePreferenceV1(ticket, host, 3)).toBe(true);
    expect(supportsCuePreferenceV1({ ...ticket, cuePreferenceVersion: undefined }, host, 3)).toBe(false);
    expect(supportsCuePreferenceV1(ticket, desk, 3)).toBe(false);
    expect(supportsCuePreferenceV1(ticket, host, 4)).toBe(false);
    expect(supportsCuePreferenceV1(null, host, 3)).toBe(false);
  });
});
