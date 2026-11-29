import { describe, expect, it } from "vitest";
import {
  computeResumeFloorSeconds,
  hasReachedWatchedThreshold,
  isMeaningfulResumePosition,
  shouldResetResumeOnStartup,
} from "./playback-thresholds.js";

describe("playback-thresholds", () => {
  it("computes bounded 15s-30s resume floors across episodes and movies", () => {
    expect(computeResumeFloorSeconds(0)).toBe(15);
    expect(computeResumeFloorSeconds(120)).toBe(15);
    expect(computeResumeFloorSeconds(400)).toBe(20);
    expect(computeResumeFloorSeconds(1440)).toBe(30);
    expect(computeResumeFloorSeconds(7200)).toBe(30);
  });

  it("evaluates >=90% watched threshold and ignores <=60s micro-clips", () => {
    expect(hasReachedWatchedThreshold(55, 60)).toBe(false);
    expect(hasReachedWatchedThreshold(5400, 6000)).toBe(true);
    expect(hasReachedWatchedThreshold(5399, 6000)).toBe(false);
  });

  it("prevents <=60s clips from being trapped in Continue Watching", () => {
    expect(isMeaningfulResumePosition(16, 20)).toBe(false);
    expect(isMeaningfulResumePosition(45, 60)).toBe(false);
    expect(isMeaningfulResumePosition(10, 1440)).toBe(false);
    expect(isMeaningfulResumePosition(120, 1440)).toBe(true);
    expect(isMeaningfulResumePosition(1350, 1440)).toBe(false); // >= 90%
    expect(isMeaningfulResumePosition(20, 0)).toBe(true);
    expect(isMeaningfulResumePosition(10, 0)).toBe(false);
  });

  it("resets resume point on startup when within 5s of EOF (Filmly parity)", () => {
    expect(shouldResetResumeOnStartup(1436, 1440)).toBe(true);
    expect(shouldResetResumeOnStartup(1440, 1440)).toBe(true);
    expect(shouldResetResumeOnStartup(1430, 1440)).toBe(false);
    expect(shouldResetResumeOnStartup(0, 1440)).toBe(false);
  });
});
