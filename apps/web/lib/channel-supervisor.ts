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
import { validateLlmEndpointUrl } from "./llm-endpoint-guard";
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

export interface ChannelRunnerFactories {
  createTelegram?: (accountId: string) => Promise<ManagedChannelHandle | null>;
  createWeixin?: (accountId: string) => Promise<ManagedChannelHandle | null>;
}

interface SupervisorState {
  started: boolean;
  generation: number;
  stopping: boolean;
  stopPromise: Promise<void> | null;
  handles: Map<string, ManagedChannelHandle>;
  serialLocks: Map<string, Promise<void>>;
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
    holdWatcher: null,
    signalsRegistered: false,
    testFactories: null,
  };
  return store[SUPERVISOR_KEY];
}

function handleKey(accountId: string, channel: ExternalChannelKind): string {
  return `${accountId}:${channel}`;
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
): Promise<void> {
  const state = getState();
  if (state.stopping || state.generation !== expectedGeneration) return;
  const key = handleKey(accountId, channel);
  const prev = state.handles.get(key);
  if (prev) {
    try {
      await prev.stop();
      state.handles.delete(key);
    } catch (stopErr) {
      if (prev.isActive && !prev.isActive()) {
        state.handles.delete(key);
      } else {
        throw stopErr;
      }
    }
  }

  if (state.stopping || state.generation !== expectedGeneration || isDemoMode() || isUpdateHoldActive(Date.now())) {
    return;
  }

  if (channel === "telegram" && state.testFactories?.createTelegram) {
    const custom = await state.testFactories.createTelegram(accountId);
    if (custom) {
      if (state.stopping || state.generation !== expectedGeneration || isUpdateHoldActive(Date.now())) {
        await custom.stop().catch(() => undefined);
        return;
      }
      state.handles.set(key, custom);
    }
    return;
  }
  if (channel === "wechat" && state.testFactories?.createWeixin) {
    const custom = await state.testFactories.createWeixin(accountId);
    if (custom) {
      if (state.stopping || state.generation !== expectedGeneration || isUpdateHoldActive(Date.now())) {
        await custom.stop().catch(() => undefined);
        return;
      }
      state.handles.set(key, custom);
    }
    return;
  }

  const repo = getWorkflowRepository();

  if (channel === "telegram") {
    const cfg = await getTelegramConfig(repo, accountId);
    if (state.generation !== expectedGeneration || isUpdateHoldActive(Date.now())) return;
    if (!cfg.enabled || !cfg.token) {
      await setTelegramStatus(repo, accountId, {
        state: "stopped",
        botUsername: cfg.status.botUsername,
      }).catch(() => undefined);
      return;
    }

    // Revalidate persisted Telegram apiRoot before starting poller (strict HTTPS + SSRF guard)
    let safeApiRoot: string | undefined;
    if (cfg.apiRoot) {
      const checked = validateLlmEndpointUrl(cfg.apiRoot);
      if (!checked.ok || checked.parsed.protocol !== "https:") {
        await setTelegramStatus(repo, accountId, {
          state: "auth_error",
          botUsername: cfg.status.botUsername,
          lastError: "已保存的 Telegram 反代地址不符合 HTTPS 安全策略，请在设置中重新配置。",
        }).catch(() => undefined);
        return;
      }
      safeApiRoot = cfg.apiRoot;
    }

    const bot = new TelegramMuseBot({
      token: cfg.token,
      apiRoot: safeApiRoot,
      getAllowFrom: async () => (await getTelegramConfig(repo, accountId)).allowFrom,
      getPendingPairings: async () => (await getTelegramConfig(repo, accountId)).pendingPairings,
      savePendingPairings: async (entries) => {
        await repo.setAccountSetting(accountId, CHANNEL_TG_PAIRING_PENDING_KEY, JSON.stringify(entries));
      },
      // Atomic CAS pairing upsert prevents racing with Web UI pairing approvals!
      upsertPendingPairing: (params) => upsertTelegramPairingPendingCas(repo, accountId, params),
      onUserTurn: (input) => runMuseChannelTurn({ accountId, input, repo }),
      onConfirmAction: (callback) => handleChannelConfirmCallback({ accountId, callback, repo }),
      onQueueCommand: () => formatChannelQueueSummary(accountId, repo),
      onCancelPending: (externalUserId) =>
        cancelChannelPendingForUser(accountId, "telegram", externalUserId, repo),
      onStatusChange: (snapshot) => setTelegramStatus(repo, accountId, snapshot),
      resolvePosterBuffer: resolvePosterImageBuffer,
    });

    if (state.stopping || state.generation !== expectedGeneration || isUpdateHoldActive(Date.now())) {
      await bot.stop().catch(() => undefined);
      return;
    }
    state.handles.set(key, { stop: () => bot.stop(), isActive: () => bot.isActive() });
    bot.start();
    return;
  }

  // channel === "wechat"
  const wxCfg = await getWeixinConfig(repo, accountId);
  if (state.stopping || state.generation !== expectedGeneration || isUpdateHoldActive(Date.now())) return;
  if (!wxCfg.enabled || !wxCfg.credentials) {
    await setWeixinStatus(repo, accountId, { state: "stopped" }).catch(() => undefined);
    return;
  }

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
    onUserTurn: (input) => runMuseChannelTurn({ accountId, input, repo }),
    onStatusChange: (snapshot) => setWeixinStatus(repo, accountId, snapshot),
    resolvePosterBuffer: resolvePosterImageBuffer,
  });

  if (state.stopping || state.generation !== expectedGeneration || isUpdateHoldActive(Date.now())) {
    await wxBot.stop().catch(() => undefined);
    return;
  }
  state.handles.set(key, { stop: () => wxBot.stop(), isActive: () => wxBot.isActive() });
  wxBot.start();
}

