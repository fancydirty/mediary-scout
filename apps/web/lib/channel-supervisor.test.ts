import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  getActiveChannelCountForTests,
  pollUpdateHoldOnce,
  reloadChannel,
  setChannelSupervisorFactoriesForTests,
  stopAllChannels,
  withAccountChannelTransition,
} from "./channel-supervisor";
import { clearUpdateHold, setUpdateHold } from "./update-hold";

vi.mock("./demo-mode", () => ({
  isDemoMode: () => false,
}));

describe("channel-supervisor lifecycle & concurrency guarantees", () => {
  afterEach(async () => {
    clearUpdateHold();
    await stopAllChannels();
    setChannelSupervisorFactoriesForTests(null);
  });

  it("serializes concurrent reloadChannel calls so old.stop() ALWAYS completes BEFORE new instance starts", async () => {
    const timeline: string[] = [];
    let seq = 0;

    setChannelSupervisorFactoriesForTests({
      createTelegram: async () => {
        const id = ++seq;
        timeline.push(`start:${id}`);
        return {
          stop: async () => {
            timeline.push(`stop_begin:${id}`);
            await new Promise((r) => setTimeout(r, 25));
            timeline.push(`stop_end:${id}`);
          },
        };
      },
    });

    await reloadChannel("acct_1", "telegram");
    // Fire two overlapping hot reloads simultaneously
    await Promise.all([reloadChannel("acct_1", "telegram"), reloadChannel("acct_1", "telegram")]);

    expect(timeline).toEqual([
      "start:1",
      "stop_begin:1",
      "stop_end:1",
      "start:2",
      "stop_begin:2",
      "stop_end:2",
      "start:3",
    ]);
    expect(getActiveChannelCountForTests()).toBe(1);
  });

  it("stops all active pollers cleanly when an update hold is active and blocks new starts during hold", async () => {
    const stopped: string[] = [];
    setChannelSupervisorFactoriesForTests({
      createTelegram: async () => ({
        stop: async () => {
          stopped.push("telegram");
        },
      }),
      createWeixin: async () => ({
        stop: async () => {
          stopped.push("wechat");
        },
      }),
    });

    await reloadChannel("acct_1", "telegram");
    await reloadChannel("acct_1", "wechat");
    expect(getActiveChannelCountForTests()).toBe(2);

    const now = Date.now();
    setUpdateHold(now, 60_000);
    const triggered = await pollUpdateHoldOnce(now + 100);
    expect(triggered).toBe(true);
    expect(stopped.sort()).toEqual(["telegram", "wechat"]);
    expect(getActiveChannelCountForTests()).toBe(0);

    // Reload during active update hold must stay stopped!
    await reloadChannel("acct_1", "telegram");
    expect(getActiveChannelCountForTests()).toBe(0);
  });

  it("withAccountChannelTransition runs afterReconcile after startup and unblocks recovery when a failed stop confirms inactive", async () => {
    const timeline: string[] = [];
    let active = true;
    let firstStop = true;

    setChannelSupervisorFactoriesForTests({
      createWeixin: async () => {
        timeline.push("start");
        return {
          isActive: () => active,
          stop: async () => {
            timeline.push("stop");
            if (firstStop) {
              firstStop = false;
              active = false; // runner exited before post-shutdown cleanup threw
              throw new Error("transient post-stop notify error");
            }
          },
        };
      },
    });

    await reloadChannel("acct_wx", "wechat");
    expect(getActiveChannelCountForTests()).toBe(1);

    // First transition fails on stop(), but because isActive() is now false, handle is cleared
    await expect(
      withAccountChannelTransition("acct_wx", "wechat", async () => {
        timeline.push("mutate_should_not_run");
      }),
    ).rejects.toThrow("transient post-stop notify error");
    expect(getActiveChannelCountForTests()).toBe(0);

    // Second transition recovers cleanly and executes afterReconcile strictly AFTER start!
    active = true;
    await withAccountChannelTransition(
      "acct_wx",
      "wechat",
      async () => {
        timeline.push("mutate");
        return "ok";
      },
      {
        afterReconcile: async (val) => {
          timeline.push(`after:${val}`);
        },
      },
    );
    expect(timeline).toEqual(["start", "stop", "mutate", "start", "after:ok"]);
    expect(getActiveChannelCountForTests()).toBe(1);
  });
});
