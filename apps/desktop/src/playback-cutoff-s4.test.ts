import { afterEach, expect, it, vi } from "vitest";

const osState = vi.hoisted(() => ({ uptimeSec: 100 }));
vi.mock("node:os", async importOriginal => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, uptime: () => osState.uptimeSec };
});

import { PlaybackCutoff } from "./playback-cutoff.js";

afterEach(() => {
  osState.uptimeSec = 100;
});

it("allowed() synchronously invalidates when bootDeadline has passed even without clock() advance or wake()", () => {
  const now = 1_000;
  const stop = vi.fn();
  const cutoff = new PlaybackCutoff(() => now, stop);

  cutoff.update({
    view: "cinema",
    role: "viewer",
    deadline: now + 10_000,
    partition: "cinema-1",
    version: 1,
  });
  expect(cutoff.allowed()).toBe(true);
  expect(stop).not.toHaveBeenCalled();

  // Simulate OS sleep where uptime jumped past bootDeadline while clock() & timer lagged.
  osState.uptimeSec = 110;
  expect(cutoff.allowed()).toBe(false);
  expect(stop).toHaveBeenCalledTimes(1);
  cutoff.dispose();
});
