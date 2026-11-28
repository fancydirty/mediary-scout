/**
 * Per-account non-blocking background runner for Virtual Emby historical library backfill.
 *
 * Listing 100+ legacy `storageDirectoryId` folders across gently-paced cloud drives
 * takes ~30–90 seconds, which can approach reverse-proxy / Cloudflare Tunnel timeouts
 * if awaited inside a synchronous HTTP POST. This runner deduplicates concurrent starts
 * per account, runs asynchronously in the Node process, and exposes live progress snapshots.
 */

import {
  backfillVirtualEmbyCopies,
  type VirtualEmbyBackfillProgress,
} from "@media-track/workflow";
import { createScanExecutorForStorage, getWorkflowRepository } from "./workflow-runtime";

export interface VirtualEmbyBackfillJobSnapshot extends VirtualEmbyBackfillProgress {
  status: "idle" | "running" | "completed" | "failed";
  startedAt: string | null;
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

export function getVirtualEmbyBackfillStatus(accountId: string): VirtualEmbyBackfillJobSnapshot {
  const hit = getJobsMap().get(accountId);
  if (!hit) return { ...IDLE_SNAPSHOT, errors: [] };
  return { ...hit, errors: [...hit.errors] };
}

export function startVirtualEmbyBackfill(accountId: string): VirtualEmbyBackfillJobSnapshot {
  const jobs = getJobsMap();
  const existing = jobs.get(accountId);
  if (existing?.status === "running") {
    return { ...existing, errors: [...existing.errors] };
  }

  const startedAt = new Date().toISOString();
  const initial: VirtualEmbyBackfillJobSnapshot = {
    ...IDLE_SNAPSHOT,
    status: "running",
    startedAt,
    errors: [],
  };
  jobs.set(accountId, initial);

  void Promise.resolve()
    .then(() => {
      const repository = getWorkflowRepository();
      return backfillVirtualEmbyCopies({
        repository,
        accountId,
        createExecutor: createScanExecutorForStorage,
        onProgress: (p) => {
          const current = jobs.get(accountId);
          if (!current || current.status !== "running") return;
          jobs.set(accountId, {
            ...current,
            ...p,
            errors: [...p.errors],
          });
        },
      });
    })
    .then((result) => {
      jobs.set(accountId, {
        status: result.cancelled ? "failed" : "completed",
        totalSeasons: result.totalSeasons,
        scannedSeasons: result.scannedSeasons,
        indexedSeasons: result.indexedSeasons,
        indexedEpisodes: result.indexedEpisodes,
        skippedEmptySeasons: result.skippedEmptySeasons,
        failedSeasons: result.failedSeasons,
        errors: [...result.errors],
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: result.durationMs,
        fatalError: result.cancelled ? "历史片源索引已被取消" : null,
      });
    })
    .catch((error) => {
      const current = jobs.get(accountId) ?? initial;
      jobs.set(accountId, {
        ...current,
        status: "failed",
        finishedAt: new Date().toISOString(),
        fatalError: error instanceof Error ? error.message : String(error),
      });
    });

  return { ...initial, errors: [] };
}
