/**
 * Per-account non-blocking background runner for Virtual Emby historical library backfill.
 *
 * Listing 100+ legacy `storageDirectoryId` folders across gently-paced cloud drives
 * takes ~30–90 seconds, which can approach reverse-proxy / Cloudflare Tunnel timeouts
 * if awaited inside a synchronous HTTP POST. This runner coordinates single-active-job
 * ownership via a fenced database compare-and-set lease (`leaseId`) in `account_settings`:
 * every acquisition, heartbeat/progress update, terminal write, and stale-lease recovery
 * executes through `compareAndSetAccountSetting` against the worker's last-owned JSON,
 * and a worker whose lease is lost aborts its scan immediately instead of overwriting a
 * newer job.
 */

import { randomUUID } from "node:crypto";
import {
  backfillVirtualEmbyCopies,
  createAgentModel,
  llmConfigError,
  type PlaybackIndexDirectoryMapper,
  type VirtualEmbyBackfillFailure,
  type VirtualEmbyBackfillProgress,
  type VirtualEmbyBackfillScope,
  type WorkflowRepository,
} from "@media-track/workflow";
import {
  createScanExecutorForStorage,
  getAccountScopedSettings,
  getWorkflowRepository,
  resolveAgentModelConfig,
} from "./workflow-runtime";
import { getVirtualEmbyCatalogCache } from "./virtual-emby-proxy";

const BACKFILL_STATUS_SETTING_KEY = "virtual_emby_backfill_status";
const STALE_RUNNING_MS = 2 * 60 * 1000;
const MAX_FUTURE_CLOCK_SKEW_MS = 60 * 1000;
const PROGRESS_PERSIST_INTERVAL_MS = 1_500;
const HEARTBEAT_INTERVAL_MS = 15_000;
const VALID_STATUSES = new Set<VirtualEmbyBackfillJobSnapshot["status"]>([
  "idle",
  "running",
  "completed",
  "failed",
]);

export interface VirtualEmbyBackfillJobSnapshot extends VirtualEmbyBackfillProgress {
  status: "idle" | "running" | "completed" | "failed";
  leaseId: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  fatalError: string | null;
}

const IDLE_SNAPSHOT: VirtualEmbyBackfillJobSnapshot = {
  status: "idle",
  leaseId: null,
  totalSeasons: 0,
  scannedSeasons: 0,
  indexedSeasons: 0,
  indexedEpisodes: 0,
  skippedEmptySeasons: 0,
  failedSeasons: 0,
  errors: [],
  failures: [],
  startedAt: null,
  updatedAt: null,
  finishedAt: null,
  durationMs: null,
  fatalError: null,
};

const globalForBackfill = globalThis as typeof globalThis & {
  __mediaryVirtualEmbyBackfillJobs?: Map<string, VirtualEmbyBackfillJobSnapshot>;
  __mediaryVirtualEmbyActiveAborts?: Set<AbortController>;
  __mediaryVirtualEmbyShutdownHookInstalled?: boolean;
};

function getJobsMap(): Map<string, VirtualEmbyBackfillJobSnapshot> {
  if (!globalForBackfill.__mediaryVirtualEmbyBackfillJobs) {
    globalForBackfill.__mediaryVirtualEmbyBackfillJobs = new Map();
  }
  return globalForBackfill.__mediaryVirtualEmbyBackfillJobs;
}

function getActiveAborts(): Set<AbortController> {
  if (!globalForBackfill.__mediaryVirtualEmbyActiveAborts) {
    globalForBackfill.__mediaryVirtualEmbyActiveAborts = new Set();
  }
  if (!globalForBackfill.__mediaryVirtualEmbyShutdownHookInstalled && typeof process !== "undefined") {
    globalForBackfill.__mediaryVirtualEmbyShutdownHookInstalled = true;
    const abortAll = () => {
      for (const ac of globalForBackfill.__mediaryVirtualEmbyActiveAborts ?? []) {
        ac.abort(new Error("Server shutting down"));
      }
    };
    process.once("SIGTERM", abortAll);
    process.once("SIGINT", abortAll);
  }
  return globalForBackfill.__mediaryVirtualEmbyActiveAborts;
}

function cloneSnapshot(s: VirtualEmbyBackfillJobSnapshot): VirtualEmbyBackfillJobSnapshot {
  return { ...s, errors: [...s.errors], failures: [...(s.failures ?? [])] };
}

function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isNullableIsoTimestamp(v: unknown): v is string | null {
  if (v === null) return true;
  return typeof v === "string" && Number.isFinite(Date.parse(v));
}

