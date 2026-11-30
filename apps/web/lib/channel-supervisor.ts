/**
 * Process-wide singleton supervisor for Muse bidirectional external channels
 * (Telegram Bot & WeChat iLink).
 *
 * Mounted on `globalThis[Symbol.for("mediary-scout.channel-supervisor")]` (same convention
 * as `update-hold.ts`) so Next.js `instrumentation.ts` and Route Handlers share the EXACT
 * same live instances — guaranteeing serialized hot-reloads (`await old.stop()` BEFORE
 * starting the new poller) and preventing `409 Conflict` / dual-poller cursor races.
 */

import {
  TelegramMuseBot,
  WeixinMuseBot,
  type ExternalChannelKind,
} from "@media-track/workflow";
import { isDemoMode } from "./demo-mode";
import { resolveSafeTelegramApiRoot } from "./llm-endpoint-guard";
import {
  CHANNEL_TG_PAIRING_PENDING_KEY,
  CHANNEL_WX_SYNC_BUF_KEY,
  getTelegramConfig,
  getWeixinConfig,
  saveWeixinContextToken,
  setTelegramStatus,
  setWeixinStatus,
  upsertTelegramPairingPendingCas,
} from "./muse/channel-store";
import {
  cancelChannelPendingForUser,
  formatChannelQueueSummary,
  handleChannelConfirmCallback,
  runMuseChannelTurn,
} from "./muse/run-channel-turn";
import { isUpdateHoldActive } from "./update-hold";
import { getLocalTmdbImageCache, getWorkflowRepository } from "./workflow-runtime";

export interface ManagedChannelHandle {
  stop: () => Promise<void>;
  /** Optional liveness check: returns `false` once the underlying poll loop has definitely exited. */
  isActive?: () => boolean;
}

export type ChannelReconcileOutcome =
  | "started"
  | "stopped"
  | "interrupted_shutdown"
  | "paused_update_hold";

export interface ChannelRunnerFactories {
  createTelegram?: (accountId: string) => Promise<ManagedChannelHandle | null>;
  createWeixin?: (accountId: string) => Promise<ManagedChannelHandle | null>;
}

interface ManagedHandleEntry {
  handle: ManagedChannelHandle;
  stopPromise: Promise<void> | null;
}

interface SupervisorState {
  started: boolean;
  generation: number;
  stopping: boolean;
  stopPromise: Promise<void> | null;
  handles: Map<string, ManagedHandleEntry>;
  serialLocks: Map<string, Promise<void>>;
  pausedForUpdateHold: boolean;
  pausedTargets: Set<string>;
  holdPollPromise: Promise<boolean> | null;
  holdWatcher: ReturnType<typeof setInterval> | null;
  signalsRegistered: boolean;
  testFactories: ChannelRunnerFactories | null;
}

const SUPERVISOR_KEY = Symbol.for("mediary-scout.channel-supervisor");

function getState(): SupervisorState {
  const store = globalThis as typeof globalThis & { [SUPERVISOR_KEY]?: SupervisorState };
  store[SUPERVISOR_KEY] ??= {
    started: false,
    generation: 0,
    stopping: false,
    stopPromise: null,
    handles: new Map(),
    serialLocks: new Map(),
    pausedForUpdateHold: false,
    pausedTargets: new Set(),
    holdPollPromise: null,
    holdWatcher: null,
    signalsRegistered: false,
    testFactories: null,
  };
  return store[SUPERVISOR_KEY];
}

function handleKey(accountId: string, channel: ExternalChannelKind): string {
  return `${accountId}:${channel}`;
}

function parseHandleKey(key: string): { accountId: string; channel: ExternalChannelKind } | null {
  const idx = key.lastIndexOf(":");
  if (idx <= 0) return null;
  const accountId = key.slice(0, idx);
  const channel = key.slice(idx + 1);
  if (channel !== "telegram" && channel !== "wechat") return null;
  return { accountId, channel };
}

