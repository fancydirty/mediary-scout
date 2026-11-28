/**
 * Per-account non-blocking background runner for Virtual Emby historical library backfill.
 *
 * Listing 100+ legacy `storageDirectoryId` folders across gently-paced cloud drives
 * takes ~30–90 seconds, which can approach reverse-proxy / Cloudflare Tunnel timeouts
 * if awaited inside a synchronous HTTP POST. This runner coordinates single-active-job
 * ownership via an atomic database compare-and-set lease in `account_settings` (with
 * strict snapshot validation and stale-heartbeat recovery) so status polling and
 * duplicate-start prevention remain accurate across restarts and multiple web workers.
 */

import {
  backfillVirtualEmbyCopies,
  type VirtualEmbyBackfillProgress,
  type WorkflowRepository,
} from "@media-track/workflow";
import { createScanExecutorForStorage, getWorkflowRepository } from "./workflow-runtime";

const BACKFILL_STATUS_SETTING_KEY = "virtual_emby_backfill_status";
const STALE_RUNNING_MS = 2 * 60 * 1000;
const MAX_FUTURE_CLOCK_SKEW_MS = 60 * 1000;
const PROGRESS_PERSIST_INTERVAL_MS = 1_500;
const VALID_STATUSES = new Set<VirtualEmbyBackfillJobSnapshot["status"]>([
  "idle",
  "running",
  "completed",
  "failed",
]);

export interface VirtualEmbyBackfillJobSnapshot extends VirtualEmbyBackfillProgress {
  status: "idle" | "running" | "completed" | "failed";
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  fatalError: string | null;
}

const IDLE_SNAPSHOT: VirtualEmbyBackfillJobSnapshot = {
  status: "idle",
  totalSeasons: 0,
  scannedSeasons: 0,
  indexedSeasons: 0,
  indexedEpisodes: 0,
  skippedEmptySeasons: 0,
  failedSeasons: 0,
  errors: [],
  startedAt: null,
  updatedAt: null,
  finishedAt: null,
  durationMs: null,
  fatalError: null,
};

const globalForBackfill = globalThis as typeof globalThis & {
  __mediaryVirtualEmbyBackfillJobs?: Map<string, VirtualEmbyBackfillJobSnapshot>;
};

function getJobsMap(): Map<string, VirtualEmbyBackfillJobSnapshot> {
  if (!globalForBackfill.__mediaryVirtualEmbyBackfillJobs) {
    globalForBackfill.__mediaryVirtualEmbyBackfillJobs = new Map();
  }
  return globalForBackfill.__mediaryVirtualEmbyBackfillJobs;
}