/**
 * Serialized transition helper for bind / toggle / unbind operations on `(accountId, channel)`:
 * 1. Serializes with all other reloads/transitions for the same `(accountId, channel)` via `serialLocks`.
 * 2. Stops and drains any currently running poller BEFORE `mutate()` writes persisted settings,
 *    guaranteeing no in-flight batch (`saveSyncBuf` / `saveContextToken`) can race against reset/unbind.
 * 3. Reconciles the live runner with the final persisted settings inside `finally`.
 * 4. When both `mutate()` and reconciliation succeed, executes optional `afterReconcile` under the same lock.
 */
export async function withAccountChannelTransition<T>(
  accountId: string,
  channel: ExternalChannelKind,
  mutate: () => Promise<T>,
  options?: {
    afterReconcile?: (result: T) => Promise<void>;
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
      const prev = state.handles.get(key);
      if (prev) {
        // Never spawn a new runner alongside an active one; only drop the handle on stop error
        // if the runner confirms its loop has already exited so a subsequent retry can recover.
        try {
          await prev.stop();
          state.handles.delete(key);
        } catch (stopErr) {
          if (prev.isActive && !prev.isActive()) {
            state.handles.delete(key);
          }
          caughtErr = stopErr;
          hasErr = true;
          return;
        }
      }
      if (state.stopping || state.generation !== capturedGen) {
        caughtErr = new Error("通道切换因服务关闭而中断，请稍后重试");
        hasErr = true;
        return;
      }
      try {
        result = await mutate();
      } catch (err) {
        caughtErr = err;
        hasErr = true;
      } finally {
        try {
          await startAccountChannelUnlocked(accountId, channel, capturedGen);
        } catch (reconcileErr) {
          // Preserve original mutation error if one occurred; otherwise propagate reconciliation failure!
          if (!hasErr) {
            caughtErr = reconcileErr;
            hasErr = true;
          }
        }
      }
      if (!hasErr && options?.afterReconcile) {
        try {
          await options.afterReconcile(result);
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
export async function reloadChannel(accountId: string, channel: ExternalChannelKind): Promise<void> {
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
    .then(() => startAccountChannelUnlocked(accountId, channel, capturedGen));
  state.serialLocks.set(key, nextLock);
  try {
    await nextLock;
  } finally {
    if (state.serialLocks.get(key) === nextLock) {
      state.serialLocks.delete(key);
    }
  }
}

export async function stopAllChannels(): Promise<void> {
  const state = getState();
  if (state.stopPromise) {
    await state.stopPromise;
    return;
  }
  state.stopping = true;
  state.generation += 1;

  const runStop = (async () => {
    try {
      const entries = [...state.handles.entries()];
      state.handles.clear();
      await Promise.allSettled(entries.map(([, h]) => h.stop()));

      // Drain any queued reload chains that were already in flight, then sweep any handle created during race
      while (state.serialLocks.size > 0 || state.handles.size > 0) {
        const pendingLocks = [...state.serialLocks.values()];
        if (pendingLocks.length > 0) {
          await Promise.allSettled(pendingLocks);
        }
        if (state.handles.size > 0) {
          const stragglers = [...state.handles.entries()];
          state.handles.clear();
          await Promise.allSettled(stragglers.map(([, h]) => h.stop()));
        }
      }
    } finally {
      state.stopping = false;
      state.stopPromise = null;
    }
  })();

  state.stopPromise = runStop;
  await runStop;
}

/** Check update hold once and stop all active channel pollers if a swap is pending. */
export async function pollUpdateHoldOnce(nowMs = Date.now()): Promise<boolean> {
  const state = getState();
  if (isUpdateHoldActive(nowMs) && state.handles.size > 0) {
    await stopAllChannels();
    return true;
  }
  return false;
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