/**
 * Coalesce concurrent `stop()` calls on the same live handle (e.g. a reload racing with
 * `stopAllChannels()` / update-hold watcher) into ONE shared promise so lifecycle hooks
 * like WeChat `notifyStop()` are never fired concurrently.
 */
function stopHandleOnce(entry: ManagedHandleEntry): Promise<void> {
  if (!entry.stopPromise) {
    entry.stopPromise = Promise.resolve()
      .then(() => entry.handle.stop())
      .finally(() => {
        entry.stopPromise = null;
      });
  }
  return entry.stopPromise;
}

async function stopAndRemoveHandleIfSafe(
  state: SupervisorState,
  key: string,
): Promise<void> {
  const entry = state.handles.get(key);
  if (!entry) return;
  try {
    await stopHandleOnce(entry);
    if (state.handles.get(key) === entry) {
      state.handles.delete(key);
    }
  } catch (stopErr) {
    // Only discard the handle on stop error if it confirms its polling loop has exited;
    // otherwise retain it to prevent starting a duplicate runner alongside a live one.
    if (entry.handle.isActive && !entry.handle.isActive() && state.handles.get(key) === entry) {
      state.handles.delete(key);
    }
    throw stopErr;
  }
}

/**
 * Reuse Mediary's `LocalTmdbImageCache` (local disk 2ms fast-path + direct-first cooldown +
 * automatic Cloudflare Worker proxy fallback) so Mainland China instances get instant posters
 * without blocking 8 seconds on unreachable `image.tmdb.org`!
 */
