import {
  DEFAULT_ACCOUNT_ID,
  isUserVisibleWorkflowKind,
  landedSize,
  seasonGapLine,
  type MediaType,
  type NotificationTrigger,
  type NotificationReport,
  type NotificationReportStatus,
  type TrackedSeasonState,
  type WorkflowKind,
  type WorkflowRepository,
  type WorkflowRunProgress,
} from "@media-track/workflow";
import { closedNotices, deviceInventory, existingVersion, laterSeasonCompletion, noticeScope } from "./feed/inventory";
import { readViewerDriveAccess, readViewerFeedDigest, viewerFrozenDrives } from "./sync/viewer-activity";
import { settingsDriveId, settingsDriveLabel } from "./settings-drive";
import { replacementTarget } from "./replacement-target";
import { activeRunLabel, distinctSeasons, seasonLabelText } from "./activity-season-label";
import { collapseToRanges, formatDisplayEpisodeCode, parseDisplaySeasonNumber, parseEpisodeCodeParts, reportedMissingEpisodes } from "./episode-ranges";
import { buildNotificationDriveLookups, hasLandedContent, resolveDestinationDriveLabels } from "./notification-drive-labels";

// Re-export the pure season-label helpers so existing server-side imports from
// this module keep working. The CANONICAL home is the runtime-free
// `activity-season-label.ts` — the "use client" activity-feed must import from
// there (not here), since this module pulls the Postgres-backed runtime.
export { activeRunLabel, distinctSeasons, seasonLabelText };

/** One title currently in the pipeline (queued or running). */
export interface ActivityActiveRun {
  remote?: true;
  queueLabel?: string;
  runId: string;
  connectedStorageId?: string | null;
  repair?: true;
  /** What the run does. Cancelling a queued acquisition takes the title out of the
   *  library; cancelling a replace_request only drops that attempt (the feed says so). */
  kind: WorkflowKind;
  tmdbId: number;
  title: string;
  year: number | null;
  type: MediaType;
  posterPath: string | null;
  /** The snapshot's primary/placeholder season number (`snapshot.season`). May
   *  be a real number even for a whole-show ("全季") run, where it's just the
   *  scope's anchor season — NOT the full set of covered seasons. null for
   *  movies / season-less snapshots, and for a replace_request run (title-level:
   *  its snapshot season is only where the title lock sits). For display, prefer
   *  `seasonNumbers` (activeRunLabel). */
  seasonNumber: number | null;
  /** The distinct, sorted seasons the run actually covers, derived from its
   *  episode set. This is what the UI labels (e.g. "第 1/2/3/4 季"); a 全季 run
   *  spans many seasons even though `seasonNumber` is a single anchor value.
   *  [] for a replace_request run, which reads 「换源」 instead. */
  seasonNumbers: number[];
  status: "queued" | "running";
  /** 1-based position among queued items; null for the running one. */
  queuePosition: number | null;
  /** Aired-but-not-obtained episodes still needed. 0 for a replace_request run:
   *  its snapshot holds only the lock season's episodes, not what it looks for. */
  missingCount: number;
  requestLabel?: string;
  requestSeason?: number;
  /** Live agent progress (running only). */
  progress: WorkflowRunProgress | null;
}

/** A recently-finished run. Legacy reports may lack a verified title identity. */
export interface ActivityCompletedItem {
  resolved?: boolean;
  summary?: string;
  trigger?: NotificationTrigger;
  intent?: "explicit" | "replace";
  frozenDriveId?: string;
  remote?: true;
  workflowRunId: string;
  tmdbId?: number;
  mediaType?: MediaType;
  title: string;
  seasonLabel: string | null;
  status: NotificationReportStatus | "processed";
  posterPath: string | null;
  addedRanges: string[];
  missingRanges: string[];
  driveLabels: string[];
  /** "每集 约 410 MB" / "体积 1.4 GB"; null when unknown. */
  sizeText: string | null;
  createdAt: string;
}

export interface ActivityView {
  frozenDrives?: { id: string; label: string; createdAt: string }[];
  catalogRevision?: number;
  cinemaDevices?: import("./sync/device-summary").DeviceSummary | null;
  active: ActivityActiveRun[];
  /** Newest first. The browser compares snapshots rather than relying on createdAt. */
  recentCompleted: ActivityCompletedItem[];
}

