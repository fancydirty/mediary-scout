import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const accessHooks = vi.hoisted(() => ({
  canManageCinema: vi.fn(async (_accountId: string, _repo?: unknown) => true),
}));

vi.mock("./sync/access", () => ({
  canManageCinema: (accountId: string, repo?: unknown) => accessHooks.canManageCinema(accountId, repo),
}));

import {
  getActiveChannelCountForTests,
  pollUpdateHoldOnce,
  reconcileCinemaChannels,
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
  beforeEach(() => {
    accessHooks.canManageCinema.mockReset();
    accessHooks.canManageCinema.mockResolvedValue(true);
  });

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

    // When update hold expires (TTL passes) -> next pollUpdateHoldOnce automatically re-wakes paused channels!
    const afterExpiry = await pollUpdateHoldOnce(now + 65_000);
    expect(afterExpiry).toBe(false);
    expect(getActiveChannelCountForTests()).toBe(2);

    // Explicit clearUpdateHold() also wakes channels after a second hold cycle
    const now2 = Date.now();
    setUpdateHold(now2, 60_000);
    expect(await pollUpdateHoldOnce(now2 + 50)).toBe(true);
    expect(getActiveChannelCountForTests()).toBe(0);

    clearUpdateHold();
    expect(await pollUpdateHoldOnce(now2 + 100)).toBe(false);
    expect(getActiveChannelCountForTests()).toBe(2);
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

  it("coalesces concurrent stop() calls and propagates update-hold interruption instead of running afterReconcile", async () => {
    let stopInvocations = 0;
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });

    setChannelSupervisorFactoriesForTests({
      createWeixin: async () => ({
        isActive: () => true,
        stop: async () => {
          stopInvocations += 1;
          await stopGate;
        },
      }),
    });

    await reloadChannel("acct_coal", "wechat");
    const reloadPromise = reloadChannel("acct_coal", "wechat");
    const stopAllPromise = stopAllChannels();
    // Both paths share the single in-flight stop promise
    releaseStop();
    await Promise.all([reloadPromise, stopAllPromise]);
    expect(stopInvocations).toBe(1);

    // Update hold during mutate must fail the transition and NEVER invoke afterReconcile!
    let afterCalled = false;
    await expect(
      withAccountChannelTransition(
        "acct_coal",
        "wechat",
        async () => {
          setUpdateHold(Date.now(), 60_000);
          return "written";
        },
        {
          afterReconcile: async () => {
            afterCalled = true;
          },
        },
      ),
    ).rejects.toThrow("系统正在更新");
    expect(afterCalled).toBe(false);
  });

  it("blocks non-host starts, stops running pollers on demotion, and avoids unconditional restart when already running", async () => {
    let tgStarts = 0;
    let tgStops = 0;
    let wxStarts = 0;
    let wxStops = 0;

    setChannelSupervisorFactoriesForTests({
      createTelegram: async () => {
        tgStarts += 1;
        return {
          isActive: () => true,
          stop: async () => {
            tgStops += 1;
          },
        };
      },
      createWeixin: async () => {
        wxStarts += 1;
        return {
          isActive: () => true,
          stop: async () => {
            wxStops += 1;
          },
        };
      },
    });

    // Non-host cannot start either channel
    accessHooks.canManageCinema.mockResolvedValue(false);
    await reloadChannel("acct_role", "telegram");
    await reconcileCinemaChannels("acct_role");
    expect(tgStarts).toBe(0);
    expect(wxStarts).toBe(0);
    expect(getActiveChannelCountForTests()).toBe(0);

    // Promote to host -> reconcile starts both channels
    accessHooks.canManageCinema.mockResolvedValue(true);
    await reconcileCinemaChannels("acct_role");
    expect(tgStarts).toBe(1);
    expect(wxStarts).toBe(1);
    expect(getActiveChannelCountForTests()).toBe(2);

    // Calling reconcileCinemaChannels again while still eligible MUST NOT restart live pollers
    await reconcileCinemaChannels("acct_role");
    expect(tgStarts).toBe(1);
    expect(tgStops).toBe(0);
    expect(wxStarts).toBe(1);
    expect(wxStops).toBe(0);
    expect(getActiveChannelCountForTests()).toBe(2);

    // Demote back to standby/viewer/evicted -> reliably stops both pollers
    accessHooks.canManageCinema.mockResolvedValue(false);
    await reconcileCinemaChannels("acct_role");
    expect(tgStops).toBe(1);
    expect(wxStops).toBe(1);
    expect(getActiveChannelCountForTests()).toBe(0);

    // Restore host -> starts both again
    accessHooks.canManageCinema.mockResolvedValue(true);
    await reconcileCinemaChannels("acct_role");
    expect(tgStarts).toBe(2);
    expect(wxStarts).toBe(2);
    expect(getActiveChannelCountForTests()).toBe(2);
  });

  it("stops a concurrently starting poller when role demotes mid-startup", async () => {
    let markCreateEntered!: () => void;
    const createEntered = new Promise<void>((resolve) => {
      markCreateEntered = resolve;
    });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let createdStops = 0;
    let allowed = true;
    accessHooks.canManageCinema.mockImplementation(async () => allowed);

    setChannelSupervisorFactoriesForTests({
      createTelegram: async () => {
        markCreateEntered();
        await createGate;
        return {
          isActive: () => true,
          stop: async () => {
            createdStops += 1;
          },
        };
      },
    });

    const startPromise = reloadChannel("acct_race", "telegram");
    try {
      await createEntered;
      // Demote while createTelegram is genuinely in flight and trigger reconcile concurrently
      allowed = false;
      const demotePromise = reconcileCinemaChannels("acct_race");
      releaseCreate();
      await Promise.all([startPromise, demotePromise]);
    } finally {
      releaseCreate();
    }
    expect(createdStops).toBe(1);
    expect(getActiveChannelCountForTests()).toBe(0);
  });

  it("re-verifies canManageCinema on update-hold resume and defers promotion during active hold until hold clears", async () => {
    let tgStarts = 0;
    let wxStarts = 0;
    let allowed = true;
    accessHooks.canManageCinema.mockImplementation(async () => allowed);

    setChannelSupervisorFactoriesForTests({
      createTelegram: async () => {
        tgStarts += 1;
        return { isActive: () => true, stop: async () => undefined };
      },
      createWeixin: async () => {
        wxStarts += 1;
        return { isActive: () => true, stop: async () => undefined };
      },
    });

    // 1. Host running -> update hold -> demoted during hold -> hold clears => MUST stay stopped
    await reconcileCinemaChannels("acct_hold");
    expect(getActiveChannelCountForTests()).toBe(2);

    const now1 = Date.now();
    setUpdateHold(now1, 60_000);
    expect(await pollUpdateHoldOnce(now1 + 100)).toBe(true);
    expect(getActiveChannelCountForTests()).toBe(0);

    allowed = false;
    await pollUpdateHoldOnce(now1 + 65_000);
    expect(getActiveChannelCountForTests()).toBe(0);
    expect(tgStarts).toBe(1);
    expect(wxStarts).toBe(1);

    // 2. Non-host -> update hold active -> promoted during hold -> reconcile defers start until hold clears
    const now2 = Date.now();
    setUpdateHold(now2, 60_000);
    allowed = true;
    await reconcileCinemaChannels("acct_hold", now2 + 100);
    expect(getActiveChannelCountForTests()).toBe(0);
    expect(tgStarts).toBe(1);
    expect(wxStarts).toBe(1);

    clearUpdateHold();
    await pollUpdateHoldOnce(now2 + 200);
    expect(getActiveChannelCountForTests()).toBe(2);
    expect(tgStarts).toBe(2);
    expect(wxStarts).toBe(2);
  });

  it("stops live handles registered by another Next.js bundle via globalThis state and still stops sibling channel if one stop() fails", async () => {
    setChannelSupervisorFactoriesForTests({});
    const key = Symbol.for("mediary-scout.channel-supervisor");
    const globalStore = globalThis as typeof globalThis & {
      [key]?: { handles: Map<string, { handle: { stop: () => Promise<void>; isActive?: () => boolean }; stopPromise: Promise<void> | null }> };
    };
    let wxStopped = false;
    globalStore[key]!.handles.set("acct_bundle:telegram", {
      handle: {
        isActive: () => false,
        stop: async () => {
          throw new Error("tg stop failed");
        },
      },
      stopPromise: null,
    });
    globalStore[key]!.handles.set("acct_bundle:wechat", {
      handle: {
        isActive: () => true,
        stop: async () => {
          wxStopped = true;
        },
      },
      stopPromise: null,
    });

    accessHooks.canManageCinema.mockResolvedValue(false);
    await expect(reconcileCinemaChannels("acct_bundle")).rejects.toThrow("tg stop failed");
    expect(wxStopped).toBe(true);
    expect(getActiveChannelCountForTests()).toBe(0);
  });
});