function parsePersistedSnapshot(raw: string | null): VirtualEmbyBackfillJobSnapshot | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const status = obj["status"];
  if (typeof status !== "string" || !VALID_STATUSES.has(status as VirtualEmbyBackfillJobSnapshot["status"])) {
    return null;
  }
  const leaseId = obj["leaseId"];
  if (leaseId !== null && (typeof leaseId !== "string" || leaseId.length === 0)) {
    return null;
  }
  if (
    !isNonNegSafeInt(obj["totalSeasons"]) ||
    !isNonNegSafeInt(obj["scannedSeasons"]) ||
    !isNonNegSafeInt(obj["indexedSeasons"]) ||
    !isNonNegSafeInt(obj["indexedEpisodes"]) ||
    !isNonNegSafeInt(obj["skippedEmptySeasons"]) ||
    !isNonNegSafeInt(obj["failedSeasons"])
  ) {
    return null;
  }
  if (
    !isNullableIsoTimestamp(obj["startedAt"]) ||
    !isNullableIsoTimestamp(obj["updatedAt"]) ||
    !isNullableIsoTimestamp(obj["finishedAt"])
  ) {
    return null;
  }
  const durationMs = obj["durationMs"];
  if (durationMs !== null && (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0)) {
    return null;
  }
  const fatalError = obj["fatalError"];
  if (fatalError !== null && typeof fatalError !== "string") {
    return null;
  }
  const rawErrors = obj["errors"];
  if (!Array.isArray(rawErrors) || !rawErrors.every((e) => typeof e === "string")) return null;
  const rawFailures = obj["failures"];
  const failureCodes = new Set(["auth_expired", "directory_missing", "naming_needs_model", "mapper_limit", "mapper_failed", "list_failed", "cancelled"]);
  const failures = Array.isArray(rawFailures) && rawFailures.every((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const item = entry as Record<string, unknown>;
    return typeof item.title === "string" && (item.seasonNumber === null || isNonNegSafeInt(item.seasonNumber)) && typeof item.driveLabel === "string" && typeof item.reasonCode === "string" && failureCodes.has(item.reasonCode) && typeof item.reason === "string";
  }) ? rawFailures.slice(0, 50) as VirtualEmbyBackfillFailure[] : [];
  return {
    status: status as VirtualEmbyBackfillJobSnapshot["status"],
    leaseId,
    totalSeasons: obj["totalSeasons"],
    scannedSeasons: obj["scannedSeasons"],
    indexedSeasons: obj["indexedSeasons"],
    indexedEpisodes: obj["indexedEpisodes"],
    skippedEmptySeasons: obj["skippedEmptySeasons"],
    failedSeasons: obj["failedSeasons"],
    errors: [...rawErrors],
    failures,
    startedAt: obj["startedAt"],
    updatedAt: obj["updatedAt"],
    finishedAt: obj["finishedAt"],
    durationMs,
    fatalError,
  };
}

function isFreshRunning(snapshot: VirtualEmbyBackfillJobSnapshot, nowMs: number): boolean {
  if (snapshot.status !== "running") return false;
  const ts = Date.parse(snapshot.updatedAt ?? snapshot.startedAt ?? "");
  if (!Number.isFinite(ts)) return false;
  if (ts > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) return false;
  return nowMs - ts < STALE_RUNNING_MS;
}

export async function getVirtualEmbyBackfillStatus(
  accountId: string,
): Promise<VirtualEmbyBackfillJobSnapshot> {
  const nowMs = Date.now();
  const local = getJobsMap().get(accountId);
  if (local && isFreshRunning(local, nowMs)) {
    return cloneSnapshot(local);
  }
  let persistedRaw: string | null = null;
  let persisted: VirtualEmbyBackfillJobSnapshot | null = null;
  let repository: WorkflowRepository | null = null;
  try {
    repository = getWorkflowRepository();
    persistedRaw = await repository.getAccountSetting(accountId, BACKFILL_STATUS_SETTING_KEY);
    persisted = parsePersistedSnapshot(persistedRaw);
  } catch {
    persisted = null;
  }
  const effective = persisted ?? local;
  if (!effective) {
    return cloneSnapshot(IDLE_SNAPSHOT);
  }
  if (effective.status === "running" && !isFreshRunning(effective, nowMs)) {
    const recovered: VirtualEmbyBackfillJobSnapshot = {
      ...effective,
      status: "failed",
      updatedAt: new Date(nowMs).toISOString(),
      finishedAt: new Date(nowMs).toISOString(),
      fatalError: "上次历史片源索引因服务重启中断，可点击重新同步",
    };
    if (repository && persistedRaw !== null) {
      const wonRecovery = await repository
        .compareAndSetAccountSetting(
          accountId,
          BACKFILL_STATUS_SETTING_KEY,
          persistedRaw,
          JSON.stringify(recovered),
        )
        .catch(() => false);
      if (!wonRecovery) {
        const latestRaw = await repository
          .getAccountSetting(accountId, BACKFILL_STATUS_SETTING_KEY)
          .catch(() => null);
        const latest = parsePersistedSnapshot(latestRaw);
        if (latest) {
          getJobsMap().set(accountId, latest);
          return cloneSnapshot(latest);
        }
      }
    }
    getJobsMap().set(accountId, recovered);
    return cloneSnapshot(recovered);
  }
  return cloneSnapshot(effective);
}