function episodeKey(code: string, fallbackSeason: number | null): string {
  const { seasonNumber, episodeNumber } = parseEpisodeCodeParts(code);
  return episodeNumber === null ? code.trim().toUpperCase() : `${seasonNumber ?? fallbackSeason}:${episodeNumber}`;
}

interface TrackedActivitySeries {
  seasons: TrackedSeasonState[];
  obtained?: Set<string>;
}

function completedEpisodeRanges(report: NotificationReport, series?: TrackedActivitySeries) {
  const season = parseDisplaySeasonNumber(report.seasonLabel);
  const rangeLabels = (codes: readonly string[]) =>
    collapseToRanges([...new Set(codes.map((code) => formatDisplayEpisodeCode(code, season)))]);
  const added = report.newlyObtained ?? [];
  const missing = report.status === "complete" ? [] : reportedMissingEpisodes(report);
  const addedRanges = rangeLabels(added);
  if (missing.length === 0) return { addedRanges, missingRanges: [] };

  const newlyObtained = new Set(added.map((code) => episodeKey(code, season)));
  const addedNumbers = season === null ? new Set(added.map((code) => parseEpisodeCodeParts(code).episodeNumber)) : null;
  if (series && !series.obtained) {
    series.obtained = new Set();
    for (const state of series.seasons) {
      for (const episode of state.episodes) {
        if (episode.obtained) series.obtained.add(episodeKey(episode.episodeCode, state.season.seasonNumber));
      }
    }
  }
  const unresolved = missing.filter((code) => {
    const key = episodeKey(code, season);
    if (newlyObtained.has(key) || series?.obtained?.has(key)) return false;
    if (!addedNumbers) return true;
    // Legacy whole-show reports sometimes omit the season in a missing code.
    // Match its number against this run's additions, as the feed does.
    const { seasonNumber, episodeNumber } = parseEpisodeCodeParts(code);
    return seasonNumber !== null || episodeNumber === null || !addedNumbers.has(episodeNumber);
  });
  const summary = unresolved.length ? seasonGapLine(report, unresolved) : undefined;
  return summary ? { addedRanges, missingRanges: [], summary } : { addedRanges, missingRanges: rangeLabels(unresolved) };
}

/**
 * Assemble the activity page view: the live queue+running set, plus the recent
 * completed runs. The client decides which to show in 已完成.
 */