function cloneSnapshot(s: VirtualEmbyBackfillJobSnapshot): VirtualEmbyBackfillJobSnapshot {
  return { ...s, errors: [...s.errors] };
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
  if (!Array.isArray(rawErrors) || !rawErrors.every((e) => typeof e === "string")) {
    return null;
  }
  return {
    status: status as VirtualEmbyBackfillJobSnapshot["status"],
    totalSeasons: obj["totalSeasons"],
    scannedSeasons: obj["scannedSeasons"],
    indexedSeasons: obj["indexedSeasons"],
    indexedEpisodes: obj["indexedEpisodes"],
    skippedEmptySeasons: obj["skippedEmptySeasons"],
    failedSeasons: obj["failedSeasons"],
    errors: [...rawErrors],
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
  // Reject corrupt far-future timestamps as well as expired leases.
  if (ts > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) return false;
  return nowMs - ts < STALE_RUNNING_MS;
}

async function persistSnapshot(
  repository: WorkflowRepository | null,
  accountId: string,
  snapshot: VirtualEmbyBackfillJobSnapshot,
): Promise<void> {
  if (!repository) return;
  try {
    await repository.setAccountSetting(accountId, BACKFILL_STATUS_SETTING_KEY, JSON.stringify(snapshot));
  } catch {
    // Non-fatal: in-memory state stays authoritative for this process.
  }
}

export async function getVirtualEmbyBackfillStatus(
  accountId: string,
): Promise<VirtualEmbyBackfillJobSnapshot> {
  const nowMs = Date.now();
  const local = getJobsMap().get(accountId);
  if (local && isFreshRunning(local, nowMs)) {
    return cloneSnapshot(local);
  }
  let persisted: VirtualEmbyBackfillJobSnapshot | null = null;
  let repository: WorkflowRepository | null = null;
  try {
    repository = getWorkflowRepository();
    const raw = await repository.getAccountSetting(accountId, BACKFILL_STATUS_SETTING_KEY);
    persisted = parsePersistedSnapshot(raw);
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
    getJobsMap().set(accountId, recovered);
    await persistSnapshot(repository, accountId, recovered);
    return cloneSnapshot(recovered);
  }
  return cloneSnapshot(effective);
}

export async function startVirtualEmbyBackfill(
  accountId: string,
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

  const startedAt = new Date(nowMs).toISOString();
  const initial: VirtualEmbyBackfillJobSnapshot = {
    ...IDLE_SNAPSHOT,
    status: "running",
    startedAt,
    updatedAt: startedAt,
    errors: [],
  };
  const initialJson = JSON.stringify(initial);

  // Atomically claim the per-account job lease across processes before launching the scan.
  if (repository.compareAndSetAccountSetting) {
    const won = await repository.compareAndSetAccountSetting(
      accountId,
      BACKFILL_STATUS_SETTING_KEY,
      prevRaw,
      initialJson,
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
  } else {
    await persistSnapshot(repository, accountId, initial);
  }

  jobs.set(accountId, initial);

  let lastPersistedMs = nowMs;
  void backfillVirtualEmbyCopies({
    repository,
    accountId,
    createExecutor: createScanExecutorForStorage,
    onProgress: (p) => {
      const current = jobs.get(accountId);
      if (!current || current.status !== "running") return;
      const tickMs = Date.now();
      const updated: VirtualEmbyBackfillJobSnapshot = {
        ...current,
        ...p,
        updatedAt: new Date(tickMs).toISOString(),
        errors: [...p.errors],
      };
      jobs.set(accountId, updated);
      if (tickMs - lastPersistedMs >= PROGRESS_PERSIST_INTERVAL_MS) {
        lastPersistedMs = tickMs;
        void persistSnapshot(repository, accountId, updated);
      }
    },
  })
    .then(async (result) => {
      const finishedAt = new Date().toISOString();
      const finalSnapshot: VirtualEmbyBackfillJobSnapshot = {
        status: result.cancelled ? "failed" : "completed",
        totalSeasons: result.totalSeasons,
        scannedSeasons: result.scannedSeasons,
        indexedSeasons: result.indexedSeasons,
        indexedEpisodes: result.indexedEpisodes,
        skippedEmptySeasons: result.skippedEmptySeasons,
        failedSeasons: result.failedSeasons,
        errors: [...result.errors],
        startedAt,
        updatedAt: finishedAt,
        finishedAt,
        durationMs: result.durationMs,
        fatalError: result.cancelled ? "历史片源索引已被取消" : null,
      };
      jobs.set(accountId, finalSnapshot);
      await persistSnapshot(repository, accountId, finalSnapshot);
    })
    .catch(async (error) => {
      const finishedAt = new Date().toISOString();
      const current = jobs.get(accountId) ?? initial;
      const failedSnapshot: VirtualEmbyBackfillJobSnapshot = {
        ...current,
        status: "failed",
        updatedAt: finishedAt,
        finishedAt,
        fatalError: error instanceof Error ? error.message : String(error),
      };
      jobs.set(accountId, failedSnapshot);
      await persistSnapshot(repository, accountId, failedSnapshot);
    });

  return cloneSnapshot(initial);
}
