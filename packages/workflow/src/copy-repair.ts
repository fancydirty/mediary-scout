import { hasUsableCredential } from "./account-credentials.js";
import { episodeCode, isMultipartBinding, isMovieUnreleased, type EpisodeCopy, type MediaType } from "./domain.js";
import { isEpisodeAired, todayInShanghai } from "./episode-airing.js";
import { loadEpisodeCopies } from "./queries.js";
import type { StorageExecutor } from "./ports.js";
import type { TrackedSeasonState, WorkflowRepository } from "./repository.js";

type Target = { tmdbId: number; mediaType: MediaType; seasonNumber?: number };
type Input = Target & { repository: WorkflowRepository; accountId: string; now?: () => string };

/** The database is the source of the scope. Never take a viewer-supplied
 * directory, drive or list of "missing" episodes as authority to write. */
export async function copyRepairPlan(input: Input) {
  const { repository, accountId, tmdbId, mediaType, seasonNumber } = input;
  const now = input.now?.() ?? new Date().toISOString();
  const today = todayInShanghai(new Date(now));
  const [states, drives] = await Promise.all([
    repository.listTrackedSeasonStates({ accountId, connectedStorageId: null }), repository.listConnectedStorages(accountId),
  ]);
  const movie = mediaType === "movie";
  const owned = new Set(drives.map(d => d.id));
  const active = new Set(drives.filter(d => d.status === "active" && hasUsableCredential(d.provider, d.payload)).map(d => d.id));
  const scoped = states.filter(s => s.title.tmdbId === tmdbId && (s.title.type === "movie") === movie &&
    (seasonNumber === undefined || s.season.seasonNumber === seasonNumber) &&
    (!movie || !isMovieUnreleased(s.title.releaseDate, now)));
  if (!scoped.length) return null;
  const copies = (await loadEpisodeCopies(repository, scoped.map(s => s.season.id))).filter(c => owned.has(c.storageId));
  const present = new Set<string>(), blocked = new Set<string>();
  const identity = (id: string, drive: string, code: string) => JSON.stringify([id, drive, code]);
  const recorded = new Set<string>();
  for (const copy of copies) {
    const code = movie ? "MOVIE" : copy.episodeCode;
    if (copy.fileStatus === "missing_on_drive" || copy.fileIds.some(Boolean)) {
      recorded.add(identity(copy.trackedSeasonId, copy.storageId, code));
    }
    if (copy.fileStatus !== "missing_on_drive" && active.has(copy.storageId) && copy.fileIds.some(Boolean)) present.add(code);
    for (const id of copy.fileIds) if (id) blocked.add(copy.storageId + "::" + id);
  }
  const seasons = new Map<number, TrackedSeasonState>();
  const needed = new Set<string>();
  for (const state of scoped) {
    const { season, connectedStorageId: drive } = state;
    const prev = seasons.get(season.seasonNumber);
    if (!prev || season.latestAiredEpisode > prev.season.latestAiredEpisode ||
        (season.latestAiredEpisode === prev.season.latestAiredEpisode && season.totalEpisodes > prev.season.totalEpisodes)) {
      seasons.set(season.seasonNumber, state);
    }
    if (!drive || !active.has(drive)) continue;
    for (const ep of state.episodes) {
      const code = movie ? "MOVIE" : ep.episodeCode;
      if (ep.obtained && ep.verifiedFileIds.some(Boolean) && !recorded.has(identity(season.id, drive, code))) present.add(code);
      for (const id of ep.verifiedFileIds) if (id) blocked.add(drive + "::" + id);
    }
  }
  if (movie) {
    if (!present.has("MOVIE")) needed.add("MOVIE");
  } else for (const { season, episodes } of seasons.values()) {
    const byCode = new Map(episodes.map(e => [e.episodeCode, e]));
    for (let n = 1; n <= season.totalEpisodes; n++) {
      const code = episodeCode(season.seasonNumber, n);
      const ep = byCode.get(code);
      if (!present.has(code) && isEpisodeAired(ep?.airDate, today, n <= (season.summaryAiredEpisode ?? season.latestAiredEpisode) ||
          ep?.airStatus === "aired")) needed.add(code);
    }
  }
  // Keep the lock on the original tracking row. It is not a destination pin.
  const anchor = scoped.find(s => s.connectedStorageId && active.has(s.connectedStorageId)) ?? scoped[0]!;
  return { anchor, scoped, seasons: [...seasons.values()], copies, needed, present, blocked };
}