export async function getActivityView(input: {
  repository: Pick<
    WorkflowRepository,
    "listActiveWorkflowRuns" | "listNotifications" | "listTrackedSeasonStates"
  > & Partial<Pick<WorkflowRepository, "listConnectedStorages" | "listUserMessages" | "listEpisodeCopiesForSeasons" | "getUserMessage" | "getAccountSetting" | "getSyncStateRecord">>;
  allowProxyStreams?: boolean;
  /** Scope the queue/notifications to one account (§7). Omitted → default. */
  accountId?: string;
  /** Tree model: scope queue/completed to one drive. Omitted/null → account-wide. */
  connectedStorageId?: string | null;
}): Promise<ActivityView> {
  const scope =
    input.accountId === undefined
      ? undefined
      : { accountId: input.accountId, connectedStorageId: input.connectedStorageId ?? null };
  const [snapshots, notifications] = await Promise.all([
    input.repository.listActiveWorkflowRuns(scope),
    input.repository.listNotifications({ limit: 30, ...scope }),
  ]);
  const completedNotices = notifications.flatMap((notification) => {
    const { report } = notification;
    return report && notification.kind !== "already_current" ? [{ notification, report }] : [];
  });
  const needsGapCheck = completedNotices.some(({ report }) => report.status !== "complete" && reportedMissingEpisodes(report).length > 0);
  const needsInventory = completedNotices.some(({ report }) => ["partial", "no_coverage", "failed"].includes(report.status));
  const needsPoster = completedNotices.some(({ report }) => report.posterPath === undefined || report.posterPath === null);
  const [trackedStates, storages] = await Promise.all([
    // Gaps use the account-wide library; poster-only backfill stays drive-scoped.
    needsGapCheck || needsPoster || needsInventory ? input.repository.listTrackedSeasonStates(needsGapCheck || needsInventory ? input.accountId : scope) : [],
    input.repository.listConnectedStorages?.(input.accountId ?? DEFAULT_ACCOUNT_ID) ?? [],
  ]);
  const activeRuns = snapshots.filter((snapshot) => isUserVisibleWorkflowKind(snapshot.workflowRun.kind));
  const driveLookups = buildNotificationDriveLookups(storages);
  const affected = new Set(completedNotices.flatMap(({ report: r }) =>
    r.tmdbId && r.mediaType && ["failed", "partial", "no_coverage"].includes(r.status)
      ? [(r.mediaType === "movie" ? "movie:" : "tv:") + r.tmdbId] : []));
  const scoped = trackedStates.filter(s => affected.has((s.title.type === "movie" ? "movie:" : "tv:") + s.title.tmdbId));
  const copies = scoped.length && input.repository.listEpisodeCopiesForSeasons
    ? await input.repository.listEpisodeCopiesForSeasons([...new Set(scoped.map(s => s.season.id))]) : [];
  const viewerDigest = needsInventory
    ? await readViewerFeedDigest(input.repository, input.accountId ?? DEFAULT_ACCOUNT_ID).catch(() => null)
    : null;
  const shared = needsInventory
    ? await readViewerDriveAccess(input.repository, input.accountId ?? DEFAULT_ACCOUNT_ID, storages, viewerDigest).catch(() => undefined)
    : undefined;
  const inventory = deviceInventory(scoped, storages, copies, input.allowProxyStreams, Date.now(), shared);
  const completedLater = laterSeasonCompletion(notifications, inventory);
  const frozenMap = new Map<string, { id: string; label: string; createdAt: string }>();
  for (const d of storages) {
    if (d.status !== "frozen" || (scope?.connectedStorageId && d.id !== scope.connectedStorageId)) continue;
    const id = settingsDriveId(d.id, d.providerUid);
    frozenMap.set(id, {
      id,
      label: settingsDriveLabel(driveLookups.driveLabelById.get(d.id) ?? null, d.providerUid) || "网盘",
      createdAt: d.frozenAt ?? d.createdAt,
    });
  }
  for (const d of viewerFrozenDrives(viewerDigest, storages, scope?.connectedStorageId)) {
    if (!frozenMap.has(d.id)) frozenMap.set(d.id, d);
  }
  const frozenDrives = [...frozenMap.values()];

  // Backfill posters on older reports and index tracked seasons for missing-episode reconciliation.
  const posterByTmdb = new Map<number, string>();
  const posterByName = new Map<string, string>();
  const seriesByTmdb = new Map<number, TrackedActivitySeries>();
  const seriesIdByName = new Map<string, number | null>();
  for (const state of trackedStates) {
    const { tmdbId, title, posterPath, type } = state.title;
    if (posterPath && (!scope?.connectedStorageId || scope.connectedStorageId === state.connectedStorageId)) {
      posterByTmdb.set(tmdbId, posterPath);
      posterByName.set(title, posterPath);
    }
    if (needsGapCheck && type !== "movie") {
      const series = seriesByTmdb.get(tmdbId);
      if (series) series.seasons.push(state);
      else seriesByTmdb.set(tmdbId, { seasons: [state] });
      // A title-only legacy report can't distinguish two unrelated series with
      // the same name. Don't suppress real gaps based on an ambiguous match.
      const name = title.trim();
      const prev = seriesIdByName.get(name);
      seriesIdByName.set(name, prev === undefined || prev === tmdbId ? tmdbId : null);
    }
  }

  // Queue positions: oldest-queued is position 1 (FIFO, matching the worker).
  const queuedOrder = activeRuns
    .filter((snapshot) => snapshot.workflowRun.status === "queued")
    .sort((a, b) => a.workflowRun.startedAt.localeCompare(b.workflowRun.startedAt))
    .map((snapshot) => snapshot.workflowRun.id);

  const active = await Promise.all(activeRuns.map(async (snapshot): Promise<ActivityActiveRun> => {
    const status = snapshot.workflowRun.status === "running" ? "running" : "queued";
    // A replace run covers the whole title; its snapshot is only the lock season's
    // (an S02E01 request would read 「第 1 季」 with S01's missing count).
    const titleLevel = snapshot.workflowRun.kind === "replace_request";
    const request = titleLevel ? await replacementTarget(input.repository,
      snapshot.accountId ?? input.accountId ?? DEFAULT_ACCOUNT_ID, snapshot) : null;
    const missingCount = titleLevel
      ? 0
      : snapshot.episodes.filter((episode) => episode.airStatus === "aired" && !episode.obtained).length;
    const queueIndex = queuedOrder.indexOf(snapshot.workflowRun.id);
    return {
      runId: snapshot.workflowRun.id,
      connectedStorageId: snapshot.connectedStorageId ?? null,
      kind: snapshot.workflowRun.kind,
      ...(snapshot.workflowRun.repair && { repair: true }),
      tmdbId: snapshot.title.tmdbId,
      title: snapshot.title.title,
      year: snapshot.title.year ?? null,
      type: snapshot.title.type,
      posterPath: snapshot.title.posterPath ?? null,
      seasonNumber: titleLevel ? null : snapshot.season.seasonNumber ?? null,
      seasonNumbers: titleLevel ? [] : distinctSeasons(snapshot.episodes),
      status,
      queuePosition: status === "queued" && queueIndex >= 0 ? queueIndex + 1 : null,
      missingCount,
      progress: snapshot.workflowRun.progress ?? null,
      ...(request && { requestLabel: request.label, requestSeason: request.seasonNumber }),
    };
  }));

  // recentCompleted = recent finished-run notifications (one per run), skipping
  // no-op patrol checks. No time filter: createdAt can be the start of a long run.
  const recentCompleted: ActivityCompletedItem[] = [];
  const closed = await closedNotices(input.repository, input.accountId ?? DEFAULT_ACCOUNT_ID, notifications);
  for (const { notification, report } of completedNotices) {
    const size = landedSize(report);
    const posterPath =
      report.posterPath ??
      (typeof report.tmdbId === "number" ? posterByTmdb.get(report.tmdbId) : undefined) ??
      posterByName.get(report.titleName) ??
      null;
    const seriesId = report.tmdbId ?? seriesIdByName.get(report.titleName.trim());
    const series = report.mediaType !== "movie" && typeof seriesId === "number" ? seriesByTmdb.get(seriesId) : undefined;
    const closure = closed.get(notification.id) ?? (completedLater(notification) ? "全季已收齐" : undefined);
    const fulfilled = ["no_coverage", "failed", "partial"].includes(report.status) && (closure || inventory.meets(notification));
    const intent = noticeScope(notification).intent;
    recentCompleted.push({
      ...completedEpisodeRanges(report, series),
      ...(fulfilled && { resolved: true, summary: closure ?? (intent === "replace" ? "换源未完成 · 后续已有新版本" :
        intent ? "获取未完成 · 目标网盘已有新版本" : existingVersion) }),
      workflowRunId: notification.workflowRunId,
      ...(notification.trigger && { trigger: notification.trigger }),
      ...(intent && { intent }),
      ...(report.tmdbId && report.mediaType ? { tmdbId: report.tmdbId, mediaType: report.mediaType } : {}),
      title: report.titleName,
      seasonLabel: report.seasonLabel,
      status: report.status,
      posterPath,
      // Unlike a day-level feed group, this row can only attribute files to
      // a drive if this particular report has evidence of a landing.
      driveLabels: hasLandedContent(notification, driveLookups.driveBrandByNickname)
        ? resolveDestinationDriveLabels(notification, driveLookups) : [],
      sizeText: size ? `${size.label} ${size.value}` : null,
      createdAt: notification.createdAt,
    });
  }

  recentCompleted.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { active, recentCompleted, ...(frozenDrives.length && { frozenDrives }) };
}

/** Why `POST /api/activity/retry` refused. Shared by the route and the activity
 *  feed so both sides compare against the same literals — a hand-written string
 *  on either side would fall silently into the generic message. */
export type RetryRefusalReason = "kind_not_retriable" | "not_failed" | "discovery_unavailable";
