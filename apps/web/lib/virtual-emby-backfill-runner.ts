/** One account-wide job for manual, focused and scheduled library checks.
 * The existing lease key also fences an older job during a rolling upgrade. */
import { randomUUID } from "node:crypto";
import {
  calibrationInventory,
  commitCalibration,
  createLlmPlaybackIndexMapper,
  createTmdbMetadataProvider,
  planLibraryCalibration,
  type CalibrationSummary,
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
  getTmdbAccesses,
  getWorkflowRepository,
  resolveAgentModelConfig,
} from "./workflow-runtime";
import { isDemoMode } from "./demo-mode";
import { canManageCinema } from "./sync/access";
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

export type CalibrationMode = "daily" | "title" | "full";
const modes = new Set(["daily", "title", "full"]);
const dailyLimit = 24;

function parseSummary(value: unknown): CalibrationSummary | undefined {
  if (!value || typeof value !== "object") return;
  const data = value as CalibrationSummary;
  const { checked, folders, correctedFolders, indexed, removedFiles, reassigned, unresolved, uncertain, notes } =
    data;
  if (
    ![checked, folders, correctedFolders, indexed, removedFiles, reassigned, unresolved, uncertain].every(
      isNonNegSafeInt,
    ) ||
    !Array.isArray(notes) ||
    !notes.every((v) => typeof v === "string")
  )
    return;
  return {
    checked,
    folders,
    correctedFolders,
    indexed,
    removedFiles,
    reassigned,
    unresolved,
    uncertain,
    notes: notes.slice(0, 50),
  };
}

export interface VirtualEmbyBackfillJobSnapshot extends VirtualEmbyBackfillProgress {
  mode?: CalibrationMode;
  dailyDate?: string;
  summary?: CalibrationSummary;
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
  __mediaryVirtualEmbyActiveAborts?: Map<string, { controller: AbortController; scanning: boolean }>;
  __mediaryVirtualEmbyShutdownHookInstalled?: boolean;
};

function getJobsMap(): Map<string, VirtualEmbyBackfillJobSnapshot> {
  if (!globalForBackfill.__mediaryVirtualEmbyBackfillJobs) {
    globalForBackfill.__mediaryVirtualEmbyBackfillJobs = new Map();
  }
  return globalForBackfill.__mediaryVirtualEmbyBackfillJobs;
}

function getActiveAborts(): Map<string, { controller: AbortController; scanning: boolean }> {
  if (!globalForBackfill.__mediaryVirtualEmbyActiveAborts) {
    globalForBackfill.__mediaryVirtualEmbyActiveAborts = new Map();
  }
  if (!globalForBackfill.__mediaryVirtualEmbyShutdownHookInstalled && typeof process !== "undefined") {
    globalForBackfill.__mediaryVirtualEmbyShutdownHookInstalled = true;
    const abortAll = () => {
      for (const { controller: ac } of globalForBackfill.__mediaryVirtualEmbyActiveAborts?.values() ?? []) {
        ac.abort(new Error("Server shutting down"));
      }
    };
    process.once("SIGTERM", abortAll);
    process.once("SIGINT", abortAll);
  }
  return globalForBackfill.__mediaryVirtualEmbyActiveAborts;
}