export async function queueCopyRepair(input: Input & { workflowRunId?: string }) {
  const { repository, accountId } = input;
  const id = input.workflowRunId ?? crypto.randomUUID();
  if (input.workflowRunId) {
    const previous = await repository.getWorkflowRunSnapshot(id, accountId);
    if (previous) {
      if (!previous.workflowRun.repair || previous.title.tmdbId !== input.tmdbId ||
          (previous.title.type === "movie") !== (input.mediaType === "movie") ||
          previous.workflowRun.repair.seasonNumber !== input.seasonNumber) throw new Error("Repair identity mismatch");
      const { status } = previous.workflowRun;
      if (status === "queued" || status === "running") return { status: "already_running" as const, workflowRunId: id };
      return { status: status === "succeeded" ? "already_completed" as const : "not_retriable" as const, workflowRunId: id };
    }
  }
  const plan = await copyRepairPlan(input);
  if (!plan) return { status: "not_tracked" as const, workflowRunId: null };
  if (!plan.needed.size) return { status: "already_completed" as const, workflowRunId: null };
  const { title, season, connectedStorageId, episodes } = plan.anchor;
  const movie = title.type === "movie";
  const result = await repository.reserveWorkflowRun({
    accountId, connectedStorageId, title, season, episodes,
    workflowRun: {
      id, kind: movie ? "movie_init" : "type1_package_init", status: "queued", trackedSeasonId: season.id,
      startedAt: input.now?.() ?? new Date().toISOString(), finishedAt: null,
      repair: input.seasonNumber === undefined ? {} : { seasonNumber: input.seasonNumber },
      auditEvents: [{ type: movie ? "movie_init_queued" : "series_init_queued", message: "补齐缺失文件",
        data: { keyword: title.title, seasons: plan.seasons.map(s => s.season) } }],
    },
    decisions: [], notifications: [], transferAttempts: [], resourceSnapshots: [],
    keepCurrentEpisodes: true, blockIfTitleHasActiveRun: true,
  });
  if (result.status === "already_active") return { status: "already_running" as const, workflowRunId: result.snapshot.workflowRun.id };
  if (result.status !== "reserved") return { status: "not_tracked" as const, workflowRunId: null };
  return { status: "queued" as const, workflowRunId: id };
}

/** An explicit multipart binding is an ordered sequence of parts: absence of
 * one part breaks the sequence. Legacy independent candidate lists remain
 * present while at least one verified file survives. A partial listing, login
 * failure or timeout proves nothing. */
export async function recheckEpisodeCopy(input: {
  repository: WorkflowRepository; copy: EpisodeCopy; storage: Pick<StorageExecutor, "probeInventoryFile">;
  signal?: AbortSignal; now?: () => string; canWrite?: () => Promise<boolean>;
}) {
  const { repository, copy, storage, signal } = input;
  const ids = [...new Set(copy.fileIds.filter(Boolean))];
  if (!ids.length || !storage.probeInventoryFile || !repository.verifyCopyStatus) return "unknown";
  const multipart = isMultipartBinding(copy);
  const surviving: string[] = [];
  let presentCount = 0, missingCount = 0, unknownCount = 0;
  for (const fileId of ids) {
    if (signal?.aborted) return "unknown";
    const part = await storage.probeInventoryFile({ fileId, requireDeletionEvidence: true,
      ...(signal && { signal }) }).catch(() => "unknown");
    if (part === "present") {
      presentCount++;
      surviving.push(fileId);
    } else if (part === "missing") {
      missingCount++;
      if (multipart) break;
    } else {
      unknownCount++;
      surviving.push(fileId);
    }
  }
  if (signal?.aborted) return "unknown";
  const state: "present" | "missing" | "unknown" = multipart
    ? (missingCount > 0 ? "missing" : unknownCount > 0 ? "unknown" : "present")
    : (presentCount > 0 ? "present" : unknownCount > 0 ? "unknown" : "missing");
  if (state === "unknown") return "unknown";
  const wasMissing = copy.fileStatus === "missing_on_drive";
  const shouldPrune = !multipart && state === "present" && missingCount > 0;
  if (wasMissing === (state === "missing") && !shouldPrune) return state;
  if (input.canWrite && !await input.canWrite() || signal?.aborted) return "stale";
  const applied = await repository.verifyCopyStatus(
    copy,
    state === "missing" ? "missing_on_drive" : "present",
    input.now?.() ?? new Date().toISOString(),
    shouldPrune ? surviving : undefined,
  );
  return !applied ? "stale" : wasMissing ? (state === "present" ? "restored" : state) : (state === "missing" ? "lost" : state);
}