async function resolvePosterImageBuffer(posterPath: string): Promise<Buffer | null> {
  const clean = posterPath.trim();
  if (!/^\/[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(clean)) return null;
  const fileName = clean.slice(1);
  try {
    const cache = getLocalTmdbImageCache();
    const res = await cache.getOrFetch("w500", fileName);
    if (res.kind === "ok" && res.data.byteLength > 0 && res.data.byteLength <= 5 * 1024 * 1024) {
      return res.data;
    }
    return null;
  } catch {
    return null;
  }
}

async function startAccountChannelUnlocked(
  accountId: string,
  channel: ExternalChannelKind,
  expectedGeneration: number,
  nowMs = Date.now(),
): Promise<ChannelReconcileOutcome> {
  const state = getState();
  if (state.stopping || state.generation !== expectedGeneration) {
    return "interrupted_shutdown";
  }
  const key = handleKey(accountId, channel);
  const markPausedForHold = (): "paused_update_hold" => {
    state.pausedForUpdateHold = true;
    state.pausedTargets.add(key);
    return "paused_update_hold";
  };

  await stopAndRemoveHandleIfSafe(state, key);

  if (state.stopping || state.generation !== expectedGeneration) {
    return "interrupted_shutdown";
  }
  if (isUpdateHoldActive(nowMs)) {
    return markPausedForHold();
  }
  if (isDemoMode()) {
    return "stopped";
  }

  if (channel === "telegram" && state.testFactories?.createTelegram) {
    const custom = await state.testFactories.createTelegram(accountId);
    if (!custom) return "stopped";
    if (state.stopping || state.generation !== expectedGeneration) {
      await custom.stop().catch(() => undefined);
      return "interrupted_shutdown";
    }
    if (isUpdateHoldActive(nowMs)) {
      await custom.stop().catch(() => undefined);
      return markPausedForHold();
    }
    state.handles.set(key, { handle: custom, stopPromise: null });
    return "started";
  }
  if (channel === "wechat" && state.testFactories?.createWeixin) {
    const custom = await state.testFactories.createWeixin(accountId);
    if (!custom) return "stopped";
    if (state.stopping || state.generation !== expectedGeneration) {
      await custom.stop().catch(() => undefined);
      return "interrupted_shutdown";
    }
    if (isUpdateHoldActive(nowMs)) {
      await custom.stop().catch(() => undefined);
      return markPausedForHold();
    }
    state.handles.set(key, { handle: custom, stopPromise: null });
    return "started";
  }

  const repo = getWorkflowRepository();

  if (channel === "telegram") {
    const cfg = await getTelegramConfig(repo, accountId);
    if (state.stopping || state.generation !== expectedGeneration) return "interrupted_shutdown";
    if (isUpdateHoldActive(nowMs)) return markPausedForHold();
    if (!cfg.enabled || !cfg.token) {
      await setTelegramStatus(repo, accountId, {
        state: "stopped",
        botUsername: cfg.status.botUsername,
      }).catch(() => undefined);
      return "stopped";
    }

    // Revalidate persisted Telegram apiRoot before starting poller (strict HTTPS + DNS SSRF guard + pinned fetch)
    const safeRoot = await resolveSafeTelegramApiRoot(cfg.apiRoot);
    if (!safeRoot.ok) {
      await setTelegramStatus(repo, accountId, {
        state: "auth_error",
        botUsername: cfg.status.botUsername,
        lastError: "已保存的 Telegram 反代地址不符合 HTTPS 安全策略，请在设置中重新配置。",
      }).catch(() => undefined);
      return "stopped";
    }
    if (state.stopping || state.generation !== expectedGeneration) return "interrupted_shutdown";
    if (isUpdateHoldActive(nowMs)) return markPausedForHold();

    const turnAbortController = new AbortController();
    const bot = new TelegramMuseBot({
      token: cfg.token,
      accountId,
      apiRoot: safeRoot.apiRoot,
      ...(safeRoot.fetchImpl ? { fetchImpl: safeRoot.fetchImpl } : {}),
      getAllowFrom: async () => (await getTelegramConfig(repo, accountId)).allowFrom,
      getPendingPairings: async () => (await getTelegramConfig(repo, accountId)).pendingPairings,
      savePendingPairings: async (entries) => {
        await repo.setAccountSetting(accountId, CHANNEL_TG_PAIRING_PENDING_KEY, JSON.stringify(entries));
      },
      // Atomic CAS pairing upsert prevents racing with Web UI pairing approvals!
      upsertPendingPairing: (params) => upsertTelegramPairingPendingCas(repo, accountId, params),
      onUserTurn: (input) =>
        runMuseChannelTurn({ accountId, input, repo, signal: turnAbortController.signal }),
      onConfirmAction: (callback) => handleChannelConfirmCallback({ accountId, callback, repo }),
      onQueueCommand: () => formatChannelQueueSummary(accountId, repo),
      onCancelPending: (externalUserId) =>
        cancelChannelPendingForUser(accountId, "telegram", externalUserId, repo),
      onStatusChange: (snapshot) => setTelegramStatus(repo, accountId, snapshot),
      resolvePosterBuffer: resolvePosterImageBuffer,
    });

    if (state.stopping || state.generation !== expectedGeneration) {
      turnAbortController.abort(new Error("channel stopped"));
      await bot.stop().catch(() => undefined);
      return "interrupted_shutdown";
    }
    if (isUpdateHoldActive(nowMs)) {
      turnAbortController.abort(new Error("channel paused for update hold"));
      await bot.stop().catch(() => undefined);
      return markPausedForHold();
    }
    state.handles.set(key, {
      handle: {
        stop: async () => {
          turnAbortController.abort(new Error("channel stopped"));
          await bot.stop();
        },
        isActive: () => bot.isActive(),
      },
      stopPromise: null,
    });
    bot.start();
    return "started";
  }

  // channel === "wechat"
  const wxCfg = await getWeixinConfig(repo, accountId);
  if (state.stopping || state.generation !== expectedGeneration) return "interrupted_shutdown";
  if (isUpdateHoldActive(nowMs)) return markPausedForHold();
  if (!wxCfg.enabled || !wxCfg.credentials) {
    await setWeixinStatus(repo, accountId, { state: "stopped" }).catch(() => undefined);
    return "stopped";
  }

  const turnAbortController = new AbortController();
  const wxBot = new WeixinMuseBot({
    credentials: wxCfg.credentials,
    getSyncBuf: async () => (await getWeixinConfig(repo, accountId)).syncBuf,
    saveSyncBuf: async (buf) => {
      await repo.setAccountSetting(accountId, CHANNEL_WX_SYNC_BUF_KEY, buf);
    },
    getAllowFrom: async () => (await getWeixinConfig(repo, accountId)).allowFrom,
    getContextToken: async (wechatUserId) =>
      (await getWeixinConfig(repo, accountId)).contextTokens[wechatUserId]?.token,
    saveContextToken: (wechatUserId, token) => saveWeixinContextToken(repo, accountId, wechatUserId, token),
    onUserTurn: (input) =>
      runMuseChannelTurn({ accountId, input, repo, signal: turnAbortController.signal }),
    onStatusChange: (snapshot) => setWeixinStatus(repo, accountId, snapshot),
    resolvePosterBuffer: resolvePosterImageBuffer,
  });

  if (state.stopping || state.generation !== expectedGeneration) {
    turnAbortController.abort(new Error("channel stopped"));
    await wxBot.stop().catch(() => undefined);
    return "interrupted_shutdown";
  }
  if (isUpdateHoldActive(nowMs)) {
    turnAbortController.abort(new Error("channel paused for update hold"));
    await wxBot.stop().catch(() => undefined);
    return markPausedForHold();
  }
  state.handles.set(key, {
    handle: {
      stop: async () => {
        turnAbortController.abort(new Error("channel stopped"));
        await wxBot.stop();
      },
      isActive: () => wxBot.isActive(),
    },
    stopPromise: null,
  });
  wxBot.start();
  return "started";
}

/**
 * Serialized transition helper for bind / toggle / unbind operations on `(accountId, channel)`:
 * 1. Serializes with all other reloads/transitions for the same `(accountId, channel)` via `serialLocks`.
 * 2. Stops and drains any currently running poller BEFORE `mutate()` writes persisted settings,
 *    guaranteeing no in-flight batch (`saveSyncBuf` / `saveContextToken`) can race against reset/unbind.
 * 3. Reconciles the live runner with the final persisted settings inside `finally`, propagating
 *    shutdown/update-hold interruptions as explicit errors so callers never treat a skipped start as active.
 * 4. When both `mutate()` and reconciliation succeed, executes optional `afterReconcile` under the same lock.
 */
export async function withAccountChannelTransition<T>(
  accountId: string,
  channel: ExternalChannelKind,
  mutate: () => Promise<T>,
  options?: {
    afterReconcile?: (result: T, reconcileOutcome: "started" | "stopped") => Promise<void>;
  },
): Promise<T> {
  const state = getState();
  if (state.stopping || state.stopPromise) {
    await state.stopPromise?.catch(() => undefined);
  }
  const capturedGen = state.generation;
  const key = handleKey(accountId, channel);
  const prevLock = state.serialLocks.get(key) ?? Promise.resolve();
  let result!: T;
  let caughtErr: unknown;
  let hasErr = false;

  const nextLock = prevLock
    .catch(() => undefined)
    .then(async () => {
      // Re-verify shutdown/generation barrier INSIDE the serialized lock before mutating!
      if (state.stopping || state.generation !== capturedGen) {
        caughtErr = new Error("通道切换因服务关闭而中断，请稍后重试");
        hasErr = true;
        return;
      }
      try {
        await stopAndRemoveHandleIfSafe(state, key);
      } catch (stopErr) {
        caughtErr = stopErr;
        hasErr = true;
        return;
      }
      if (state.stopping || state.generation !== capturedGen) {
        caughtErr = new Error("通道切换因服务关闭而中断，请稍后重试");
        hasErr = true;
        return;
      }
      let reconcileOutcome: ChannelReconcileOutcome = "stopped";
      try {
        result = await mutate();
      } catch (err) {
        caughtErr = err;
        hasErr = true;
      } finally {
        try {
          reconcileOutcome = await startAccountChannelUnlocked(accountId, channel, capturedGen);
          if (!hasErr && reconcileOutcome === "interrupted_shutdown") {
            caughtErr = new Error("通道切换因服务关闭而中断，请稍后重试");
            hasErr = true;
          } else if (!hasErr && reconcileOutcome === "paused_update_hold") {
            caughtErr = new Error("系统正在更新暂停通道启动，请更新完成后重试");
            hasErr = true;
          }
        } catch (reconcileErr) {
          // Preserve original mutation error if one occurred; otherwise propagate reconciliation failure!
          if (!hasErr) {
            caughtErr = reconcileErr;
            hasErr = true;
          }
        }
      }
      if (!hasErr && options?.afterReconcile && (reconcileOutcome === "started" || reconcileOutcome === "stopped")) {
        try {
          await options.afterReconcile(result, reconcileOutcome);
        } catch (afterErr) {
          caughtErr = afterErr;
          hasErr = true;
        }
      }
    });

  state.serialLocks.set(key, nextLock);
  try {
    await nextLock;
  } finally {
    if (state.serialLocks.get(key) === nextLock) {
      state.serialLocks.delete(key);
    }
  }
  if (hasErr) throw caughtErr;
  return result;
}

/**
 * Serialized reload for a single `(accountId, channel)` pair:
 * strictly awaits any in-flight `stopAllChannels()` shutdown barrier and the old instance's
 * `stop()` BEFORE capturing generation or spawning the new poller.
 */
export async function reloadChannel(
  accountId: string,
  channel: ExternalChannelKind,
  nowMs = Date.now(),
): Promise<void> {
  const state = getState();
  // Reject reload attempts racing directly with an active shutdown drain!
  if (state.stopping || state.stopPromise) {
    await state.stopPromise?.catch(() => undefined);
    return;
  }
  const capturedGen = state.generation;
  const key = handleKey(accountId, channel);
  const prevLock = state.serialLocks.get(key) ?? Promise.resolve();
  const nextLock = prevLock
    .catch(() => undefined)
    .then(async () => {
      await startAccountChannelUnlocked(accountId, channel, capturedGen, nowMs);
    });
  state.serialLocks.set(key, nextLock);
  try {
    await nextLock;
  } finally {
    if (state.serialLocks.get(key) === nextLock) {
      state.serialLocks.delete(key);
    }
  }
}

async function stopAllChannelsInternal(preserveHoldState: boolean): Promise<void> {
  const state = getState();
  if (!preserveHoldState) {
    state.pausedForUpdateHold = false;
    state.pausedTargets.clear();
  }
  if (state.stopPromise) {
    await state.stopPromise;
    return;
  }
  state.stopping = true;
  state.generation += 1;

  const attempted = new Set<ManagedHandleEntry>();
  const drainCurrentHandles = async () => {
    const entries = [...state.handles.entries()].filter(([, entry]) => !attempted.has(entry));
    if (entries.length === 0) return false;
    for (const [, entry] of entries) attempted.add(entry);
    await Promise.allSettled(
      entries.map(async ([k, entry]) => {
        try {
          await stopHandleOnce(entry);
          if (state.handles.get(k) === entry) {
            state.handles.delete(k);
          }
        } catch {
          if (entry.handle.isActive && !entry.handle.isActive() && state.handles.get(k) === entry) {
            state.handles.delete(k);
          }
        }
      }),
    );
    return true;
  };

  const runStop = (async () => {
    try {
      await drainCurrentHandles();

      // Drain any queued reload chains that were already in flight, then sweep any newly added handles
      while (state.serialLocks.size > 0) {
        const pendingLocks = [...state.serialLocks.values()];
        await Promise.allSettled(pendingLocks);
        await drainCurrentHandles();
      }
      await drainCurrentHandles();
    } finally {
      state.stopping = false;
      state.stopPromise = null;
    }
  })();

  state.stopPromise = runStop;
  await runStop;
}

export async function stopAllChannels(): Promise<void> {
  await stopAllChannelsInternal(false);
}

/**
 * Check update hold once:
 * - While hold is active, remember paused targets and stop all active channel pollers.
 * - Once hold clears or expires, automatically wake all paused/enabled channels so they
 *   never remain permanently dead after an aborted/timed-out update!
 */
export async function pollUpdateHoldOnce(nowMs = Date.now()): Promise<boolean> {
  const state = getState();
  if (state.holdPollPromise) {
    return state.holdPollPromise;
  }

  const run = (async (): Promise<boolean> => {
    if (isUpdateHoldActive(nowMs)) {
      for (const key of state.handles.keys()) {
        state.pausedTargets.add(key);
      }
      state.pausedForUpdateHold = true;
      if (state.handles.size > 0) {
        await stopAllChannelsInternal(true);
        return true;
      }
      return false;
    }

    if (!state.pausedForUpdateHold) {
      return false;
    }

    state.pausedForUpdateHold = false;
    const wakeKeys = new Set<string>(state.pausedTargets);
    state.pausedTargets.clear();

    if (!state.testFactories && !isDemoMode()) {
      try {
        const repo = getWorkflowRepository();
        const accounts = await repo.listAccounts();
        const ids = accounts.length > 0 ? accounts.map((a) => a.id) : ["acct_default"];
        for (const id of ids) {
          wakeKeys.add(handleKey(id, "telegram"));
          wakeKeys.add(handleKey(id, "wechat"));
        }
      } catch (err) {
        console.warn(
          "[channel-supervisor] Update-hold resume account lookup warning:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    for (const key of wakeKeys) {
      const parsed = parseHandleKey(key);
      if (!parsed) continue;
      try {
        await reloadChannel(parsed.accountId, parsed.channel, nowMs);
      } catch (err) {
        console.warn(
          `[channel-supervisor] Failed to resume ${key} after update hold:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return false;
  })().finally(() => {
    if (state.holdPollPromise === run) {
      state.holdPollPromise = null;
    }
  });

  state.holdPollPromise = run;
  return run;
}

/** Test-only helpers for deterministic concurrency & lifecycle tests. */
export function setChannelSupervisorFactoriesForTests(factories: ChannelRunnerFactories | null): void {
  getState().testFactories = factories;
}

export function getActiveChannelCountForTests(): number {
  return getState().handles.size;
}

/**
 * Boot all enabled external channels across all accounts (called once from `instrumentation.ts`).
 */
export function startChannelSupervisor(): void {
  if (process.env.MEDIA_TRACK_INPROCESS_WORKER === "0" || isDemoMode()) {
    return;
  }
  const state = getState();
  if (state.started) return;
  state.started = true;

  if (!state.signalsRegistered) {
    state.signalsRegistered = true;
    const shutdown = () => {
      void stopAllChannels();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }

  // Watch for one-click updater hold so all pollers stop cleanly before container swap
  if (!state.holdWatcher) {
    state.holdWatcher = setInterval(() => {
      void pollUpdateHoldOnce();
    }, 5_000);
    state.holdWatcher.unref?.();
  }

  void (async () => {
    try {
      const repo = getWorkflowRepository();
      const accounts = await repo.listAccounts();
      const ids = accounts.length > 0 ? accounts.map((a) => a.id) : ["acct_default"];
      for (const accountId of ids) {
        await reloadChannel(accountId, "telegram");
        await reloadChannel(accountId, "wechat");
      }
    } catch (err) {
      console.warn(
        "[channel-supervisor] Startup bootstrap warning:",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
}