function cloneSnapshot(s: VirtualEmbyBackfillJobSnapshot): VirtualEmbyBackfillJobSnapshot {
  return {
    ...s,
    errors: [...s.errors],
    failures: [...(s.failures ?? [])],
    ...(s.summary && { summary: { ...s.summary, notes: [...s.summary.notes] } }),
  };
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
  const failureCodes = new Set([
    "auth_expired",
    "directory_missing",
    "naming_needs_model",
    "mapper_limit",
    "mapper_failed",
    "list_failed",
    "cancelled",
  ]);
  const failures =
    Array.isArray(rawFailures) &&
    rawFailures.every((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const item = entry as Record<string, unknown>;
      return (
        typeof item.title === "string" &&
        (item.seasonNumber === null || isNonNegSafeInt(item.seasonNumber)) &&
        typeof item.driveLabel === "string" &&
        typeof item.reasonCode === "string" &&
        failureCodes.has(item.reasonCode) &&
        typeof item.reason === "string"
      );
    })
      ? (rawFailures.slice(0, 50) as VirtualEmbyBackfillFailure[])
      : [];
  const mode = obj["mode"];
  const summary = parseSummary(obj["summary"]);
  return {
    ...(typeof mode === "string" && modes.has(mode) && { mode: mode as CalibrationMode }),
    ...(typeof obj["dailyDate"] === "string" && { dailyDate: obj["dailyDate"] }),
    ...(summary && { summary }),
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

export async function getVirtualEmbyBackfillStatus(accountId: string): Promise<VirtualEmbyBackfillJobSnapshot> {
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
      fatalError: "上次片库校准已中断，可重新校准。",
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

/** Never stop a replacement job, another account or a transaction already committing. */
export async function cancelVirtualEmbyBackfill(accountId: string, leaseId: string) {
  if (!leaseId || isDemoMode() || !await canManageCinema(accountId, getWorkflowRepository())) return false;
  const owned = getJobsMap().get(accountId);
  const scan = getActiveAborts().get(leaseId);
  if (owned?.leaseId !== leaseId || owned.status !== "running" || !scan?.scanning || scan.controller.signal.aborted) return false;
  scan.controller.abort();
  return true;
}

export async function startVirtualEmbyBackfill(
  accountId: string,
  options?: {
    scope?: VirtualEmbyBackfillScope;
    dailyDate?: string;
    /** Optional lifecycle hook (e.g. Next.js `after()`) to register the background task
     *  with the server runtime so request teardown does not recycle the worker mid-scan. */
    schedule?: (task: Promise<void>) => void;
  },
): Promise<VirtualEmbyBackfillJobSnapshot> {
  const repository = getWorkflowRepository();
  if (isDemoMode() || !(await canManageCinema(accountId, repository))) throw new Error("请在影院主机上校准片库。");
  const jobs = getJobsMap();
  const nowMs = Date.now();
  const local = jobs.get(accountId);
  if (local && isFreshRunning(local, nowMs)) {
    return cloneSnapshot(local);
  }

  const prevRaw = await repository.getAccountSetting(accountId, BACKFILL_STATUS_SETTING_KEY);
  const persisted = parsePersistedSnapshot(prevRaw);
  if (persisted && isFreshRunning(persisted, nowMs)) {
    jobs.set(accountId, persisted);
    return cloneSnapshot(persisted);
  }

  if (options?.dailyDate && persisted?.dailyDate === options.dailyDate) return cloneSnapshot(persisted);
  const dailyDate = options?.dailyDate ?? persisted?.dailyDate;
  const leaseId = randomUUID();
  const startedAt = new Date(nowMs).toISOString();
  const initial: VirtualEmbyBackfillJobSnapshot = {
    ...IDLE_SNAPSHOT,
    mode: options?.dailyDate ? "daily" : options?.scope ? "title" : "full",
    ...(dailyDate && { dailyDate }),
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
  const scan = { controller: scanAbort, scanning: true };
  activeAborts.set(leaseId, scan);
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
          if (jobs.get(accountId)?.leaseId === leaseId) jobs.delete(accountId);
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
  const run = async () => {
    if (!repository.readSyncProjection) throw new Error("Library transactions unavailable");
    const busySeasons = async () =>
      new Set(
        (
          await repository.listActiveWorkflowRuns({
            accountId,
            connectedStorageId: null,
          })
        ).map((s) => s.season.id),
      );
    const observed = await repository.readSyncProjection(accountId);
    const { states, storages, copies } = calibrationInventory(observed, accountId);
    if (!(await canManageCinema(accountId, repository))) throw new Error("Host changed");
    const settings = getAccountScopedSettings(accountId, repository);
    let mapper: PlaybackIndexDirectoryMapper | null = null;
    // A scheduled rotation never invokes a paid mapper. Explicit repair jobs
    // may reuse the same configured mapper as historical indexing.
    if (!options?.dailyDate && process.env.MEDIA_TRACK_AGENT_ADAPTER === "vercel-ai") {
      try {
        const config = await resolveAgentModelConfig(settings);
        if (llmConfigError(config) === null) mapper = createLlmPlaybackIndexMapper(createAgentModel(config));
      } catch {
        /* ambiguous names are reported as unresolved */
      }
    }
    let metadata: ReturnType<typeof createTmdbMetadataProvider> | undefined;
    const signal = scanAbort.signal;
    const result = await planLibraryCalibration({
      accountId,
      states,
      storages,
      copies,
      mapper,
      signal,
      now: startedAt,
      busy: await busySeasons(),
      ...(options?.scope && { scope: options.scope }),
      ...(options?.dailyDate && {
        rotation: { day: Math.floor(Date.parse(options.dailyDate) / 86400000), limit: dailyLimit },
      }),
      createReader: createScanExecutorForStorage,
      aliases: async (id) => {
        metadata ??= createTmdbMetadataProvider(await getTmdbAccesses(settings));
        return metadata.getSeasonEpisodeAliases(id);
      },
      onProgress(scannedSeasons, totalSeasons) {
        const current = jobs.get(accountId);
        if (leaseLost || current?.leaseId !== leaseId || current.status !== "running") return;
        const tickMs = Date.now();
        const snapshot = { ...current, scannedSeasons, totalSeasons, updatedAt: new Date(tickMs).toISOString() };
        jobs.set(accountId, snapshot);
        if (tickMs - lastPersistedMs >= PROGRESS_PERSIST_INTERVAL_MS) {
          lastPersistedMs = tickMs;
          void fencePersist(snapshot);
        }
      },
    });
    signal.throwIfAborted();
    const { summary, updates } = result;
    stopHeartbeat();
    await writeChain;
    if (leaseLost) return;
    signal.throwIfAborted();
    scan.scanning = false;
    if (updates.length) {
      const success = await commitCalibration({
        repo: repository,
        accountId,
        observed,
        updates,
        guard: { key: BACKFILL_STATUS_SETTING_KEY, value: lastOwnedJson },
        canCommit: async () => {
          const busy = await busySeasons();
          return (
            !updates.some((u) => busy.has(u.seasonId)) &&
            (await canManageCinema(accountId, repository)) &&
            !signal.aborted
          );
        },
      });
      if (!success) throw new Error("Library changed");
      getVirtualEmbyCatalogCache().invalidate(accountId);
    }
    const finishedAt = new Date().toISOString();
    await fencePersist(
      {
        ...initial,
        status: "completed",
        totalSeasons: result.total,
        scannedSeasons: result.total,
        indexedSeasons: new Set(updates.map((u) => u.seasonId)).size,
        indexedEpisodes: summary.indexed,
        failedSeasons: summary.uncertain,
        summary,
        updatedAt: finishedAt,
        finishedAt,
        durationMs: Date.now() - nowMs,
      },
      { terminal: true },
    );
  };
  const runTask = run()
    .catch(async () => {
      stopHeartbeat();
      if (leaseLost) return;
      const finishedAt = new Date().toISOString();
      const current = jobs.get(accountId);
      await fencePersist(
        {
          ...(current?.leaseId === leaseId ? current : initial),
          status: "failed",
          updatedAt: finishedAt,
          finishedAt,
          durationMs: Date.now() - nowMs,
          fatalError: scanAbort.signal.aborted ? "片库校准已中断，原记录保留。" : "本次校准未能提交，请稍后重试。",
        },
        { terminal: true },
      );
    })
    .finally(() => {
      stopHeartbeat();
      activeAborts.delete(leaseId);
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