export async function startVirtualEmbyBackfill(
  accountId: string,
  options?: {
    scope?: VirtualEmbyBackfillScope;
    /** Optional lifecycle hook (e.g. Next.js `after()`) to register the background task
     *  with the server runtime so request teardown does not recycle the worker mid-scan. */
    schedule?: (task: Promise<void>) => void;
  },
): Promise<VirtualEmbyBackfillJobSnapshot> {
  const jobs = getJobsMap();
  const nowMs = Date.now();
  const local = jobs.get(accountId);
  if (local && isFreshRunning(local, nowMs)) {
    return cloneSnapshot(local);
  }

  let repository: WorkflowRepository;
  try {
    repository = getWorkflowRepository();
  } catch (error) {
    const failedAt = new Date().toISOString();
    const failed: VirtualEmbyBackfillJobSnapshot = {
      ...IDLE_SNAPSHOT,
      status: "failed",
      startedAt: failedAt,
      updatedAt: failedAt,
      finishedAt: failedAt,
      fatalError: error instanceof Error ? error.message : String(error),
    };
    jobs.set(accountId, failed);
    return cloneSnapshot(failed);
  }

  const prevRaw = await repository.getAccountSetting(accountId, BACKFILL_STATUS_SETTING_KEY);
  const persisted = parsePersistedSnapshot(prevRaw);
  if (persisted && isFreshRunning(persisted, nowMs)) {
    jobs.set(accountId, persisted);
    return cloneSnapshot(persisted);
  }

  const leaseId = randomUUID();
  const startedAt = new Date(nowMs).toISOString();
  const initial: VirtualEmbyBackfillJobSnapshot = {
    ...IDLE_SNAPSHOT,
    status: "running",
    leaseId,
    startedAt,
    updatedAt: startedAt,
    errors: [],
  };
  let lastOwnedJson = JSON.stringify(initial);

  // Atomically claim the per-account job lease across processes before launching the scan.
  const won = await repository.compareAndSetAccountSetting(
    accountId,
    BACKFILL_STATUS_SETTING_KEY,
    prevRaw,
    lastOwnedJson,
  );
  if (!won) {
    const winnerRaw = await repository.getAccountSetting(accountId, BACKFILL_STATUS_SETTING_KEY);
    const winner = parsePersistedSnapshot(winnerRaw);
    if (winner) {
      jobs.set(accountId, winner);
      return cloneSnapshot(winner);
    }
    return cloneSnapshot(IDLE_SNAPSHOT);
  }

  jobs.set(accountId, initial);

  const activeAborts = getActiveAborts();
  const scanAbort = new AbortController();
  activeAborts.add(scanAbort);
  let leaseLost = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  const stopHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };
  // Serialize fenced CAS writes so progress heartbeats and terminal writes never race each other.
  let writeChain: Promise<void> = Promise.resolve();
  const fencePersist = (
    nextSnapshot: VirtualEmbyBackfillJobSnapshot,
    opts?: { terminal?: boolean },
  ): Promise<void> => {
    writeChain = writeChain.then(async () => {
      if (leaseLost) return;
      const nextJson = JSON.stringify(nextSnapshot);
      if (nextJson === lastOwnedJson) return;
      const maxAttempts = opts?.terminal ? 3 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          const ok = await repository.compareAndSetAccountSetting(
            accountId,
            BACKFILL_STATUS_SETTING_KEY,
            lastOwnedJson,
            nextJson,
          );
          if (ok) {
            lastOwnedJson = nextJson;
            if (jobs.get(accountId)?.leaseId === leaseId) {
              jobs.set(accountId, nextSnapshot);
            }
            return;
          }
          // Another worker took over the lease after a stall — abort immediately so we
          // never clobber the newer job's state.
          leaseLost = true;
          stopHeartbeat();
          scanAbort.abort(new Error("Backfill lease superseded by another worker"));
          return;
        } catch {
          if (attempt + 1 < maxAttempts) {
            await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
            continue;
          }
          // Exhausted terminal retries: still reflect terminal state in-memory so this process
          // does not stay stuck reporting `running`; persisted lease recovers via stale TTL.
          if (opts?.terminal && jobs.get(accountId)?.leaseId === leaseId) {
            jobs.set(accountId, {
              ...nextSnapshot,
              status: "failed",
              fatalError: nextSnapshot.fatalError ?? "同步状态持久化失败，请稍后刷新确认",
            });
          }
        }
      }
    });
    return writeChain;
  };

  // Independent periodic heartbeat extends the lease even during a long single-folder listing.
  heartbeatTimer = setInterval(() => {
    if (leaseLost) {
      stopHeartbeat();
      return;
    }
    const current = jobs.get(accountId);
    if (current?.leaseId === leaseId && current.status === "running") {
      void fencePersist({ ...current, updatedAt: new Date().toISOString() });
    } else {
      stopHeartbeat();
    }
  }, HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeatTimer.unref === "function") {
    heartbeatTimer.unref();
  }

  let lastPersistedMs = nowMs;
  let mapper: PlaybackIndexDirectoryMapper | null = null;
  try {
    const config = await resolveAgentModelConfig(getAccountScopedSettings(accountId));
    if (llmConfigError(config) === null && process.env.MEDIA_TRACK_AGENT_ADAPTER === "vercel-ai") {
      const { createLlmPlaybackIndexMapper } = await import("@media-track/workflow");
      mapper = createLlmPlaybackIndexMapper(createAgentModel(config));
    }
  } catch { mapper = null; }
  const runTask: Promise<void> = backfillVirtualEmbyCopies({
    ...(options?.scope ? { scope: options.scope } : {}),
    mapper,
    repository,
    accountId,
    createExecutor: createScanExecutorForStorage,
    signal: scanAbort.signal,
    onProgress: (p) => {
      if (leaseLost) return;
      const current = jobs.get(accountId);
      if (!current || current.leaseId !== leaseId || current.status !== "running") return;
      const tickMs = Date.now();
      const updated: VirtualEmbyBackfillJobSnapshot = {
        ...current,
        ...p,
        updatedAt: new Date(tickMs).toISOString(),
        errors: [...p.errors],
        failures: [...(p.failures ?? [])],
      };
      jobs.set(accountId, updated);
      if (tickMs - lastPersistedMs >= PROGRESS_PERSIST_INTERVAL_MS) {
        lastPersistedMs = tickMs;
        void fencePersist(updated);
      }
    },
  })
    .then(async (result) => {
      stopHeartbeat();
      if (result.indexedEpisodes > 0) {
        getVirtualEmbyCatalogCache().invalidate(accountId);
      }
      if (leaseLost) return;
      const finishedAt = new Date().toISOString();
      const finalSnapshot: VirtualEmbyBackfillJobSnapshot = {
        status: result.cancelled ? "failed" : "completed",
        leaseId,
        totalSeasons: result.totalSeasons,
        scannedSeasons: result.scannedSeasons,
        indexedSeasons: result.indexedSeasons,
        indexedEpisodes: result.indexedEpisodes,
        skippedEmptySeasons: result.skippedEmptySeasons,
        failedSeasons: result.failedSeasons,
        errors: [...result.errors],
        failures: [...(result.failures ?? [])],
        startedAt,
        updatedAt: finishedAt,
        finishedAt,
        durationMs: result.durationMs,
        fatalError: result.cancelled ? "历史片源索引已被取消" : null,
      };
      await fencePersist(finalSnapshot, { terminal: true });
    })
    .catch(async (error) => {
      stopHeartbeat();
      if (leaseLost) return;
      const finishedAt = new Date().toISOString();
      const current = jobs.get(accountId)?.leaseId === leaseId ? jobs.get(accountId)! : initial;
      const failedSnapshot: VirtualEmbyBackfillJobSnapshot = {
        ...current,
        status: "failed",
        leaseId,
        updatedAt: finishedAt,
        finishedAt,
        fatalError: error instanceof Error ? error.message : String(error),
      };
      await fencePersist(failedSnapshot, { terminal: true });
    })
    .finally(() => {
      stopHeartbeat();
      activeAborts.delete(scanAbort);
    });

  if (options?.schedule) {
    try {
      options.schedule(runTask);
    } catch (error) {
      scanAbort.abort(error);
      await runTask;
      throw error;
    }
  } else {
    void runTask;
  }

  return cloneSnapshot(initial);
}
